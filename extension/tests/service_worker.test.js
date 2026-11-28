const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const extensionRoot = path.resolve(__dirname, "..");

function createWorker(fetchImpl, capture, initialJobState) {
  let listener;
  let activeTab = { id: capture ? 1 : undefined, title: "测试视频 - YouTube", url: "https://www.youtube.com/watch?v=test123" };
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
      getAll: async ({ domain }) => [{ domain: `.${domain}`, name: domain === "bilibili.com" ? "SESSDATA" : "SID", path: "/", value: "test" }],
    },
    runtime: {
      getManifest: () => ({ version: "4.3.0" }),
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
      query: async () => [activeTab],
    },
  };
  if (capture) context.chrome.scripting = { executeScript: capture };
  context.importScripts = (filename) => {
    vm.runInContext(fs.readFileSync(path.join(extensionRoot, filename), "utf8"), context, { filename });
    if (filename === "caption-capture.js") {
      const captureCaptions = context.YouTubeReaderCaptionCapture.captureCaptions;
      context.YouTubeReaderCaptionCapture.captureCaptions = options => {
        let now = 0;
        return captureCaptions({ ...options, now: () => now, sleep: async ms => { now += ms; } });
      };
    }
  };
  vm.runInContext(fs.readFileSync(path.join(extensionRoot, "service_worker.js"), "utf8"), context, {
    filename: "service_worker.js",
  });

  return {
    selectVideo(id, tabId = 2) { activeTab = { id: tabId, title: `${id} - YouTube`, url: `https://www.youtube.com/watch?v=${id}` }; },
    selectUrl(url, tabId = 2) { activeTab = { id: tabId, title: "B站视频", url }; },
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
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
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

test("forced ASR skips caption capture and submits force_asr to the plugin", async () => {
  let submitted;
  let captureCalls = 0;
  const worker = createWorker(async (url, options = {}) => {
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
    submitted = JSON.parse(options.body);
    return jsonResponse({ type: "accepted", status: "running" });
  }, async () => {
    captureCalls += 1;
    throw Error("forced ASR must not read page captions");
  });
  await worker.send({ type: "start_job", force_asr: true });
  assert.equal(submitted.allow_asr, true);
  assert.equal(submitted.force_asr, true);
  assert.equal(submitted.browser_transcript, undefined);
  assert.equal(captureCalls, 0);
});

test("Bilibili submits selected part and only Bilibili cookies, without YouTube caption injection", async () => {
  let submitted;
  const worker = createWorker(async (url, options = {}) => {
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
    if (new URL(url).pathname === "/health") return jsonResponse({ status: "ok" });
    submitted = JSON.parse(options.body);
    return jsonResponse({ type: "accepted", status: "queued", request_id: submitted.request_id });
  }, async () => { throw Error("YouTube capture must not run for Bilibili"); });
  worker.selectUrl("https://www.bilibili.com/video/BV17YHY6LEPN/?p=2");
  const state = await worker.send({ type: "start_job" });
  assert.equal(state.status, "queued");
  assert.equal(submitted.url, "https://www.bilibili.com/video/BV17YHY6LEPN/?p=2");
  assert.equal(submitted.browser_transcript, undefined);
  assert.equal(submitted.cookies[0].domain, ".bilibili.com");
});

test("different video pages submit independent jobs while the first start is still pending", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const submitted = [];
  let firstHealth = true;
  const worker = createWorker(async (url, options = {}) => {
    const endpoint = new URL(url);
    if (endpoint.pathname === "/active") {
      assert.ok(endpoint.searchParams.get("url"));
      return jsonResponse({ status: "idle" });
    }
    if (endpoint.pathname === "/health") {
      if (firstHealth) { firstHealth = false; await gate; }
      return jsonResponse({ status: "ok" });
    }
    const payload = JSON.parse(options.body);
    submitted.push(payload);
    return jsonResponse({ type: "accepted", status: "running", request_id: payload.request_id });
  });
  const a = worker.send({ type: "start_job" });
  await new Promise(resolve => setTimeout(resolve, 0));
  worker.selectVideo("second-video");
  const b = await worker.send({ type: "start_job" });
  assert.equal(b.video_url, "https://www.youtube.com/watch?v=second-video");
  release(); await a;
  assert.equal(submitted.length, 2);
  assert.notEqual(submitted[0].request_id, submitted[1].request_id);
  assert.deepEqual(submitted.map(item => new URL(item.url).searchParams.get("v")).sort(), ["second-video", "test123"]);
});

test("failed capture keeps both rendered-panel and native diagnostics", async () => {
  let submitted;
  const worker = createWorker(async (url, options = {}) => {
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
    submitted = JSON.parse(options.body);
    return jsonResponse({ type: "accepted", status: "running" });
  }, async options => [{ result: options.world === "ISOLATED"
    ? { status: "panel_unavailable", diagnostic: { hosts: 1, readable_roots: 0 } }
    : options.args[1]?.cacheOnly ? { status: "player_cache_unavailable" }
    : { status: "transcript_incomplete", diagnostic: "caption_http_200", entry_count: 4 } }]);

  await worker.send({ type: "start_job" });
  assert.deepEqual(submitted.browser_transcript.diagnostics, {
    rendered: { status: "panel_unavailable", diagnostic: { hosts: 1, readable_roots: 0 } },
    native: { status: "transcript_incomplete", diagnostic: "caption_http_200", entry_count: 4 },
    player: { status: "player_cache_unavailable" },
  });
});

