#!/usr/bin/env python3
"""Cloud ASR fallback backed by DeepSeek's speech-to-text tool endpoint.

The endpoint accepts at most 120 seconds / 8 MiB per request and returns one
plain text string without timestamps. This module therefore:

1. probes the audio once for silence boundaries and total duration,
2. cuts it into <=110s slices at natural pauses,
3. uploads the slices concurrently as 16 kHz mono Ogg Opus (or PCM WAV),
4. re-attaches approximate timestamps by splitting each slice into sentences
   and distributing the slice time span by text length.

The resulting coarse timeline keeps the SRT / frame-plan pipeline usable even
though the cloud service itself does not expose word-level timing.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from video_common import Deadline, PipelineError, emit_progress

MAX_SLICE_SECONDS = 110.0
MIN_SLICE_SECONDS = 20.0
MAX_SLICE_BYTES = 8 * 1024 * 1024
DEFAULT_CONCURRENCY = 6
SILENCE_ANALYSIS_LIMIT_SECONDS = 1800
DEFAULT_API_BASE = "https://api.deepseek.com"
REQUEST_TIMEOUT_SECONDS = 90
ANALYSIS_TIMEOUT_SECONDS = 120
RETRYABLE_STATUS = {429, 500, 502, 503, 504}
SILENCE_RE = re.compile(r"silence_(?:start|end):\s*([0-9]+(?:\.[0-9]+)?)")
DURATION_RE = re.compile(r"Duration:\s*([0-9]+):([0-9]+):([0-9]+(?:\.[0-9]+)?)")
SENTENCE_PUNCTUATION = "。！？!?；;\n"


@dataclass
class AudioSlice:
    index: int
    start: float
    end: float
    path: Path


@dataclass
class RecognizedSegment:
    start: float
    end: float
    text: str


class TransientASRError(RuntimeError):
    """A retryable transport/service failure for one audio slice."""


def asr_endpoint(api_base: str | None) -> str:
    override = os.environ.get("DEEPSEEK_ASR_URL", "").strip()
    if override:
        return override.rstrip("/")
    base = (api_base or os.environ.get("DEEPSEEK_API_BASE", "") or DEFAULT_API_BASE).strip().rstrip("/")
    host = urllib.parse.urlparse(base).hostname or ""
    if "deepseek" not in host:
        raise PipelineError(
            "ASR_CLOUD_UNSUPPORTED_BASE",
            "materials",
            f"云端语音识别需要 DeepSeek API，当前 API base 是 {base or '(空)'}。",
            action="请在插件设置里把 API base 改为 https://api.deepseek.com，或设置 DEEPSEEK_ASR_URL 指向兼容端点。",
        )
    if base.endswith("/v1"):
        return base + "/tools/asr"
    return base + "/v1/tools/asr"


def read_api_key() -> str:
    key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if not key:
        raise PipelineError(
            "ASR_CLOUD_KEY_MISSING",
            "materials",
            "云端 ASR 没有拿到 API Key。",
            action="请在 Obsidian 插件设置里保存 API Key 后重启一次插件；或在运行脚本前设置 DEEPSEEK_API_KEY 环境变量。",
        )
    return key


def _run(command: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def analyze_audio(ffmpeg: str, audio_path: Path, deadline: Deadline | None) -> tuple[list[float], float]:
    """Return silence midpoints and the audio duration from one ffmpeg pass."""
    timeout = deadline.timeout_for(ANALYSIS_TIMEOUT_SECONDS) if deadline else ANALYSIS_TIMEOUT_SECONDS
    command = [
        ffmpeg, "-hide_banner", "-nostdin", "-i", str(audio_path),
        "-vn", "-af", "silencedetect=noise=-32dB:d=0.35", "-f", "null", "-",
    ]
    try:
        result = _run(command, timeout)
    except (subprocess.TimeoutExpired, OSError):
        return [], 0.0
    stderr = result.stderr or ""
    duration = 0.0
    match = DURATION_RE.search(stderr)
    if match:
        duration = int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))
    numbers = [float(item) for item in SILENCE_RE.findall(stderr)]
    silences = [
        (numbers[index] + numbers[index + 1]) / 2
        for index in range(0, len(numbers) - 1, 2)
    ]
    return silences, duration


def plan_slices(duration: float, silences: list[float]) -> list[tuple[float, float]]:
    """Cut at the silence closest to each 110s boundary, never exceeding 110s."""
    if duration <= 0:
        return []
    ranges: list[tuple[float, float]] = []
    start = 0.0
    while start < duration - 0.05:
        boundary = min(start + MAX_SLICE_SECONDS, duration)
        if boundary >= duration - 0.05:
            ranges.append((start, duration))
            break
        candidates = [
            point for point in silences
            if start + MIN_SLICE_SECONDS <= point <= boundary and point > start + 1.0
        ]
        cut = max(candidates) if candidates else boundary
        if cut <= start + 1.0:
            cut = boundary
        ranges.append((start, cut))
        start = cut
    return ranges


def export_slices(
    ffmpeg: str,
    audio_path: Path,
    work_dir: Path,
    ranges: list[tuple[float, float]],
    deadline: Deadline | None,
) -> list[AudioSlice]:
    work_dir.mkdir(parents=True, exist_ok=True)
    slices: list[AudioSlice] = []
    for index, (start, end) in enumerate(ranges, start=1):
        timeout = min(60, deadline.timeout_for(60)) if deadline else 60
        target = work_dir / f"asr-slice-{index:04d}.opus"
        common = [
            ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
            "-ss", f"{start:.3f}", "-i", str(audio_path), "-t", f"{end - start:.3f}",
            "-vn", "-ac", "1", "-ar", "16000",
        ]
        try:
            result = _run(common + ["-c:a", "libopus", "-b:a", "24k", str(target)], timeout)
            if result.returncode != 0 or not target.exists() or target.stat().st_size == 0:
                target.unlink(missing_ok=True)
                target = work_dir / f"asr-slice-{index:04d}.wav"
                result = _run(common + ["-c:a", "pcm_s16le", str(target)], timeout)
        except (subprocess.TimeoutExpired, OSError) as exc:
            raise PipelineError(
                "ASR_SLICE_FAILED",
                "materials",
                f"第 {index} 段音频切片失败：{exc}",
                action="请确认 ffmpeg 可用后重试。",
            ) from exc
        if result.returncode != 0 or not target.exists() or target.stat().st_size == 0:
            raise PipelineError(
                "ASR_SLICE_FAILED",
                "materials",
                f"第 {index} 段音频切片失败。{(result.stderr or '')[-300:]}",
                action="请确认音频文件完整且 ffmpeg 支持 libopus 或 pcm_s16le。",
            )
        if target.stat().st_size > MAX_SLICE_BYTES:
            raise PipelineError(
                "ASR_SLICE_TOO_LARGE",
                "materials",
                f"第 {index} 段音频超过 8 MiB 上限。",
                action="请缩短切片长度或降低码率。",
            )
        slices.append(AudioSlice(index=index, start=start, end=end, path=target))
    return slices


def split_sentences(text: str) -> list[str]:
    parts: list[str] = []
    buffer: list[str] = []
    for index, char in enumerate(text):
        buffer.append(char)
        boundary = char in SENTENCE_PUNCTUATION
        if char == "." and index + 1 < len(text) and text[index + 1].isspace():
            boundary = True
        if boundary:
            piece = "".join(buffer).strip()
            buffer = []
            if piece:
                parts.append(piece)
    tail = "".join(buffer).strip()
    if tail:
        parts.append(tail)
    merged: list[str] = []
    for piece in parts:
        if merged and (len(piece) < 3 or len(merged[-1]) < 3):
            merged[-1] = (merged[-1] + " " + piece).strip()
        else:
            merged.append(piece)
    return [re.sub(r"\s+", " ", item).strip() for item in merged if item.strip()]


def align_sentences(slice_: AudioSlice, text: str) -> list[RecognizedSegment]:
    sentences = split_sentences(text)
    if not sentences:
        return []
    weights = [max(1, len(item)) for item in sentences]
    total = sum(weights)
    span = max(0.5, slice_.end - slice_.start)
    segments: list[RecognizedSegment] = []
    cursor = slice_.start
    for index, (sentence, weight) in enumerate(zip(sentences, weights)):
        if index == len(sentences) - 1:
            end = max(cursor + 0.25, slice_.end)
        else:
            end = min(slice_.end, cursor + span * weight / total)
        if end <= cursor:
            end = cursor + 0.25
        segments.append(RecognizedSegment(start=cursor, end=end, text=sentence))
        cursor = end
    return segments


def _multipart_body(path: Path) -> tuple[bytes, str]:
    boundary = f"----youtube-note-{uuid.uuid4().hex}"
    suffix = path.suffix.lower()
    content_type = "audio/wav" if suffix == ".wav" else "audio/ogg"
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{path.name}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    ).encode("utf-8")
    tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
    return head + path.read_bytes() + tail, boundary


def request_transcription(endpoint: str, api_key: str, slice_: AudioSlice, timeout: int) -> str:
    body, boundary = _multipart_body(slice_.path)
    request = urllib.request.Request(
        endpoint,
        data=body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        if exc.code in (401, 403):
            raise PipelineError(
                "ASR_CLOUD_KEY_REJECTED",
                "materials",
                f"DeepSeek 拒绝了 API Key（HTTP {exc.code}）。{detail}",
                action="请在插件设置里重新保存有效的 API Key，并确认账户已开通语音识别。",
            ) from exc
        if exc.code in RETRYABLE_STATUS:
            raise TransientASRError(f"HTTP {exc.code}: {detail}") from exc
        raise PipelineError(
            "ASR_CLOUD_REQUEST_FAILED",
            "materials",
            f"云端语音识别失败（HTTP {exc.code}）。{detail}",
            action="请稍后重试；若持续失败，检查账户余额与 DeepSeek 服务状态。",
        ) from exc
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        raise TransientASRError(str(exc)) from exc
    text = str(payload.get("text") or "").strip()
    return text


def transcribe_slice(endpoint: str, api_key: str, slice_: AudioSlice, deadline: Deadline | None) -> str:
    attempts = 3
    last_error = ""
    for attempt in range(attempts):
        timeout = min(REQUEST_TIMEOUT_SECONDS, deadline.timeout_for(REQUEST_TIMEOUT_SECONDS)) if deadline else REQUEST_TIMEOUT_SECONDS
        try:
            return request_transcription(endpoint, api_key, slice_, timeout)
        except TransientASRError as exc:
            last_error = str(exc)
            if attempt == attempts - 1:
                break
            time.sleep(1.0 + attempt * 2.0)
    raise PipelineError(
        "ASR_CLOUD_REQUEST_FAILED",
        "materials",
        f"第 {slice_.index} 段云端识别重试 {attempts} 次仍失败：{last_error[:300]}",
        action="请检查网络与代理后重试。",
    )


def transcribe_cloud(
    audio_path: Path,
    *,
    ffmpeg: str,
    work_dir: Path,
    duration: float = 0.0,
    api_base: str | None = None,
    deadline: Deadline | None = None,
    concurrency: int = DEFAULT_CONCURRENCY,
    progress: Callable[[str, int, int], None] | None = None,
) -> tuple[list[RecognizedSegment], str]:
    api_key = read_api_key()
    endpoint = asr_endpoint(api_base or os.environ.get("DEEPSEEK_API_BASE"))

    def report(message: str, current: int, total: int) -> None:
        emit_progress("materials", message, percent=20, current=current, total=total)
        if progress:
            progress(message, current, total)

    silences: list[float] = []
    probed_duration = 0.0
    # A full silence-detection decode of a 90-minute recording costs more time
    # than it saves; long videos use deterministic 110s cuts instead.
    if duration <= 0 or duration <= SILENCE_ANALYSIS_LIMIT_SECONDS:
        report("正在分析音频并寻找语音停顿。", 0, 0)
        silences, probed_duration = analyze_audio(ffmpeg, audio_path, deadline)
    total_duration = duration or probed_duration
    if total_duration <= 0:
        raise PipelineError(
            "ASR_AUDIO_DURATION_UNKNOWN",
            "materials",
            "无法读取音频时长，已停止云端识别。",
            action="请确认音频文件完整后重试。",
        )
    ranges = plan_slices(total_duration, silences)
    report(f"音频共 {len(ranges)} 段，正在切片转码。", 0, len(ranges))
    slices = export_slices(ffmpeg, audio_path, work_dir, ranges, deadline)

    results: dict[int, str] = {}
    workers = max(1, min(int(concurrency or DEFAULT_CONCURRENCY), 8, len(slices)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(transcribe_slice, endpoint, api_key, slice_, deadline): slice_
            for slice_ in slices
        }
        done = 0
        for future in as_completed(futures):
            slice_ = futures[future]
            try:
                results[slice_.index] = future.result()
            except PipelineError:
                for pending in futures:
                    pending.cancel()
                raise
            done += 1
            report(f"云端语音识别 {done}/{len(slices)} 段。", done, len(slices))

    segments: list[RecognizedSegment] = []
    for slice_ in slices:
        segments.extend(align_sentences(slice_, results.get(slice_.index, "")))
    for slice_ in slices:
        slice_.path.unlink(missing_ok=True)
    if not segments:
        raise PipelineError(
            "ASR_CLOUD_EMPTY",
            "materials",
            "云端语音识别没有返回任何文字。",
            action="请确认视频包含可识别的人声；纯音乐或静音视频无法生成字幕。",
        )
    return segments, "asr:deepseek-cloud:auto"
