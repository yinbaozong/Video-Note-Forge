import assert from "node:assert/strict";
import test from "node:test";
import { normalizeWritingBody, validateWritingResult } from "../src/artifacts";
import { bindTranscript, insertCoverAfterSummary } from "../src/note-utils";
import { mapPipelineFailure } from "../src/errors";

test("SRT binding replaces invented paths and preserves other content", () => {
  const body = "## 一句话摘要\n解释\n\n## 原始字幕 Transcript\n[[wrong.srt]]\n\n## 附录\n保留\n";
  const next = bindTranscript(body, "YouTube video/transcripts/真实字幕.srt");
  assert.ok(next.includes("[[YouTube video/transcripts/真实字幕.srt]]"));
  assert.ok(!next.includes("wrong.srt"));
  assert.ok(next.includes("## 附录\n保留"));
  assert.equal(bindTranscript(next, "YouTube video/transcripts/真实字幕.srt"), next);
});

test("validation diagnostics reach the popup instead of a bare error code", () => {
  const mapped = mapPipelineFailure({ code: "NOTE_VALIDATION_FAILED", errors: [
    { code: "DETAIL_CONTENT_SHALLOW", message: "需要 900 字" },
  ] });
  assert.match(mapped.message, /需要 900 字/);
  assert.equal(mapped.can_retry_asr, false);
});

test("cover is inserted once below the one-line summary when available", () => {
  const body = "## 一句话摘要\n\n这是摘要。\n\n## 核心知识点速览\n\n- 要点\n";
  const next = insertCoverAfterSummary(body, "YouTube video/assets/demo/cover.jpg");
  assert.match(next, /这是摘要。\n\n!\[\[YouTube video\/assets\/demo\/cover\.jpg\|cover\]\]\n\n## 核心知识点速览/);
  assert.equal(insertCoverAfterSummary(next, "YouTube video/assets/demo/cover.jpg"), next);
});

test("missing cover leaves the body unchanged", () => {
  const body = "## 一句话摘要\n\n这是摘要。\n\n## 核心知识点速览\n";
  assert.equal(insertCoverAfterSummary(body, ""), body);
});

test("repair drafts with YAML, fences, a title or a preamble are normalized instead of rejected", () => {
  const body = "## 一句话摘要\n\n这是摘要。\n\n## 核心知识点速览\n\n- 要点\n";
  const variants = [
    `---\ntitle: 测试\n---\n${body}`,
    `\`\`\`markdown\n${body}\n\`\`\``,
    `以下是修正后的正文：\n\n${body}`,
    `# 北极争夺战\n\n${body}`,
  ];
  for (const variant of variants) assert.equal(normalizeWritingBody(variant), body.trim());
  const result = validateWritingResult({ filename: "测试 - Test.md", topic: "测试", body: variants[0] });
  assert.ok(result.body.startsWith("## 一句话摘要"));
});

test("a body without the required summary is still rejected", () => {
  assert.throws(
    () => validateWritingResult({ filename: "测试 - Test.md", topic: "测试", body: "## 核心知识点速览\n\n- 要点\n" }),
    /NOTE_RESPONSE_INVALID/,
  );
});