test("late player captions are submitted to the Skill without ASR or a second native download", async () => {
  let submitted;
  let native = 0;
  const worker = createWorker(async (url, options = {}) => {
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
    submitted = JSON.parse(options.body);
    return jsonResponse({ type: "accepted", status: "running" });
  }, async options => {
    if (options.world === "ISOLATED") return [{ result: { status: "panel_unavailable", diagnostic: { hosts: 0 } } }];
    if (!options.args[1]?.cacheOnly) {
      native++;
      return [{ result: { status: "transcript_incomplete", diagnostic: "caption_response_empty" } }];
    }
    return [{ result: { status: "ok", video_id: "test123", source: "browser:youtube-player-response",
      entries: [{ start: 0, text: "Opening" }, { start: 95, text: "End" }] } }];
  });
  await worker.send({ type: "start_job" });
  assert.equal(submitted.browser_transcript.source, "browser:youtube-player-response");
  assert.equal(submitted.allow_asr, false);
  assert.equal(native, 1);
});

test("stopping video A does not stop video B or replace its popup state", async () => {
  const tasks = new Map();
  const cancelled = [];
  const worker = createWorker(async (url, options = {}) => {
    const endpoint = new URL(url);
    if (endpoint.pathname === "/health") return jsonResponse({ status: "ok" });
    if (endpoint.pathname === "/active" || endpoint.pathname === "/latest") {
      return jsonResponse([...tasks.values()].find(task => task.video_url === endpoint.searchParams.get("url")) || { status: "idle" });
    }
    if (endpoint.pathname === "/status") return jsonResponse(tasks.get(endpoint.searchParams.get("request_id")));
    const payload = JSON.parse(options.body);
    if (payload.type === "cancel_job") {
      cancelled.push(payload.request_id);
      tasks.set(payload.request_id, { ...tasks.get(payload.request_id), status: "cancelled", type: "cancelled" });
      return jsonResponse(tasks.get(payload.request_id));
    }
    const task = { type: "accepted", status: "running", request_id: payload.request_id, video_url: payload.url, video_title: payload.video_title };
    tasks.set(payload.request_id, task);
    return jsonResponse(task);
  });
  const a = await worker.send({ type: "start_job" });
  worker.selectVideo("second");
  const b = await worker.send({ type: "start_job" });
  worker.selectVideo("test123");
  await worker.send({ type: "cancel_job" });
  worker.selectVideo("second");
  const current = await worker.send({ type: "get_status" });
  assert.deepEqual(cancelled, [a.request_id]);
  assert.equal(current.request_id, b.request_id);
  assert.equal(current.status, "running");
  assert.equal(current.video_url, b.video_url);
});

test("a panel mounted after the initial snapshot is submitted instead of an ASR fallback", async () => {
  let submitted;
  let reads = 0;
  let native = 0;
  const worker = createWorker(async (url, options = {}) => {
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok" });
    submitted = JSON.parse(options.body);
    return jsonResponse({ type: "accepted", status: "running" });
  }, async options => {
    if (options.world === "MAIN") {
      if (options.args[1]?.cacheOnly) return [{ result: { status: "player_cache_unavailable" } }];
      native++;
      return [{ result: { status: "transcript_incomplete", diagnostic: "caption_response_empty" } }];
    }
    return [{ result: ++reads < 3
      ? { status: "panel_unavailable", diagnostic: { hosts: 1, readable_roots: 1, tables: 0 } }
      : { status: "ok", video_id: "test123", source: "browser:transcript-youtube-panel", entries: [{ start: 0, text: "loaded" }] } }];
  });
  await worker.send({ type: "start_job" });
  assert.equal(submitted.browser_transcript.status, "ok");
  assert.equal(reads, 3);
  assert.equal(native, 1);
  assert.equal(submitted.allow_asr, false);
});

test("resume captures the same video's loaded panel even with different URL parameters", async () => {
  let submitted;
  const worker = createWorker(async (url, options = {}) => {
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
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
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
    if (url.endsWith("/health")) { await gate; return jsonResponse({ status: "ok" }); }
    if (new URL(url).pathname === "/latest") throw new Error("Old history must not be fetched during startup");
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
    if (new URL(url).pathname === "/active") return jsonResponse({ type: "status", status: "idle" });
    if (url.endsWith("/health")) return jsonResponse({ status: "ok", version: "4.3.0", current_vault: "C:\\Vault" });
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
      "abcdefghijklmnopabcdefghijklmnop@4.3.0"
    );
  }
});

test("settings never report connected when the authenticated RPC is rejected", async () => {
  const worker = createWorker(async (url) => {
    if (url.endsWith("/health")) return jsonResponse({ status: "ok", version: "4.3.0" });
    return jsonResponse({
      type: "error",
      status: "error",
      code: "EXTENSION_CLIENT_REJECTED",
      message: "Chrome 扩展请求未通过本地连接校验。",
      plugin_version: "4.3.0",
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
    if (new URL(url).pathname === "/active") return jsonResponse({ status: "idle" });
    if (new URL(url).pathname === "/latest") return jsonResponse({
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
