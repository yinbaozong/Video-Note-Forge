import type { FrameManifest } from "./artifacts";
import type { YouTubeReaderSettings } from "./settings";

export interface WritingPreferences {
  writingStyle: YouTubeReaderSettings["writingStyle"];
  customWritingInstructions: string;
  allowAiExtensions: boolean;
}

function preferenceLines(preferences: WritingPreferences): string[] {
  const style = preferences.writingStyle === "detailed" ? "详细教程：充分解释步骤、原理、参数与因果。"
    : preferences.writingStyle === "plain" ? "通俗讲解：少用行话，用清晰类比解释术语。"
      : "标准学习笔记：兼顾完整性与复习效率。";
  return [
    `写作风格：${style}`,
    `自定义要求：${preferences.customWritingInstructions || "无"}`,
    preferences.allowAiExtensions
      ? "允许适量补充必要背景、推导和假设算例，但只能放入独立的“## 延伸解读（AI补充）”，明确其不是视频内容；假设算例不得冒充实测，不编造引用，不借补充掩盖字幕缺失。"
      : "不得添加视频外知识，也不要生成延伸解读章节。",
  ];
}

export function planningPrompt(transcript: string, contract: string, preferences: WritingPreferences): { system: string; user: string } {
  return {
    system: [
      "你是视频学习笔记的证据规划器。只根据字幕规划文章结构与定点截图，不写文章。",
      "必须返回单个严格 JSON 对象，不使用 Markdown 代码块。",
      "时间点必须是数字秒数；不得编造字幕中没有的内容。",
    ].join("\n"),
    user: [
      "请返回：{\"article_outline\":[...],\"frames\":[...]}。",
      "article_outline 必须有 3-8 项，每项包含 section_id、title、start、end、core_claims、learning_goal。",
      "自动按内容安排讲法：科普讲原理与证据，DIY讲操作和验证，评测讲测试条件与取舍，旅行讲地点、体验与信息时效；混合视频按章调整，不额外发分类请求。",
      "core_claims 要覆盖重要参数及其条件、实验对照、失败与迭代、局限、不确定性、赞助语境；按理解所需的前置关系规划，不照搬视频口播顺序。",
      "按字幕结束时间确定最少章节数：10分钟内3章，10-30分钟4章，30-60分钟5章，60分钟以上6章。",
      "frames 每项包含 section_id、timestamp、purpose、required，通常 6-14 张，最多 24 张。",
      "优先选择实物、步骤、界面、图表、参数、对比和结果；纯口播章节不要硬凑截图。",
      "purpose 必须用中文具体说明画面如何帮助理解对应章节。",
      "难理解的原理、关键操作、经典实验和结果必须规划对应截图；真正的前后对比安排两张独立时间点，标明分别应观察什么。没有对应画面不可凑图或伪造证据。",
      ...preferenceLines(preferences),
      "\n笔记契约：\n",
      contract,
      "\n字幕（每行格式：[起始秒-结束秒] 文本）：\n",
      transcript,
    ].join("\n"),
  };
}

/** Mirror of validate_note.py: hard floor for the detailed summary, 80 chars per minute, clamped. */
export function detailMinimum(minutes: number): number {
  return Math.max(900, Math.min(4000, Math.floor(minutes * 80)));
}

/** Soft target that leaves headroom above the floor for long videos; rounded to hundreds. */
export function detailTarget(minutes: number): number {
  return Math.max(2500, Math.min(7000, Math.round(minutes * 80 / 100) * 100));
}

export function parseDurationSeconds(raw: string | null | undefined): number {
  const parts = (raw || "").trim().split(":").map((part) => Number(part));
  if (!parts.length || parts.length > 3 || parts.some((part) => !Number.isFinite(part))) return 0;
  return Math.max(0, parts.reduce((total, part) => total * 60 + part, 0));
}

function detailLengthGuidance(durationSeconds: number): string[] {
  if (!durationSeconds) return [];
  const minutes = durationSeconds / 60;
  return [
    `本视频约 ${Math.round(minutes)} 分钟：“## 详细内容总结”这一章本身（不含速览、延伸解读、行动建议和术语表）至少约 ${detailMinimum(minutes)} 个中文字符，建议约 ${detailTarget(minutes)} 个。`,
    "各章篇幅按该章字幕量分配，先完整讲完后半部分再收尾；禁止前松后紧，最后一章不得压缩成几句。不得用“作者提到……”“他还解释了……”之类复述已有内容或视频外知识凑字数。",
  ];
}

