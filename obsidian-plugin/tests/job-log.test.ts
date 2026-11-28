import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { JobLogger, summarizeCaptionCapture } from "../src/job-log";

test("job logger writes correlated JSONL without serializing secrets or prompt bodies", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "youtube-reader-log-"));
  const logPath = path.join(directory, "request.jsonl");
  const logger = new JobLogger(logPath, "request-1", "video-1");

  await logger.write({
    event: "model_request_started",
    stage: "writing",
    model: "deepseek-v4-pro",
    prompt_chars: 12345,
    timeout_ms: 180000,
  });

  const lines = (await fs.readFile(logPath, "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  const event = JSON.parse(lines[0]);
  assert.equal(event.request_id, "request-1");
  assert.equal(event.video_id, "video-1");
  assert.equal(event.prompt_chars, 12345);
  assert.equal("api_key" in event, false);
  assert.equal("prompt" in event, false);
});

test("caption diagnostics retain branch counts without subtitle text or signed URLs", () => {
  const summary = summarizeCaptionCapture({
    status: "page_not_ready",
    diagnostic: "caption_http_403 https://signed-url.invalid/secret",
    diagnostics: {
      rendered: { status: "panel_unavailable", diagnostic: { hosts: 0, rows: 0, secret: "cookie" } },
      native: { status: "page_not_ready", diagnostic: "caption_http_403", entry_count: 0 },
      player: { status: "player_observer_missing", diagnostic: { count: 0, url: "PRIVATE" } },
    },
    entries: [{ start: 0, text: "PRIVATE SUBTITLE" }],
  });
  assert.equal(summary.status, "page_not_ready");
  assert.equal(summary.rendered?.hosts, 0);
  assert.equal(summary.native?.diagnostic, "caption_http_403");
  assert.equal(summary.native?.count, 0);
  assert.equal(summary.player?.status, "player_observer_missing");
  assert.doesNotMatch(JSON.stringify(summary), /signed-url|secret|cookie|PRIVATE/);
});
