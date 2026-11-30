const TIMESTAMP = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})(?:\s|$)/;
const SENTENCE_END = /[。！？!?…]+["'”’」』）)\]]*\s*$/u;
const MAX_LINE_CHARS = 60;
const MAX_LINE_SECONDS = 8;

interface Cue { start: number; end: number; text: string }

function seconds(match: readonly string[], offset: number): number {
  const fraction = String(match[offset + 3] || "0");
  const divisor = 10 ** fraction.length;
  return Number(match[offset]) * 3600 + Number(match[offset + 1]) * 60 + Number(match[offset + 2]) + Number(fraction) / divisor;
}

function parseCues(transcript: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of transcript.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/)) {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
    const header = lines.findIndex((line, index) => index <= 1 && TIMESTAMP.test(line));
    if (header < 0) continue;
    const match = TIMESTAMP.exec(lines[header])!;
    const text = lines.slice(header + 1).join(" ").replace(/\s+/g, " ").trim();
    if (text) cues.push({ start: seconds(match, 1), end: seconds(match, 5), text });
  }
  return cues;
}

/**
 * Turn per-fragment SRT (auto captions average ~1.5s and ~10 chars per cue, yet each
 * cue carries ~30 chars of index and timecode) into `[start-end] text` lines. The model
 * only needs second-level anchors, so the prompt shrinks several times without losing
 * any spoken text. Non-SRT input is returned unchanged.
 */
export function compactTranscript(transcript: string): string {
  const cues = parseCues(transcript);
  if (cues.length < 4) return transcript.trim();
  const lines: string[] = [];
  let start = cues[0].start;
  let end = cues[0].end;
  let text = "";
  const flush = () => {
    if (text) lines.push(`[${round(start)}-${round(end)}] ${text}`);
    text = "";
  };
  for (const cue of cues) {
    if (text && (SENTENCE_END.test(text) || text.length >= MAX_LINE_CHARS || cue.start - start >= MAX_LINE_SECONDS)) flush();
    if (!text) start = cue.start;
    text = text ? `${text} ${cue.text}` : cue.text;
    end = cue.end;
  }
  flush();
  return lines.join("\n");
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