/** Per-chapter Chinese character counts of the detailed summary, for targeted repairs. */
export function detailChapterLengths(body: string): string {
  const details = reSection(body, "详细内容总结");
  if (!details) return "";
  const chapters = [...details.matchAll(/^###\s+(.+?)\s*$/gm)];
  return chapters.map((chapter, index) => {
    const end = chapters[index + 1]?.index ?? details.length;
    const count = (details.slice(chapter.index! + chapter[0].length, end).match(/[\u3400-\u9fff]/g) || []).length;
    return `${chapter[1].trim()}：${count} 字`;
  }).join("；");
}

function reSection(body: string, name: string): string | null {
  const match = new RegExp(`^## ${name}(?:[：:][^\\n]*)?[ \\t]*$`, "m").exec(body);
  if (!match) return null;
  const rest = body.slice(match.index! + match[0].length);
  const next = /^## /m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

export function writingPrompt(
  transcript: string,
  contract: string,
  manifest: FrameManifest,
  vaultFrames: Array<Record<string, unknown>>,
  preferences: WritingPreferences,
  durationSeconds = 0,
): { system: string; user: string } {
  return {
    system: [
      "你是严谨的中文学习笔记作者。只返回严格 JSON：{\"filename\":\"中文标题 - English Title.md\",\"topic\":\"简短中文主题\",\"body\":\"...\"}。",
      "原视频总结由字幕支撑，额外解释仅放在标注章节；截图只作为对应段落的视觉证据，不确定内容标记“待确认”。",
      "正文以中文为主，禁止顶层 # 标题，必须从 ## 一句话摘要开始。",
      "专业术语首次出现必须写成“中文术语（English Full Name, ABBR）”；无公认缩写时可省略 ABBR，但不能省略英文全称。",
    ].join("\n"),
    user: [
      "根据字幕、文章计划和真实截图清单生成可长期复习的完整笔记。",
      "面向有动手经验但不一定熟悉本领域的爱好者；陌生领域先交代必要概念，按问题、原理、条件、证据、结果与局限连贯讲解。每段解决一个问题，不写提纲式复述。",
      "约25分钟且信息丰富的视频目标5000—7000个中文字符，按信息密度浮动；主要篇幅用于主体讲解，不以重复摘要、空泛行动建议或冗长术语表凑字数。",
      ...detailLengthGuidance(durationSeconds),
      "不漏实验对照、重要数字的单位与条件、修正后仍存在的问题、作者推测、未来设想与商业赞助。体验与作者评价不能写成普遍事实。",
      "详细内容总结必须逐一使用 article_outline 的 title 作为完全一致的 ### 标题。",
      "在对应论述附近使用清单给出的 obsidian_embed，并在图片前后写中文解释；不得使用未列出的图片。",
      "不要输出 YAML，YAML 将由插件安全保留和更新。不要粘贴完整字幕。",
      "原始字幕章节的链接由程序填入，不要猜测文件路径。图片说明放在每张图片之后。",
      "图注写观察重点与证据边界，不重复“图片展示了”；你只收到截图时间点和用途描述，不能臆造画面文字或读数，单帧不能声称展示完整动画或多条件对比。",
      "可视化总结与学习图谱各生成一张基础 Mermaid flowchart：前者表达流程、因果或决策，后者表达概念关系。英文节点ID、双引号中文标签，5—12个节点，带关系连线；不可用图片清单或项目列表冒充图。确实不适用时写“不适用：”并充分解释，不画装饰图。",
      "专业术语表固定使用“中文术语｜缩写｜English Full Name｜中文解释”四列。保留视频定义或公认的缩写，例如 VLA｜Vision-Language-Action、DoF｜Degree of Freedom、CAD｜Computer-Aided Design；不得漏掉缩写，也不能用缩写替代全称。没有通用缩写才填“—”，不要编造。中文解释说明视频语境中的含义和作用。",
      "不要插入封面图；若素材含封面，程序会将它固定放在一句话摘要下方。",
      ...preferenceLines(preferences),
      "\n笔记契约：\n",
      contract,
      "\n抽帧清单：\n",
      JSON.stringify({ article_outline: manifest.article_outline, frames: vaultFrames }, null, 2),
      "\n字幕（每行格式：[起始秒-结束秒] 文本）：\n",
      transcript,
    ].join("\n"),
  };
}

export function repairPrompt(
  body: string,
  errors: unknown,
  contract: string,
  manifest: FrameManifest,
  vaultFrames: Array<Record<string, unknown>>,
  filename: string,
  preferences: WritingPreferences,
  transcript: string,
): { system: string; user: string } {
  const chapterLengths = detailChapterLengths(body);
  const codes = new Set(Array.isArray(errors) ? errors.map((item) => String((item as { code?: string })?.code || "")) : []);
  const needsDepth = [...codes].some((code) => code.startsWith("DETAIL_") || code === "OUTLINE_CHAPTER_MISSING");
  return {
    system: "你只修正现有中文学习笔记的校验问题。返回严格 JSON {\"filename\":\"...\",\"topic\":\"简短中文主题\",\"body\":\"...\"}，不得输出 YAML。专业术语首次出现必须包含英文全称，术语表必须同时包含英文全称和中文语境解释。",
    user: [
      `文件名保持为：${filename}`,
      "只进行一次有针对性的修正，不删除原有有效知识，不重新提取素材。",
      "保持完整讲解、实验条件、证据边界与独立AI补充；图表错误只修对应Mermaid代码，禁止拿文字清单替代图。",
      "术语表保留四列“中文术语｜缩写｜English Full Name｜中文解释”，修正时不能删掉VLA、DoF、CAD等已有缩写；无通用缩写填“—”，不得编造。",
      ...(needsDepth ? [
        "本次必须补足详细内容总结的深度：只能依据下方字幕补充被遗漏或被压缩的具体信息（参数、步骤、失败与结果、作者取舍），优先扩写字数最少的章节，并把该章字幕对应的时间段讲完整。",
        "严禁用“作者提到……”“他还解释了……”之类复述已有内容，或视频外知识来凑字数；原稿中这类复述句应删除并用字幕里的具体信息替换。",
        ...(chapterLengths ? [`各章当前中文字数：${chapterLengths}。`] : []),
      ] : []),
      ...preferenceLines(preferences),
      "\n校验错误：\n",
      JSON.stringify(errors, null, 2),
      "\n笔记契约：\n",
      contract,
      "\n允许使用的截图：\n",
      JSON.stringify({ article_outline: manifest.article_outline, frames: vaultFrames }, null, 2),
      "\n当前正文：\n",
      body,
      "\n字幕（补充内容的唯一来源，每行格式：[起始秒-结束秒] 文本）：\n",
      transcript,
    ].join("\n"),
  };
}
