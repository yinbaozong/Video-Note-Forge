const assert = require("node:assert/strict");
const test = require("node:test");
const { captureCaptions } = require("../caption-capture.js");

function clock() {
  let elapsed = 0;
  return { now: () => elapsed, sleep: async ms => { elapsed += ms; } };
}

test("rechecks the same modern panel after native capture fails, without increasing the budget", async () => {
  let rendered = 0;
  let native = 0;
  const result = await captureCaptions({
    ...clock(),
    readRendered: async () => ++rendered < 3
      ? { status: "panel_unavailable", diagnostic: { hosts: 1, readable_roots: 1, tables: 0 } }
      : { status: "ok", video_id: "video", entries: [{ start: 0, text: "loaded" }] },
    readNative: async () => { native++; return { status: "transcript_incomplete", diagnostic: "caption_response_empty" }; },
  });
  assert.equal(result.status, "ok");
  assert.equal(rendered, 3);
  assert.equal(native, 1);
});

test("keeps final panel and native diagnostics and stops at the original deadline", async () => {
  const time = clock();
  const result = await captureCaptions({
    ...time, budgetMs: 1000,
    readRendered: async () => ({ status: "panel_unavailable", diagnostic: { hosts: 1, tables: 0 } }),
    readNative: async () => ({ status: "transcript_incomplete", diagnostic: "caption_response_empty" }),
  });
  assert.equal(time.now(), 1000);
  assert.equal(result.diagnostics.native.diagnostic, "caption_response_empty");
  assert.equal(result.diagnostics.rendered.diagnostic.tables, 0);
});

test("loaded panels avoid native requests and cancellation stops polling", async () => {
  const options = { ...clock(), readRendered: async () => ({ status: "ok" }), readNative: async () => { throw Error("not needed"); } };
  assert.equal((await captureCaptions(options)).status, "ok");
  assert.equal((await captureCaptions({ ...options, isCurrent: () => false })).status, "capture_cancelled");
});

test("player response arriving during capture is used without redownloading captions", async () => {
  let native = 0;
  let player = 0;
  const result = await captureCaptions({ ...clock(),
    readRendered: async () => ({ status: "panel_unavailable", diagnostic: { hosts: 0 } }),
    readNative: async () => { native++; return { status: "transcript_incomplete", diagnostic: "caption_response_empty" }; },
    readPlayer: async () => ++player < 2 ? { status: "player_cache_unavailable" }
      : { status: "ok", source: "browser:youtube-player-response" },
  });
  assert.equal(result.status, "ok");
  assert.equal(native, 1);
  assert.equal(player, 2);
});

test("failed capture reports whether the player observer was actually installed", async () => {
  const result = await captureCaptions({ ...clock(), budgetMs: 500,
    readRendered: async () => ({ status: "panel_unavailable" }),
    readNative: async () => ({ status: "transcript_incomplete", diagnostic: "caption_response_empty" }),
    readPlayer: async () => ({ status: "player_observer_missing" }),
  });
  assert.equal(result.diagnostics.player.status, "player_observer_missing");
});
