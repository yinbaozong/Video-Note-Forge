import { createHash } from "node:crypto";

export const WRITING_RULE_VERSION = "explanatory-3";

export function writingFingerprint(preferences: unknown, contract: string): string {
  return createHash("sha256").update(JSON.stringify({ preferences, contract, rules: WRITING_RULE_VERSION })).digest("hex");
}

export async function validateDiagrams(body: string, render: (source: string) => Promise<void>): Promise<Array<{ code: string; message: string }>> {
  const errors: Array<{ code: string; message: string }> = [];
  for (const section of ["可视化总结", "学习图谱"]) {
    const text = body.match(new RegExp(`^## ${section}(?:[：:][^\\n]*)?[ \\t]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m"))?.[1] || "";
    const blocks = [...text.matchAll(/```mermaid\s*\n([\s\S]*?)```/g)];
    if (!blocks.length) {
      if (/不适用[：:][^\n]{15,}/.test(text)) continue;
      errors.push({ code: "DIAGRAM_MISSING", message: `${section}需要实际 Mermaid 图；不适用时用“不适用：”明确说明原因。` });
      continue;
    }
    for (const block of blocks) {
      try {
        if (!/^\s*(flowchart|graph)\s+(TD|TB|LR)\b/.test(block[1]) || !/-->/.test(block[1])) throw new Error("需要有关系连线的基础流程图");
        if (/\bclick\s|%%\{|<\/?(?:script|iframe)\b/i.test(block[1])) throw new Error("不允许交互脚本或外部内容");
        await render(block[1]);
      } catch {
        errors.push({ code: "DIAGRAM_INVALID", message: `${section}图表无法解析或渲染，请使用基础 flowchart、英文节点ID和双引号中文标签修正。` });
      }
    }
  }
  return errors;
}
