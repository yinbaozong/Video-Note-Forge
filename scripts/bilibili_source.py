"""Bilibili ordinary submissions, using the maintained API SDK for WBI/auth.

No browser automation, danmaku substitution, or yt-dlp Bilibili fallback.
"""
from __future__ import annotations

import asyncio
import http.cookiejar
import math
import re
import urllib.parse
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from video_common import Deadline, PipelineError

HEADERS = {"Referer": "https://www.bilibili.com/", "User-Agent": "Mozilla/5.0"}


@dataclass(frozen=True)
class Locator:
    code: str
    part: int

    @property
    def asset_id(self) -> str:
        return f"{self.code}_p{self.part}"

    @property
    def url(self) -> str:
        return f"https://www.bilibili.com/video/{self.code}/?p={self.part}"


def parse_locator(raw: str) -> Locator:
    url = urllib.parse.urlsplit(raw)
    match = re.fullmatch(r"/video/(BV[A-Za-z0-9]+|av\d+)/?", url.path)
    part = urllib.parse.parse_qs(url.query).get("p", ["1"])[0]
    if url.scheme != "https" or url.hostname not in {"www.bilibili.com", "bilibili.com"} or not match or not re.fullmatch(r"[1-9]\d{0,4}", part):
        raise PipelineError("VIDEO_URL_INVALID", "materials", "请打开B站普通投稿视频页；短链请先在浏览器打开，分P必须是正整数。")
    return Locator(match[1], int(part))


def platform_error(code: int) -> PipelineError:
    if code in {-101, -111}:
        return PipelineError("BILIBILI_LOGIN_REQUIRED", "materials", "B站要求登录，请在Chrome登录后重新提交当前视频。")
    if code in {-352, -412, -799, 412, 429}:
        return PipelineError("BILIBILI_RATE_LIMITED", "materials", "B站接口触发限流或风控，已停止，不会自动改用ASR。")
    return PipelineError("BILIBILI_ACCESS_DENIED", "materials", "B站接口拒绝访问或视频不可用，请确认当前账户能正常播放该分P。")


def cdn_url(raw: str, *, media: bool = False) -> str:
    value = "https:" + raw if raw.startswith("//") else raw.replace("http://", "https://", 1)
    url = urllib.parse.urlsplit(value)
    domains = ("bilivideo.com", "bilivideo.cn", "hdslb.com") if media else ("hdslb.com",)
    if url.scheme != "https" or url.username or url.password or url.port not in {None, 443} or not any(url.hostname == domain or (url.hostname or "").endswith("." + domain) for domain in domains):
        raise PipelineError("BILIBILI_CDN_INVALID", "materials", "B站返回的素材地址不在允许的HTTPS CDN范围。")
    return value


def normalize_metadata(info: dict, locator: Locator) -> dict:
    pages = info.get("pages") or []
    if locator.part > len(pages):
        raise PipelineError("BILIBILI_PART_INVALID", "materials", "该视频不存在所选分P，请重新打开正确分P。")
    page = pages[locator.part - 1]
    title = str(info.get("title") or locator.code)
    if len(pages) > 1:
        title += f" - P{locator.part} {page.get('part') or ''}"
    return {"id": locator.asset_id, "bvid": info.get("bvid"), "cid": int(page["cid"]), "part": locator.part,
            "title": title, "duration": float(page.get("duration") or 0), "channel": (info.get("owner") or {}).get("name", ""),
            "thumbnail": cdn_url(str(info.get("pic") or "")) if info.get("pic") else "",
            "webpage_url": locator.url, "description": str(info.get("desc") or ""),
            "upload_date": datetime.fromtimestamp(int(info.get("pubdate") or 0), timezone.utc).strftime("%Y%m%d"),
            "view_count": (info.get("stat") or {}).get("view"), "like_count": (info.get("stat") or {}).get("like"),
            "http_headers": dict(HEADERS)}


def normalize_subtitles(payload: dict, duration: float) -> list[dict]:
    if not isinstance(payload.get("body"), list):
        raise PipelineError("SUBTITLE_PARSE_FAILED", "materials", "B站字幕响应不是带时间轴的字幕JSON。")
    entries = {}
    for row in payload["body"]:
        try:
            start, end = float(row["from"]), float(row["to"])
            text = str(row.get("content") or "").strip()
            if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end < start or end > duration + 2:
                raise ValueError()
        except (ValueError, TypeError, KeyError):
            raise PipelineError("SUBTITLE_PARSE_FAILED", "materials", "B站字幕时间轴无效或不属于当前分P。") from None
        if text:
            entries[(start, end, text)] = {"start": start, "end": end, "text": text}
    return [entries[key] for key in sorted(entries)]


def stream_url(item: dict) -> str:
    candidates = [item.get("baseUrl") or item.get("base_url") or item.get("url") or "", *(item.get("backupUrl") or item.get("backup_url") or [])]
    for candidate in candidates:
        try:
            return cdn_url(str(candidate), media=True)
        except (PipelineError, ValueError):
            continue
    raise PipelineError("BILIBILI_CDN_INVALID", "frames", "B站没有返回允许访问的HTTPS CDN主源或备用源。")


