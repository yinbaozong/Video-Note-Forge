import assert from "node:assert/strict";
import test from "node:test";
import { detailChapterLengths, detailMinimum, detailTarget, parseDurationSeconds, writingPrompt, planningPrompt, repairPrompt } from "../src/prompts";

const preferences = { writingStyle: "standard" as const, customWritingInstructions: "", allowAiExtensions: true };
const manifest = { status: "ok", skill_version: "4.3.1", video_id: "v", article_outline: [], frames: [] };

test("custom writing and separately labelled AI extension reach the writer", () => {
  const prompt = writingPrompt("字幕", "契约", { status: "ok", skill_version: "x", video_id: "v", article_outline: [], frames: [] }, [], {
    writingStyle: "detailed", customWritingInstructions: "补充材料选择建议", allowAiExtensions: true,
  });
  assert.match(prompt.user, /详细教程/);
  assert.match(prompt.user, /延伸解读（AI补充）/);
  assert.match(prompt.user, /补充材料选择建议/);
  assert.match(prompt.user, /中文术语｜缩写｜English Full Name｜中文解释/);
  assert.match(prompt.user, /VLA｜Vision-Language-Action/);
});

test("planning and repair share preferences and extension opt-out", () => {
  const preferences = { writingStyle: "plain" as const, customWritingInstructions: "重点解释误差", allowAiExtensions: false };
  for (const prompt of [planningPrompt("字幕", "explanatory-2", preferences), repairPrompt("正文", [], "explanatory-2", manifest, [], "标题.md", preferences, "字幕")]) {
    assert.match(prompt.user, /重点解释误差/);
    assert.match(prompt.user, /不得添加视频外知识/);
    assert.match(prompt.user, /explanatory-2/);
  }
});

test("writing prompt scales the detailed-summary floor with duration like the validator", () => {
  assert.equal(detailMinimum(20), 1600);
  assert.equal(detailMinimum(91), 4000);
  assert.equal(detailMinimum(2), 900);
  assert.equal(detailTarget(91), 7000);
  assert.equal(parseDurationSeconds("01:31:08"), 5468);
  assert.equal(parseDurationSeconds(""), 0);
  assert.equal(parseDurationSeconds("abc"), 0);
  const short = writingPrompt("[0-1] 你好", "契约", manifest, [], preferences);
  assert.doesNotMatch(short.user, /详细内容总结”这一章本身/);
  const long = writingPrompt("[0-1] 你好", "契约", manifest, [], preferences, parseDurationSeconds("01:31:08"));
  assert.match(long.user, /本视频约 91 分钟/);
  assert.match(long.user, /至少约 4000 个中文字符，建议约 7000 个/);
  assert.match(long.user, /禁止前松后紧/);
});

test("depth repairs receive the transcript and per-chapter lengths", () => {
  const body = "## 一句话摘要\n摘要\n\n## 详细内容总结\n### 项目背景\n" + "字".repeat(150) + "\n### 后期精修\n" + "字".repeat(40) + "\n\n## 可视化总结\n图\n";
  assert.equal(detailChapterLengths(body), "项目背景：150 字；后期精修：40 字");
  const prompt = repairPrompt(body, [{ code: "DETAIL_CONTENT_SHALLOW", message: "需要 4000 字" }], "契约", manifest, [], "标题.md", preferences, "[10-20] 字幕原文");
  assert.match(prompt.user, /补充内容的唯一来源/);
  assert.match(prompt.user, /\[10-20\] 字幕原文$/);
  assert.match(prompt.user, /各章当前中文字数：项目背景：150 字；后期精修：40 字/);
  assert.match(prompt.user, /严禁用“作者提到/);
  const diagramOnly = repairPrompt("## 可视化总结\n```mermaid\n```", [{ code: "DIAGRAM_INVALID", message: "坏图" }], "契约", manifest, [], "标题.md", preferences, "[10-20] 字幕原文");
  assert.doesNotMatch(diagramOnly.user, /严禁用“作者提到/);
});
