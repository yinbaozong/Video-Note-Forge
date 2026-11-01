const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const extensionRoot = path.resolve(__dirname, "..");

function createWorker(fetchImpl, capture, initialJobState) {
  let listener;
  const stored = initialJobState ? { jobState: initialJobState } : {};
  const context = vm.createContext({
    Headers,
    Response,
    URL,
    clearInterval() {},
    clearTimeout,
    console,
    crypto,
    fetch: fetchImpl,
    setInterval: () => 1,
    setTimeout,
  });
  context.globalThis = context;
  context.chrome = {
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async () => {},
      setTitle: async () => {},
    },
    cookies: {
      getAll: async () => [{ domain: ".youtube.com", name: "SID", path: "/", value: "test" }],
    },
    runtime: {
      getManifest: () => ({ version: "4.2.0" }),
      id: "abcdefghijklmnopabcdefghijklmnop",
      onMessage: { addListener: (value) => { listener = value; } },
    },
    storage: {
      session: {
        get: async (key) => ({ [key]: stored[key] }),
        set: async (patch) => Object.assign(stored, patch),
      },
    },
    tabs: {
      query: async () => [{ id: capture ? 1 : undefined, title: "测试视频 - YouTube", url: "https://www.youtube.com/watch?v=test123" }],
    },
  };
  if (capture) context.chrome.scripting = { executeScript: capture };
  context.importScripts = (filename) => {
    vm.runInContext(fs.readFileSync(path.join(extensionRoot, filename), "utf8"), context, { filename });
  };
  vm.runInContext(fs.readFileSync(path.join(extensionRoot, "service_worker.js"), "utf8"), context, {
    filename: "service_worker.js",
  });

  return {
    send(message) {
      return new Promise((resolve) => {
        assert.equal(listener(message, {}, resolve), true);
      });
    },
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("rendered transcript goes straight to Skill payload without native download capture", async () => {
  let submitted;
  const worker = createWorker(async (url, options = {}) => {
    if (url.endsWith("/active")) return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
    submitted = JSON.parse(options.body);
    return jsonResponse({ type: "accepted", status: "running" });
  }, async options => {
    assert.equal(options.world, "ISOLATED");
    return [{ result: { status: "ok", video_id: "test123", source: "browser:transcript-youtube-panel", entries: [{ start: 0, text: "text" }] } }];
  });
  await worker.send({ type: "start_job" });
  assert.equal(submitted.browser_transcript.source, "browser:transcript-youtube-panel");
  assert.equal(submitted.allow_asr, false);
});

test("failed capture keeps both rendered-panel and native diagnostics", async () => {
  let submitted;
  let captureCall = 0;
  const worker = createWorker(async (url, options = {}) => {
    if (url.endsWith("/active")) return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
    submitted = JSON.parse(options.body);
    return jsonResponse({ type: "accepted", status: "running" });
  }, async () => [{ result: captureCall++ === 0
    ? { status: "panel_unavailable", diagnostic: { hosts: 1, readable_roots: 0 } }
    : { status: "transcript_incomplete", diagnostic: "caption_http_200", entry_count: 4 } }]);

  await worker.send({ type: "start_job" });
  assert.deepEqual(submitted.browser_transcript.diagnostics, {
    rendered: { status: "panel_unavailable", diagnostic: { hosts: 1, readable_roots: 0 } },
    native: { status: "transcript_incomplete", diagnostic: "caption_http_200", entry_count: 4 },
  });
});

test("resume captures the same video's loaded panel even with different URL parameters", async () => {
  let submitted;
  const worker = createWorker(async (url, options = {}) => {
    if (url.endsWith("/active")) return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
    submitted = JSON.parse(options.body);
    return jsonResponse({ type: "accepted", status: "running" });
  }, async () => [{ result: { status: "ok", video_id: "test123", entries: [{ start: 0, text: "loaded" }] } }]);
  await worker.send({ type: "start_job", resume: true, url: "https://www.youtube.com/watch?v=test123&t=12s" });
  assert.equal(submitted.browser_transcript?.status, "ok");
});

test("concurrent starts submit once and status cannot restore the previous failure", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let submitted = 0;
  const worker = createWorker(async (url, options = {}) => {
    if (url.endsWith("/active")) return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) { await gate; return jsonResponse({ status: "ok" }); }
    if (url.endsWith("/latest")) throw new Error("Old history must not be fetched during startup");
    submitted++;
    return jsonResponse({ type: "accepted", status: "running", request_id: JSON.parse(options.body).request_id });
  });
  const first = worker.send({ type: "start_job", allow_asr: true });
  const second = worker.send({ type: "start_job" });
  await new Promise(resolve => setTimeout(resolve, 5));
  const during = await worker.send({ type: "get_status" });
  assert.equal(during.status, "running");
  assert.equal(during.allow_asr, true);
  release();
  await Promise.all([first, second]);
  assert.equal(submitted, 1);
});

test("start job marks active, health, and RPC requests with the extension identity", async () => {
  const requests = [];
  const worker = createWorker(async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith("/active")) return jsonResponse({ type: "status", status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok", version: "4.2.0", current_vault: "C:\\Vault" });
    return jsonResponse({
      type: "accepted",
      status: "running",
      stage: "credentials",
      request_id: "request-1",
      progress_percent: 2,
    });
  });

  const state = await worker.send({ type: "start_job" });
  assert.equal(state.status, "running");
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(
      new Headers(request.options.headers).get("X-YouTube-Reader-Client"),
      "abcdefghijklmnopabcdefghijklmnop@4.2.0"
    );
  }
});

test("settings never report connected when the authenticated RPC is rejected", async () => {
  const worker = createWorker(async (url) => {
    if (url.endsWith("/health")) return jsonResponse({ status: "ok", version: "4.2.0" });
    return jsonResponse({
      type: "error",
      status: "error",
      code: "EXTENSION_CLIENT_REJECTED",
      message: "Chrome 扩展请求未通过本地连接校验。",
      plugin_version: "4.2.0",
    }, 403);
  });

  const response = await worker.send({ type: "get_settings" });
  assert.equal(response.type, "error");
  assert.equal(response.code, "EXTENSION_CLIENT_REJECTED");
  assert.match(response.message, /POST \/rpc/);
  assert.notEqual(response.connected, true);
});

test("terminal status refreshes the same request so resumability is not lost in session cache", async () => {
  const requestId = "timed-out-request";
  const worker = createWorker(async (url) => {
    if (url.endsWith("/active")) return jsonResponse({ status: "idle" });
    if (url.endsWith("/latest")) return jsonResponse({
      type: "error",
      request_id: requestId,
      status: "error",
      stage: "writing",
      code: "MODEL_TIMEOUT",
      message: "模型超时",
      video_url: "https://www.youtube.com/watch?v=test123",
      can_resume: true,
      resume_from: "writing",
      log_path: "C:\\Vault\\YouTube video\\.reader-logs\\timed-out-request.jsonl"
    });
    throw new Error(`Unexpected request: ${url}`);
  }, undefined, {
    request_id: requestId,
    status: "error",
    stage: "writing",
    code: "MODEL_TIMEOUT",
    video_url: "https://www.youtube.com/watch?v=test123",
    can_resume: false
  });

  const state = await worker.send({ type: "get_status" });
  assert.equal(state.can_resume, true);
  assert.equal(state.resume_from, "writing");
  assert.match(state.log_path, /reader-logs/);
});