def stream_formats(play: dict) -> list[dict]:
    formats = []
    for item in (play.get("dash") or {}).get("video") or []:
        height = int(item.get("height") or 0)
        if 0 < height <= 720:
            try:
                source = stream_url(item)
            except PipelineError:
                continue
            formats.append({"url": source,
                            "height": height, "vcodec": item.get("codecs") or "unknown", "acodec": "none",
                            "tbr": float(item.get("bandwidth") or 0) / 1000, "protocol": "https"})
    if not formats and len(play.get("durl") or []) == 1 and 0 < int(play.get("quality") or 0) <= 64:
        formats.append({"url": cdn_url(play["durl"][0]["url"], media=True), "height": 720, "vcodec": "unknown", "protocol": "https"})
    if not formats:
        raise PipelineError("FRAME_SOURCE_UNAVAILABLE", "frames", "B站没有返回可读取的720p或以下视频源。")
    return formats


def _credential(cookie_path: Path | None):
    from bilibili_api import Credential
    values = {}
    if cookie_path and cookie_path.exists():
        jar = http.cookiejar.MozillaCookieJar(str(cookie_path))
        jar.load(ignore_discard=True, ignore_expires=False)
        values = {cookie.name: cookie.value for cookie in jar if cookie.domain.lstrip(".") == "bilibili.com" or cookie.domain.endswith(".bilibili.com")}
    return Credential(**{key: values.get(name) for key, name in {"sessdata": "SESSDATA", "bili_jct": "bili_jct", "buvid3": "buvid3", "buvid4": "buvid4", "dedeuserid": "DedeUserID"}.items()})


def _read_json(url: str, timeout: int) -> dict:
    from curl_cffi import requests
    response = requests.get(url, headers=HEADERS, timeout=timeout, impersonate="chrome")
    if response.status_code != 200:
        raise platform_error(response.status_code)
    if len(response.content) > 16 * 1024 * 1024:
        raise PipelineError("SUBTITLE_PARSE_FAILED", "materials", "B站字幕响应超出安全大小。")
    try:
        return response.json()
    except ValueError:
        raise PipelineError("SUBTITLE_PARSE_FAILED", "materials", "B站字幕接口返回了非JSON内容。") from None


def load_source(url: str, cookie_path: Path | None, deadline: Deadline, *, subtitles: bool = True, streams: bool = False, languages: str = "zh-CN,zh-Hans,ai-zh,en") -> tuple[dict, list[dict], str]:
    locator = parse_locator(url)
    async def fetch():
        try:
            from bilibili_api import video, request_settings
        except ImportError:
            raise PipelineError("BILIBILI_DEPENDENCY_MISSING", "materials", "请更新安装依赖：python -m pip install -r requirements.txt") from None
        request_settings.set_timeout(min(15, deadline.timeout_for(15)))
        request_settings.set_wbi_retry_times(1)
        credential = _credential(cookie_path)
        item = video.Video(bvid=locator.code, credential=credential) if locator.code.startswith("BV") else video.Video(aid=int(locator.code[2:]), credential=credential)
        metadata = normalize_metadata(await item.get_info(), locator)
        entries, language = [], "und"
        if subtitles:
            player = await item.get_player_info(cid=metadata["cid"])
            tracks = [track for track in (player.get("subtitle") or {}).get("subtitles") or [] if track.get("subtitle_url")]
            if not tracks and player.get("need_login_subtitle"):
                raise platform_error(-101)
            if tracks:
                preference = languages.split(",")
                tracks.sort(key=lambda track: preference.index(track.get("lan")) if track.get("lan") in preference else len(preference))
                track = tracks[0]
                payload = await asyncio.to_thread(_read_json, cdn_url(str(track["subtitle_url"])), deadline.timeout_for(15))
                entries = normalize_subtitles(payload, metadata["duration"])
                language = str(track.get("lan") or "und")
        if streams:
            play = await item.get_download_url(cid=metadata["cid"])
            metadata["formats"] = stream_formats(play)
            audios = (play.get("dash") or {}).get("audio") or []
            if audios:
                audio = min(audios, key=lambda row: float(row.get("bandwidth") or 0))
                metadata["audio_url"] = stream_url(audio)
        return metadata, entries, language
    async def bounded():
        return await asyncio.wait_for(fetch(), timeout=deadline.timeout_for(60))
    try:
        return asyncio.run(bounded())
    except PipelineError:
        raise
    except (TimeoutError, asyncio.TimeoutError):
        raise PipelineError("BILIBILI_REQUEST_TIMEOUT", "materials", "B站接口请求超时，已停止；没有自动下载完整视频。") from None
    except Exception as error:
        if "Credential" in type(error).__name__:
            raise platform_error(-101) from None
        code = getattr(error, "code", None) or getattr(error, "status", None)
        raise platform_error(int(code) if isinstance(code, (int, float)) else 403) from None


def download_audio(url: str, target: Path, deadline: Deadline) -> Path:
    from curl_cffi import requests
    source = cdn_url(url, media=True)
    partial = target.with_suffix(target.suffix + ".part")
    size = 0
    try:
        with requests.get(source, headers=HEADERS, timeout=deadline.timeout_for(90), impersonate="chrome", stream=True) as response:
            if response.status_code != 200: raise platform_error(response.status_code)
            with partial.open("wb") as output:
                for chunk in response.iter_content():
                    deadline.timeout_for(1)
                    size += len(chunk)
                    if size > 128 * 1024 * 1024: raise PipelineError("ASR_AUDIO_TOO_LARGE", "materials", "ASR音频超过128MB限制，已停止下载。")
                    output.write(chunk)
        partial.replace(target)
        return target
    except PipelineError:
        raise
    except Exception:
        raise PipelineError("ASR_AUDIO_DOWNLOAD_FAILED", "materials", "B站ASR音频下载失败，语音识别尚未开始。") from None
    finally:
        partial.unlink(missing_ok=True)
