import assert from "node:assert/strict";
import test from "node:test";

import { jobLimitMs, modelTimeoutMs } from "../src/model-budget";
import { planningPrompt, writingPrompt } from "../src/prompts";
import { compactTranscript } from "../src/transcript-compact";

const SRT = [
  "1",
  "00:00:01,000 --> 00:00:02,500",
  "说到这里",
  "",
  "2",
  "00:00:02,600 --> 00:00:04,000",
  "评论区肯定有人不服了",
  "",
  "3",
  "00:00:04,100 --> 00:00:05,900",
  "“中国人消费低？",
  "",
  "4",
  "00:00:06,000 --> 00:00:07,500",
  "你去看看国外景点",
  "",
  "5",
  "01:01:05,000 --> 01:01:06,500",
  "哪儿不是中国游客",
  "",
  "6",
  "01:01:06,600 --> 01:01:08,000",
  "人山人海？”",
  "",
].join("\n");

const spokenOfSrt = (value: string) => value.split(/\r?\n/).filter((line) => line && !/^\d+$/.test(line) && !/-->/.test(line)).join("").replace(/\s+/g, "");
const spokenOfCompact = (value: string) => value.replace(/\[[\d.]+-[\d.]+\] /g, "").replace(/\s+/g, "");

test("compacts auto-caption fragments into sentence lines with second-level spans", () => {
  const compact = compactTranscript(SRT);
  assert.equal(compact, [
    "[1-5.9] 说到这里 评论区肯定有人不服了 “中国人消费低？",
    "[6-7.5] 你去看看国外景点",
    "[3665-3668] 哪儿不是中国游客 人山人海？”",
  ].join("\n"));
  assert.ok(compact.length < SRT.length / 2);
});

test("keeps every spoken word with LF or CRLF line endings", () => {
  assert.equal(spokenOfCompact(compactTranscript(SRT)), spokenOfSrt(SRT));
  assert.equal(spokenOfCompact(compactTranscript(SRT.replace(/\n/g, "\r\n"))), spokenOfSrt(SRT));
});

test("passes non-SRT text through unchanged", () => {
  assert.equal(compactTranscript("字幕不是 SRT"), "字幕不是 SRT");
  assert.equal(compactTranscript(""), "");
});

test("splits long unpunctuated speech at length or duration limits", () => {
  const cue = (index: number, second: number) => `${index}\n00:00:${String(second).padStart(2, "0")},000 --> 00:00:${String(second + 1).padStart(2, "0")},000\nabcdefghijklmnopqrst\n\n`;
  const compact = compactTranscript(Array.from({ length: 20 }, (_, i) => cue(i + 1, i)).join(""));
  const lines = compact.split("\n");
  assert.ok(lines.length >= 6);
  assert.ok(lines.every((line) => line.length < 80), lines.join("\n"));
});

test("prompts label the compact transcript format", () => {
  const preferences = { writingStyle: "standard" as const, customWritingInstructions: "", allowAiExtensions: true };
  const planning = planningPrompt("[0-1] 你好", "explanatory-2", preferences);
  const writing = writingPrompt("[0-1] 你好", "explanatory-2", { status: "ok", skill_version: "x", video_id: "v", article_outline: [], frames: [] }, [], preferences);
  for (const prompt of [planning, writing]) {
    assert.match(prompt.user, /\[起始秒-结束秒\] 文本/);
    assert.match(prompt.user, /\n\[0-1\] 你好$/);
    assert.doesNotMatch(prompt.user, /SRT 字幕/);
  }
});

test("model timeout grows with prompt size and is capped", () => {
  assert.equal(modelTimeoutMs(180_000, 5_000), 180_000);
  // 68,611 chars = 6 steps of 10K above the first 10K -> +180s
  assert.equal(modelTimeoutMs(180_000, 68_611), 360_000);
  assert.equal(modelTimeoutMs(180_000, 1_000_000), 540_000);
  assert.equal(modelTimeoutMs(240_000, 30_000), 300_000);
});

test("job limit grows with transcript size and is capped", () => {
  assert.equal(jobLimitMs(8 * 60_000, 12_000), 8 * 60_000 + 120_000);
  assert.equal(jobLimitMs(8 * 60_000, 5_000), 8 * 60_000);
  assert.equal(jobLimitMs(8 * 60_000, 10_000_000), 20 * 60_000);
});
