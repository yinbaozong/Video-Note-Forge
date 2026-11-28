const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const extensionRoot = path.resolve(__dirname, "..");
const html = fs.readFileSync(path.join(extensionRoot, "popup.html"), "utf8");
const script = fs.readFileSync(path.join(extensionRoot, "popup.js"), "utf8");

test("popup exposes a direct ASR action for videos without subtitles", () => {
  assert.match(html, /id="startAsr"[^>]*>无字幕启用 ASR<\/button>/);
  assert.match(script, /startAsr\.addEventListener\("click"/);
  assert.match(
    script,
    /send\(\{ type: "start_job", resume: false, allow_asr: true, force_asr: true \}\)/,
  );
});

test("direct ASR action stays hidden while running or when an ASR retry is already offered", () => {
  assert.match(script, /startAsr\.hidden = running \|\| canRetryAsr;/);
});
