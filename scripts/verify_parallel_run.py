"""Opt-in live acceptance: watch one browser-started Bilibili job, submit one YouTube job.

Never prints credentials or provider keys. A report makes re-running the observer idempotent.
"""
from __future__ import annotations

import argparse
import http.cookiejar
import json
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

BASE = "http://127.0.0.1:32191"
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def request(endpoint: str, payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(BASE + endpoint, data=data, headers={"X-YouTube-Reader-Client": "codex-validation@4.2.0", "Content-Type": "application/json"})
    with OPENER.open(req, timeout=15) as response:
        return json.load(response)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bilibili", required=True)
    parser.add_argument("--youtube", required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--allow-model-requests", action="store_true")
    parser.add_argument("--wait-seconds", type=int, default=120)
    args = parser.parse_args()
    if not args.allow_model_requests:
        parser.error("--allow-model-requests requires user approval for normal API costs")
    expected_bili = urllib.parse.urlsplit(args.bilibili).path.rstrip("/")
    report = json.loads(args.report.read_text(encoding="utf-8")) if args.report.exists() else {"observations": [], "overlap": False}
    def save():
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    if not report.get("bilibili_request_id"):
        until = time.monotonic() + args.wait_seconds
        while time.monotonic() < until:
            jobs = request("/jobs")["jobs"]
            job = next((row for row in jobs if row.get("status") == "running" and row.get("stage") in {"planning", "frames", "writing"} and urllib.parse.urlsplit(row.get("video_url", "")).path.rstrip("/") == expected_bili), None)
            if job:
                report["bilibili_request_id"] = job["request_id"]
                save()
                break
            time.sleep(3)
        else:
            print("No matching live Bilibili job appeared; no model request was submitted.", flush=True)
            return 3
    if not report.get("youtube_request_id"):
        jar = http.cookiejar.MozillaCookieJar(str(Path.home() / ".config/opencode/credentials/youtube-transcript/cookies.youtube.txt"))
        jar.load(ignore_discard=True, ignore_expires=False)
        cookies = [{"domain": cookie.domain, "name": cookie.name, "value": cookie.value, "path": cookie.path, "secure": cookie.secure, "expirationDate": cookie.expires or 0} for cookie in jar if cookie.domain.lstrip(".") == "youtube.com" or cookie.domain.endswith(".youtube.com")]
        if not cookies: raise RuntimeError("No usable saved YouTube cookie; no model request submitted.")
        # Save the id before POST so observer restarts cannot silently double-submit.
        report["youtube_request_id"] = str(uuid.uuid4())
        save()
        result = request("/rpc", {"type": "start_job", "request_id": report["youtube_request_id"], "url": args.youtube, "video_title": "并行验收：仿生机械臂", "cookies": cookies, "resume": False, "allow_asr": False})
        if result.get("active_request_id"):
            report["youtube_request_id"] = result["active_request_id"]
            save()
    until = time.monotonic() + 13 * 60
    while time.monotonic() < until:
        states = [request("/status?request_id=" + urllib.parse.quote(report[key])) for key in ["bilibili_request_id", "youtube_request_id"]]
        row = [{key: state.get(key) for key in ["request_id", "status", "stage", "progress_percent", "note_path", "screenshot_dir", "log_path", "code"]} for state in states]
        report["observations"].append({"time": time.time(), "tasks": row})
        report["overlap"] = report["overlap"] or all(state.get("status") == "running" for state in states)
        report["results"] = row
        save()
        print(json.dumps({"overlap": report["overlap"], "tasks": [{"status": state.get("status"), "stage": state.get("stage"), "percent": state.get("progress_percent")} for state in states]}), flush=True)
        if all(state.get("status") in {"ok", "error", "cancelled"} for state in states):
            return 0 if report["overlap"] and all(state["status"] == "ok" for state in states) else 2
        time.sleep(10)
    print("Observation deadline reached; jobs were not restarted or cancelled.", flush=True)
    return 3


if __name__ == "__main__": raise SystemExit(main())
