import { requestUrl } from "obsidian";

import {
  validateApiCredentials,
  type CredentialValidationOptions,
} from "./credential-validation";
import type { JobLogger } from "./job-log";

export interface ChatJsonOptions {
  apiBase: string;
  apiKey: string;
  model: string;
  system: string;
  user: string;
  signal: AbortSignal;
  temperature?: number;
  timeoutMs?: number;
  stage?: string;
  logger?: JobLogger;
}

export async function requestChatJson<T>(options: ChatJsonOptions): Promise<T> {
  const base = options.apiBase.replace(/\/+$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 180_000;
  const startedAt = Date.now();
  await options.logger?.write({
    event: "model_request_started",
    stage: options.stage,
    model: options.model,
    prompt_chars: options.system.length + options.user.length,
    system_chars: options.system.length,
    user_chars: options.user.length,
    timeout_ms: timeoutMs,
  });
  const request = requestUrl({
    url,
    method: "POST",
    contentType: "application/json",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: options.model,
      temperature: options.temperature ?? 0.1,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: options.system },
        { role: "user", content: options.user },
      ],
    }),
  });
  let response;
  try {
    response = await raceAbort(request, options.signal, timeoutMs);
  } catch (error) {
    const message = String((error as Error).message || error);
    const code = message.split(":", 1)[0] || "MODEL_REQUEST_FAILED";
    await options.logger?.write({
      event: code === "MODEL_TIMEOUT" ? "model_request_timed_out" : "model_request_failed",
      stage: options.stage,
      model: options.model,
      timeout_ms: timeoutMs,
      elapsed_ms: Date.now() - startedAt,
      error_code: code,
      error_message: message,
    });
    if (code === "MODEL_TIMEOUT" && options.logger) {
      void request.then((lateResponse) => options.logger?.write({
        event: "model_late_response",
        stage: options.stage,
        model: options.model,
        elapsed_ms: Date.now() - startedAt,
        http_status: lateResponse.status,
        response_chars: String(lateResponse.json?.choices?.[0]?.message?.content || "").length,
        provider_request_id: responseRequestId(lateResponse.headers),
      })).catch(() => {});
    }
    throw error;
  }
  const content = response.json?.choices?.[0]?.message?.content;
  await options.logger?.write({
    event: "model_response_received",
    stage: options.stage,
    model: options.model,
    elapsed_ms: Date.now() - startedAt,
    http_status: response.status,
    response_chars: typeof content === "string" ? content.length : 0,
    provider_request_id: responseRequestId(response.headers),
  });
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("MODEL_RESPONSE_INVALID: 模型没有返回可解析的 JSON 内容。");
  }
  return parseJsonObject<T>(content);
}

function responseRequestId(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  return headers["x-request-id"] || headers["x-requestid"] || headers["request-id"];
}

export function probeApiCredentials(options: CredentialValidationOptions): Promise<string> {
  return validateApiCredentials(options, async (request) => {
    const response = await requestUrl(request);
    return { status: response.status, json: response.json, text: response.text };
  });
}

export function parseJsonObject<T>(content: string): T {
  const unfenced = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("MODEL_JSON_INVALID: 模型输出不包含 JSON 对象。");
  try {
    return JSON.parse(unfenced.slice(start, end + 1)) as T;
  } catch (error) {
    throw new Error(`MODEL_JSON_INVALID: ${(error as Error).message}`);
  }
}

/** A slow-but-valid answer arriving just after the soft timeout must not be thrown away. */
const LATE_GRACE_MS = 30_000;

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  if (signal.aborted) throw new Error("CANCELLED: 任务已停止。");
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let softTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      if (softTimer) clearTimeout(softTimer);
      if (graceTimer) clearTimeout(graceTimer);
      signal.removeEventListener("abort", abort);
      callback();
    };
    const abort = () => finish(() => reject(new Error("CANCELLED: 任务已停止。")));
    softTimer = setTimeout(() => {
      graceTimer = setTimeout(() => finish(
        () => reject(new Error(`MODEL_TIMEOUT: 模型在 ${Math.round((timeoutMs + LATE_GRACE_MS) / 1000)} 秒内没有返回 HTTP 响应（含 30 秒迟到宽限）。`)),
      ), LATE_GRACE_MS);
    }, timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}
