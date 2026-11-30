const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CONNECTION_ERROR_MESSAGE,
  buildClientIdentity,
  buildStartPayload,
  createInitialState,
  isConnectionError,
  normalizePluginSettings,
  shouldOfferAsr,
  shouldOfferResume,
  shouldOfferApproval,
  statusPatch
} = require("../protocol.js");

test("new task state clears ASR and previous output fields", () => {
  const state = createInitialState();
  assert.equal(state.can_retry_asr, false);
  assert.equal(state.allow_asr, false);
  assert.equal(state.note_path, "");
  assert.equal(state.screenshot_dir, "");
});

test("client identity binds every local request to the running extension version", () => {
  assert.equal(
    buildClientIdentity("abcdefghijklmnopabcdefghijklmnop", "4.3.1"),
    "abcdefghijklmnopabcdefghijklmnop@4.3.1"
  );
  assert.throws(() => buildClientIdentity("", "4.3.1"), /扩展 ID/);
});

test("start payload excludes Chrome-side model and vault configuration", () => {
  const payload = buildStartPayload({
    requestId: "request-1",
    url: "https://www.youtube.com/watch?v=abc",
    title: "视频标题",
    cookies: [{ name: "SID", value: "secret" }],
    resume: true,
    allowAsr: true,
    forceAsr: true
  });
  assert.deepEqual(payload, {
    type: "start_job",
    request_id: "request-1",
    url: "https://www.youtube.com/watch?v=abc",
    video_title: "视频标题",
    cookies: [{ name: "SID", value: "secret" }],
    resume: true,
    allow_asr: true,
    force_asr: true,
    approve_draft: false
  });
  assert.equal("model" in payload, false);
  assert.equal("vault" in payload, false);
  assert.equal("api_key" in payload, false);
});

test("manual approval is a lightweight resume that reuses saved materials", () => {
  const payload = buildStartPayload({
    requestId: "request-2",
    url: "https://www.youtube.com/watch?v=abc",
    title: "视频标题",
    resume: true,
    approveDraft: true
  });
  assert.equal(payload.approve_draft, true);
  assert.equal(payload.resume, true);
  assert.equal(payload.allow_asr, false);

  const failed = createInitialState({ status: "error", draft_path: "E:/vault/.reader-drafts/abc/a.md", can_approve: true });
  assert.equal(shouldOfferApproval(failed), true);
  assert.equal(shouldOfferApproval({ ...failed, can_approve: false }), true);
  assert.equal(shouldOfferApproval({ ...failed, draft_path: "" }), false);
  assert.equal(shouldOfferApproval({ ...failed, status: "ok" }), false);
  assert.equal(statusPatch(failed, { type: "error", can_approve: true }).can_approve, true);
  const approved = statusPatch(failed, { type: "complete", approved_by_user: true, note_path: "E:/vault/a.md" });
  assert.equal(approved.status, "ok");
  assert.equal(approved.can_approve, false);
  assert.match(approved.message, /按你的确认发布/);
});

for (const code of ["SUBTITLE_UNAVAILABLE", "SUBTITLE_DOWNLOAD_FAILED", "SUBTITLE_PARSE_FAILED"]) {
  test(`${code} exposes ASR retry action`, () => {
    const current = createInitialState({ status: "running" });
    const next = { ...current, ...statusPatch(current, { type: "error", status: "error", code }) };
    assert.equal(next.can_retry_asr, true);
    assert.equal(shouldOfferAsr(next), true);
  });
}

test("backend retry flag exposes ASR action for another error code", () => {
  const current = createInitialState({ status: "running" });
  const next = {
    ...current,
    ...statusPatch(current, { type: "error", status: "error", code: "TRANSCRIPT_FAILED", can_retry_asr: true })
  };
  assert.equal(shouldOfferAsr(next), true);
});

test("backend resume flag survives status updates", () => {
  const current = createInitialState({ status: "running" });
  const next = { ...current, ...statusPatch(current, {
    type: "error",
    status: "error",
    code: "TASK_INTERRUPTED",
    can_resume: true
  }) };
  assert.equal(next.can_resume, true);
});

test("writing timeout offers resume even when an older extension state lost the backend flag", () => {
  assert.equal(shouldOfferResume({
    status: "error",
    stage: "writing",
    code: "MODEL_TIMEOUT",
    video_url: "https://www.youtube.com/watch?v=test123",
    can_resume: false
  }), true);
  assert.equal(shouldOfferResume({ status: "error", stage: "writing", code: "MODEL_TIMEOUT" }), false);
});

test("plugin settings prefer RPC values and fall back to health", () => {
  assert.deepEqual(
    normalizePluginSettings(
      { status: "ok", model: "health/model", default_vault: "C:\\Vault", version: "4.3.1" },
      { type: "settings", current_model: "rpc/model", api_key_configured: true }
    ),
    {
      connected: true,
      model: "rpc/model",
      vault: "C:\\Vault",
      plugin_version: "4.3.1",
      api_key_configured: true
    }
  );
  assert.deepEqual(
    normalizePluginSettings(
      { status: "ok", version: "4.3.1" },
      { type: "settings", settings: { model: "nested/model", vault: "D:\\Notes" } }
    ),
    {
      connected: true,
      model: "nested/model",
      vault: "D:\\Notes",
      plugin_version: "4.3.1",
      api_key_configured: false
    }
  );
});

test("health alone never reports a green connection without a successful settings RPC", () => {
  assert.deepEqual(
    normalizePluginSettings({ status: "ok", version: "4.3.1" }, {}),
    {
      connected: false,
      model: "未配置",
      vault: "未配置",
      plugin_version: "4.3.1",
      api_key_configured: false
    }
  );
});

test("connection failure copy is stable and actionable", () => {
  assert.equal(CONNECTION_ERROR_MESSAGE, "请先打开 Obsidian，并启用视学工坊插件。");
});

test("recognizes stale origin failures without hiding pipeline errors", () => {
  assert.equal(isConnectionError({ status: "error", code: "OBSIDIAN_PLUGIN_UNAVAILABLE" }), true);
  assert.equal(isConnectionError({ status: "error", code: "EXTENSION_CLIENT_REJECTED" }), true);
  assert.equal(isConnectionError({ status: "error", message: "Extension origin is not allowed." }), true);
  assert.equal(isConnectionError({ status: "error", code: "API_KEY_REJECTED" }), false);
  assert.equal(isConnectionError({ status: "ok", message: "Extension origin is not allowed." }), false);
});
