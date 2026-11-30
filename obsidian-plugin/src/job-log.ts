import { promises as fs } from "node:fs";
import path from "node:path";

export interface JobLogEvent {
  event: string;
  stage?: string;
  model?: string;
  prompt_chars?: number;
  system_chars?: number;
  user_chars?: number;
  timeout_ms?: number;
  elapsed_ms?: number;
  http_status?: number;
  response_chars?: number;
  provider_request_id?: string;
  error_code?: string;
  error_message?: string;
  resume?: boolean;
  reused_materials?: boolean;
  reused_manifest?: boolean;
  approved_by_user?: boolean;
  screenshot_count?: number;
  warnings?: Array<{ code?: string; message?: string }>;
  caption_capture?: CaptionCaptureSummary;
}

interface CaptionCaptureSummary {
  status?: string;
  source?: string;
  diagnostic?: string;
  count?: number;
  first?: number;
  last?: number;
  hosts?: number;
  rows?: number;
  tables?: number;
  readable_roots?: number;
  invalid_tables?: number;
  incomplete_tables?: number;
  rendered?: CaptionCaptureSummary;
  native?: CaptionCaptureSummary;
  player?: CaptionCaptureSummary;
}

export function summarizeCaptionCapture(raw: unknown, depth = 0): CaptionCaptureSummary {
  if (!raw || typeof raw !== "object") return { status: "not_supplied" };
  const input = raw as Record<string, unknown>;
  const summary: CaptionCaptureSummary = {};
  for (const field of ["status", "source"] as const) {
    const value = input[field];
    if (typeof value === "string" && /^[a-zA-Z0-9_:-]{1,96}$/.test(value)) summary[field] = value;
  }
  const detail = input.diagnostic;
  if (typeof detail === "string" && /^[a-zA-Z0-9_:-]{1,96}$/.test(detail)) summary.diagnostic = detail;
  const metrics = detail && typeof detail === "object" ? detail as Record<string, unknown> : {};
  for (const field of ["count", "first", "last", "hosts", "rows", "tables", "readable_roots", "invalid_tables", "incomplete_tables"] as const) {
    if (typeof metrics[field] === "number" && Number.isFinite(metrics[field])) summary[field] = metrics[field];
  }
  if (Array.isArray(input.entries)) {
    summary.count = input.entries.length;
    const first = input.entries[0]?.start;
    const last = input.entries.at(-1)?.start;
    if (typeof first === "number" && Number.isFinite(first)) summary.first = first;
    if (typeof last === "number" && Number.isFinite(last)) summary.last = last;
  }
  if (typeof input.entry_count === "number" && Number.isFinite(input.entry_count) && !Array.isArray(input.entries)) {
    summary.count = input.entry_count;
  }
  const branches = input.diagnostics as Record<string, unknown> | undefined;
  if (depth === 0 && branches && typeof branches === "object") {
    for (const field of ["rendered", "native", "player"] as const) {
      if (branches[field]) summary[field] = summarizeCaptionCapture(branches[field], depth + 1);
    }
  }
  return summary;
}

const EVENT_FIELDS: Array<keyof JobLogEvent> = [
  "event", "stage", "model", "prompt_chars", "system_chars", "user_chars",
  "timeout_ms", "elapsed_ms", "http_status", "response_chars", "provider_request_id",
  "error_code", "error_message", "resume", "reused_materials", "reused_manifest",
  "screenshot_count", "caption_capture",
];

export class JobLogger {
  constructor(
    readonly path: string,
    private readonly requestId: string,
    private readonly videoId: string,
  ) {}

  async write(input: JobLogEvent): Promise<void> {
    const event: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      request_id: this.requestId,
      video_id: this.videoId,
    };
    for (const key of EVENT_FIELDS) {
      if (input[key] !== undefined) event[key] = input[key];
    }
    await fs.mkdir(path.dirname(this.path), { recursive: true });
    await fs.appendFile(this.path, `${JSON.stringify(event)}\n`, "utf8");
  }
}
