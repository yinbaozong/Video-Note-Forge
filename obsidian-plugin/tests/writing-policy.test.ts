import assert from "node:assert/strict";
import test from "node:test";
import { writingFingerprint, validateDiagrams } from "../src/writing-policy";

test("changing contract invalidates writing cache while identical inputs stay stable", () => {
  assert.notEqual(writingFingerprint({ style: "standard" }, "old"), writingFingerprint({ style: "standard" }, "new"));
  assert.equal(writingFingerprint({}, "same"), writingFingerprint({}, "same"));
});

test("lists cannot pass as diagrams and render failures are actionable", async () => {
  const missing = await validateDiagrams("## 可视化总结\n- 图片列表\n## 学习图谱\n- 概念列表", async () => {});
  assert.equal(missing.length, 2);
  const body = "## 可视化总结\n```mermaid\nflowchart TD\nA-->B\n```\n## 学习图谱\n```mermaid\nflowchart TD\nA-->C\n```";
  assert.equal((await validateDiagrams(body, async () => {})).length, 0);
  const titled = body.replace("## 可视化总结", "## 可视化总结：从扫描到修改").replace("## 学习图谱", "## 学习图谱：概念关系");
  assert.equal((await validateDiagrams(titled, async () => {})).length, 0);
  assert.equal((await validateDiagrams(body, async () => { throw new Error("syntax"); })).length, 2);
});
