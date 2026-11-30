importScripts("protocol.js");
importScripts("captions.js");
importScripts("caption-capture.js");

const PLUGIN_BASE = "http://127.0.0.1:32191";
const {
  CONNECTION_ERROR_CODE,
  CONNECTION_ERROR_MESSAGE,
  buildClientIdentity,
  buildStartPayload,
  createInitialState,
  isAsrRetryableCode,
  isConnectionError,
  normalizePluginSettings,
  statusPatch
} = YouTubeReaderProtocol;

const EXTENSION_VERSION = chrome.runtime.getManifest().version;
const CLIENT_IDENTITY = buildClientIdentity(chrome.runtime.id, EXTENSION_VERSION);

function sessionKey(raw) {
  try {
    const url = new URL(raw);
    if (!isVideoPage(raw)) return "global";
    return url.hostname === "youtu.be" ? `youtube:${url.pathname.slice(1)}`
      : /bilibili\.com$/.test(url.hostname) ? `bilibili:${url.pathname.replace(/\/$/, "")}:p${url.searchParams.get("p") || "1"}`
      : `youtube:${url.searchParams.get("v") || url.pathname.split("/")[2]}`;
  } catch { return "global"; }
}
function isVideoPage(raw) {
  if (/^(https:\/\/(www\.|m\.)?youtube\.com\/(watch|shorts)\b|https:\/\/youtu\.be\/)/.test(raw || "")) return true;
  try { const url = new URL(raw); return url.protocol === "https:" && ["www.bilibili.com", "bilibili.com"].includes(url.hostname)
    && /^\/video\/(BV[A-Za-z0-9]+|av\d+)\/?$/.test(url.pathname) && /^[1-9]\d{0,4}$/.test(url.searchParams.get("p") || "1"); } catch { return false; }
}
const videoSessions = new Map();
function createVideoSession(key, initialTab) {
let currentTab = initialTab;
let state = createInitialState();
let pollTimer = null;
let activePoll = null;
let startPromise = null;
let revision = 0;
const storageKey = `jobState:${key}`;
const restored = (async () => {
  const saved = await chrome.storage.session.get(storageKey);
  const legacy = saved[storageKey] || (await chrome.storage.session.get("jobState")).jobState;
  if (legacy && revision === 0 && (!legacy.video_url || sessionKey(legacy.video_url) === key)) state = createInitialState(legacy);
})();

function createConnectionError() {
  const error = new Error(CONNECTION_ERROR_MESSAGE);
  error.code = CONNECTION_ERROR_CODE;
  return error;
}

async function updateActionIndicator(jobState) {
  let badge = "";
  let color = "#6b7785";
  if (jobState.status === "queued") {
    badge = "WAIT";
    color = "#a66b00";
  } else if (jobState.status === "running") {
    badge = `${Math.max(0, Math.min(100, Number(jobState.progress_percent) || 0))}%`;
    color = "#1976d2";
  } else if (jobState.status === "ok") {
    badge = "OK";
    color = "#198754";
  } else if (jobState.status === "error") {
    badge = "!";
    color = "#c73535";
  } else if (jobState.status === "cancelled") {
    badge = "STOP";
    color = "#6b7785";
  }
  const title = jobState.note_path
    ? `视学工坊\n文件位置：${jobState.note_path}`
    : `视学工坊：${jobState.message || "准备就绪"}`;
  await Promise.all([
    chrome.action.setBadgeText({ ...(currentTab?.id ? { tabId: currentTab.id } : {}), text: badge }),
    chrome.action.setBadgeBackgroundColor({ ...(currentTab?.id ? { tabId: currentTab.id } : {}), color }),
    chrome.action.setTitle({ ...(currentTab?.id ? { tabId: currentTab.id } : {}), title })
  ]);
}

async function updateState(patch) {
  revision += 1;
  state = { ...state, ...patch };
  await chrome.storage.session.set({ [storageKey]: state });
  await updateActionIndicator(state);
}

async function pluginFetch(path, options = {}) {
  let response;
  const headers = new Headers(options.headers || {});
  headers.set("X-YouTube-Reader-Client", CLIENT_IDENTITY);
  try {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 10000) : null;
    try { response = await fetch(PLUGIN_BASE + path, { ...options, headers, ...(controller ? { signal: controller.signal } : {}) }); }
    finally { if (timeout) clearTimeout(timeout); }
  } catch (_error) {
    throw createConnectionError();
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch (_error) {
    throw new Error("Obsidian 插件返回了无效响应");
  }
  // Job status endpoints legitimately use type=error for a failed task. HTTP
  // status, not the job-state type, determines whether the local RPC failed.
  if (!response.ok) {
    const method = String(options.method || "GET").toUpperCase();
    const endpoint = `${method} ${path.split("?")[0]}`;
    const message = payload?.code === "EXTENSION_CLIENT_REJECTED"
      ? `Chrome 扩展与 Obsidian 插件连接校验失败（${endpoint}；扩展 ${EXTENSION_VERSION}；Obsidian ${payload.plugin_version || "未知"}）。请确认两端版本一致。`
      : payload?.message || `Obsidian 插件请求失败（${response.status}）`;
    const error = new Error(message);
    error.code = payload?.code || "OBSIDIAN_PLUGIN_REQUEST_FAILED";
    error.can_retry_asr = payload?.can_retry_asr === true;
    throw error;
  }
  return payload;
}

function pluginRequest(payload) {
  return pluginFetch("/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
}

function pluginStatus(requestId) {
  return pluginFetch("/status?request_id=" + encodeURIComponent(requestId));
}

function pluginHealth() {
  return pluginFetch("/health");
}

function pluginActive() {
  return pluginFetch("/active" + (key !== "global" ? "?url=" + encodeURIComponent(currentTab.url) : ""));
}

function pluginLatest() {
  return pluginFetch("/latest" + (key !== "global" ? "?url=" + encodeURIComponent(currentTab.url) : ""));
}

function pluginOutputDir(environment) {
  if (environment.output_dir) return environment.output_dir;
  const vault = environment.current_vault || environment.vault || environment.default_vault || "";
  return vault ? vault.replace(/[\\/]+$/, "") + "\\YouTube video" : "由 Obsidian 插件确定";
}

async function getPluginSettings() {
  const health = await pluginHealth();
  const settings = await pluginRequest({ type: "get_settings", request_id: crypto.randomUUID() });
  return normalizePluginSettings(health, settings);
}

function applyStatus(message) {
  return statusPatch(state, message);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

async function pollJob() {
  if (activePoll || !["running", "queued"].includes(state.status) || !state.request_id) return state;
  const expectedRequestId = state.request_id;
  activePoll = (async () => {
    try {
      let message = await pluginStatus(state.request_id);
      if (message.status === "idle") {
        const latest = await pluginLatest();
        message = latest.request_id === state.request_id && ["ok", "error", "cancelled"].includes(latest.status)
          ? latest
          : {
              type: "error",
              request_id: state.request_id,
              status: "error",
              stage: "failed",
              code: "TASK_INTERRUPTED",
              message: "活动任务已经中断。可点击“继续上次任务”，复用已有素材并完成文章。"
            };
      }
      if (state.request_id !== expectedRequestId) return state;
      await updateState(applyStatus(message));
      if (!["running", "queued"].includes(state.status)) stopPolling();
    } catch (error) {
      if (state.request_id !== expectedRequestId) return state;
      stopPolling();
      await updateState({
        status: "error",
        stage: "failed",
        message: error.message,
        code: error.code || "",
        can_retry_asr: error.can_retry_asr === true || isAsrRetryableCode(error.code)
      });
    } finally {
      activePoll = null;
    }
    return state;
  })();
  return activePoll;
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(pollJob, 5000);
}

function cleanVideoTitle(title) {
  return (title || "当前 YouTube 视频")
    .replace(/^\(\d+\)\s*/, "")
    .replace(/\s+-\s+YouTube$/, "")
    .trim();
}

function isYouTubeUrl(url) {
  return /^(https:\/\/(www\.|m\.)?youtube\.com\/(watch|shorts)\b|https:\/\/youtu\.be\/)/.test(url || "");
}

function youtubeVideoId(raw) {
  try {
    const parsed = new URL(raw);
    if (!isYouTubeUrl(raw)) return "";
    return parsed.hostname === "youtu.be"
      ? parsed.pathname.split("/")[1] || ""
      : parsed.searchParams.get("v") || parsed.pathname.split("/")[2] || "";
  } catch { return ""; }
}

async function startJob(options = {}) {
  if (startPromise) return startPromise;
  startPromise = startJobUnlocked(options).catch(async error => {
    await updateState({ status: "error", stage: "failed", message: error.message, code: error.code || "START_FAILED" });
    return state;
  }).finally(() => { startPromise = null; });
  return startPromise;
}

async function startJobUnlocked(options = {}) {
  await restored;
  if (["running", "queued"].includes(state.status)) await pollJob();

  let active;
  try {
    active = await pluginActive();
  } catch (error) {
    await updateState(createInitialState({
      status: "error",
      stage: "failed",
      message: error.message,
      code: error.code || ""
    }));
    return state;
  }
  if (["running", "queued"].includes(active.status) && active.request_id) {
    await updateState(applyStatus(active));
    await updateState({ request_id: active.request_id });
    startPolling();
    return state;
  }

  const tab = currentTab;
  const url = options.url || tab?.url || "";
  if (!isVideoPage(url)) {
    await updateState(createInitialState({
      status: "error",
      stage: "failed",
      message: "请先打开 YouTube 或 Bilibili 普通视频页面"
    }));
    return state;
  }
  const title = cleanVideoTitle(options.title || (url === tab?.url ? tab?.title : state.video_title));
  const resume = Boolean(options.resume);
  const allowAsr = Boolean(options.allow_asr || options.force_asr);
  const forceAsr = Boolean(options.force_asr);
  await updateState(createInitialState({
    status: "running",
    stage: "credentials",
    message: forceAsr ? "正在同步 Cookie，随后直接下载音频并使用 ASR" : allowAsr ? "正在同步 Cookie，随后将使用 ASR" : "正在同步当前视频平台 Cookie",
    progress_percent: 1,
    video_title: title,
    video_url: url,
    output_dir: "由 Obsidian 插件确定",
    allow_asr: allowAsr,
    force_asr: forceAsr
  }));
  const domain = new URL(url).hostname.endsWith("bilibili.com") ? "bilibili.com" : "youtube.com";
  const cookies = await chrome.cookies.getAll({ domain });
  if (!cookies.length) {
    await updateState({ status: "error", stage: "failed", message: `没有读取到 ${domain} Cookie，请先登录对应平台` });
    return state;
  }

  let environment = {};
  try {
    environment = await pluginHealth();
  } catch (error) {
    await updateState({ status: "error", stage: "failed", message: error.message, code: error.code || "" });
    return state;
  }

  const requestId = crypto.randomUUID();
  await updateState({
    ...createInitialState(),
    status: "running",
    stage: "credentials",
    message: forceAsr
      ? "已选择无字幕 ASR，正在准备下载音频并生成字幕"
      : allowAsr
        ? "已允许 ASR，正在准备下载音频并生成字幕"
        : resume
          ? "正在恢复上次任务，并检查可复用的字幕、截图和草稿"
          : "正在把当前视频交给 Obsidian 插件处理",
    progress_percent: resume ? 4 : 1,
    current: 0,
    total: 0,
    video_title: title,
    video_url: url,
    output_dir: pluginOutputDir(environment),
    request_id: requestId,
    allow_asr: allowAsr,
    force_asr: forceAsr,
    can_retry_asr: false
  });

  try {
    let browserTranscript;
    if (!forceAsr && tab?.id && youtubeVideoId(url) && youtubeVideoId(url) === youtubeVideoId(tab.url)) {
      await updateState({ message: "正在读取当前 YouTube 页面的完整字幕（最多 15 秒）。" });
      try {
        const id = new URL(url).searchParams.get("v") || new URL(url).pathname.split("/")[2];
        browserTranscript = await YouTubeReaderCaptionCapture.captureCaptions({
          isCurrent: () => state.request_id === requestId && ["running", "queued"].includes(state.status),
          readRendered: async () => (await chrome.scripting.executeScript({
            target: { tabId: tab.id }, world: "ISOLATED", func: collectRenderedCaptions, args: [id],
          }))[0]?.result,
          readNative: async () => (await chrome.scripting.executeScript({
            target: { tabId: tab.id }, world: "MAIN", func: collectPageCaptions, args: [id],
          }))[0]?.result,
          readPlayer: async () => (await chrome.scripting.executeScript({
            target: { tabId: tab.id }, world: "MAIN", func: collectPageCaptions, args: [id, { cacheOnly: true }],
          }))[0]?.result,
        });
      } catch { browserTranscript = { status: "capture_failed" }; }
    }
    if (state.request_id !== requestId || !["running", "queued"].includes(state.status)) return state;
    const payload = buildStartPayload({
      requestId,
      url,
      title,
      cookies,
      resume,
      allowAsr,
      forceAsr
    });
    if (browserTranscript) {
      payload.browser_transcript = browserTranscript;
      await updateState({ caption_diagnostic: browserTranscript.status === "ok"
        ? `已读取 ${browserTranscript.entries?.length || 0} 段字幕（${browserTranscript.source?.startsWith("browser:transcript-youtube") ? "页面文字稿" : "YouTube 字幕"}）`
        : [browserTranscript.status, typeof browserTranscript.diagnostic === "string" ? browserTranscript.diagnostic : ""].filter(Boolean).join(":") });
    }
    if (state.request_id !== requestId || !["running", "queued"].includes(state.status)) return state;
    const response = await pluginRequest(payload);
    if (state.request_id !== requestId || !["running", "queued"].includes(state.status)) return state;
    await updateState(applyStatus(response));
    if (response.type === "attached" && response.active_request_id) {
      await updateState({ request_id: response.active_request_id });
    }
    startPolling();
  } catch (error) {
    await updateState({
      status: "error",
      stage: "failed",
      message: error.message,
      code: error.code || "",
      can_retry_asr: error.can_retry_asr === true || isAsrRetryableCode(error.code)
    });
  }
  return state;
}

async function resumeJob() {
  if (["running", "queued"].includes(state.status)) return state;
  const tab = currentTab;
  const url = state.video_url || (isVideoPage(tab?.url) ? tab.url : "");
  if (!url) throw new Error("找不到上次任务的视频链接，请重新打开原视频页面");
  return startJob({
    url,
    title: state.video_title || cleanVideoTitle(tab?.title || "上次未完成的视频"),
    resume: true,
    allow_asr: state.allow_asr === true,
    force_asr: state.force_asr === true
  });
}

async function cancelJob() {
  const wasRunning = ["running", "queued"].includes(state.status);
  if (wasRunning && state.request_id) {
    await pluginRequest({ type: "cancel_job", request_id: state.request_id });
  }
  stopPolling();
  if (wasRunning) {
    await updateState({
      status: "cancelled",
      stage: "cancelled",
      message: "任务已强制停止",
      current: 0,
      total: 0,
      can_retry_asr: false
    });
    return;
  }
  try {
    await pluginRequest({ type: "clear_job", request_id: state.request_id || crypto.randomUUID() });
  } catch (_error) {
    // Local state can still be cleared while Obsidian is temporarily offline.
  }
  await updateState(createInitialState({
    message: "准备就绪，可以开始新任务",
    dismissed_request_id: state.request_id || state.dismissed_request_id || ""
  }));
}

return { async handle(message, tab) {
  currentTab = tab;
  return (async () => {
    if (message.type === "get_status") {
      await restored;
      if (startPromise) return state;
      const observedRevision = revision;
      if (["running", "queued"].includes(state.status)) await pollJob();
      if (!["running", "queued"].includes(state.status)) {
        try {
          const active = await pluginActive();
          if (startPromise || revision !== observedRevision) return state;
          if (["running", "queued"].includes(active.status) && active.request_id) {
            await updateState(applyStatus(active));
            await updateState({ request_id: active.request_id });
            startPolling();
          } else {
            const latest = await pluginLatest();
            if (startPromise || revision !== observedRevision) return state;
            if (
              ["ok", "error", "cancelled"].includes(latest.status)
              && latest.request_id !== state.dismissed_request_id
            ) {
              await updateState(applyStatus(latest));
              await updateState({ request_id: latest.request_id });
            } else if (isConnectionError(state)) {
              await updateState(createInitialState({ message: "连接已恢复，可以开始新任务" }));
            }
          }
        } catch (_error) {
          // Keep the persisted job visible while Obsidian is closed or reconnecting.
        }
      }
      return state;
    }
    if (message.type === "start_job") return startJob(message);
    if (message.type === "approve_draft") {
      const url = state.video_url;
      if (!url) throw new Error("找不到上次任务的视频链接，请重新打开原视频页面");
      const requestId = crypto.randomUUID();
      await updateState({
        ...state,
        status: "running",
        stage: "validation",
        message: "已按你的确认通过，正在复用素材并发布草稿…",
        progress_percent: 95,
        request_id: requestId,
        can_retry_asr: false,
        can_approve: false
      });
      const domain = new URL(url).hostname.endsWith("bilibili.com") ? "bilibili.com" : "youtube.com";
      const cookies = await chrome.cookies.getAll({ domain });
      if (!cookies.length) {
        await updateState({ status: "error", stage: "failed", message: `没有读取到 ${domain} Cookie，请先登录对应平台` });
        return state;
      }
      const payload = buildStartPayload({
        requestId,
        url,
        title: state.video_title || cleanVideoTitle(currentTab?.title || "视频学习笔记"),
        cookies,
        resume: true,
        approveDraft: true
      });
      try {
        const response = await pluginRequest(payload);
        if (state.request_id !== requestId) return state;
        await updateState(applyStatus(response));
        startPolling();
      } catch (error) {
        await updateState({ status: "error", stage: "failed", message: error.message, code: error.code || "" });
      }
      return state;
    }
    if (message.type === "resume_job") return resumeJob();
    if (message.type === "cancel_job") {
      await cancelJob();
      return state;
    }
    if (message.type === "retry_connection") {
      try {
        const connection = await getPluginSettings();
        if (!connection.connected) throw new Error("Obsidian 真实任务接口尚未就绪。");
        await updateState(createInitialState({ message: "已连接 Obsidian 插件，可以开始新任务" }));
      } catch (error) {
        await updateState({ status: "error", stage: "failed", message: error.message, code: error.code || "" });
      }
      return state;
    }
    if (message.type === "get_settings") return getPluginSettings();
    if (message.type === "validate_api_key") {
      return pluginRequest({ type: "validate_api_key", request_id: crypto.randomUUID() });
    }
    if (message.type === "open_obsidian_settings") {
      return pluginRequest({ type: "open_settings", request_id: crypto.randomUUID() });
    }
    if (message.type === "open_draft") {
      const draftPath = message.draft_path || state.draft_path;
      if (!draftPath) throw new Error("DRAFT_MISSING: 当前没有可打开的草稿。");
      const response = await pluginRequest({ type: "open_draft", request_id: crypto.randomUUID(), draft_path: draftPath });
      await updateState({ review_path: response.note_path || "" });
      return state;
    }
    if (message.type === "open_note") {
      return pluginRequest({
        type: "open_note",
        request_id: crypto.randomUUID(),
        note_path: message.note_path
      });
    }
    throw new Error("未知插件消息");
  })();
}};
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const key = sessionKey(tab?.url);
    if (!videoSessions.has(key)) videoSessions.set(key, createVideoSession(key, tab));
    return videoSessions.get(key).handle(message, tab);
  })().then(sendResponse).catch(error => sendResponse({
    type: "error",
    message: error.message,
    code: error.code || "",
    can_retry_asr: error.can_retry_asr === true || isAsrRetryableCode(error.code)
  }));
  return true;
});
