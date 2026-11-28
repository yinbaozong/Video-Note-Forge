import assert from "node:assert/strict";
import test from "node:test";
import { writingPrompt, planningPrompt, repairPrompt } from "../src/prompts";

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
  const manifest = { status: "ok", skill_version: "4.3.1", video_id: "v", article_outline: [], frames: [] };
  for (const prompt of [planningPrompt("字幕", "explanatory-2", preferences), repairPrompt("正文", [], "explanatory-2", manifest, [], "标题.md", preferences)]) {
    assert.match(prompt.user, /重点解释误差/);
    assert.match(prompt.user, /不得添加视频外知识/);
    assert.match(prompt.user, /explanatory-2/);
  }
});
