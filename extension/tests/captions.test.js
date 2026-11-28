const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

function page({ id = "P2zRQ3BUu30", events } = {}) {
  const response = { videoDetails: { videoId: id, lengthSeconds: "100", title: "Video" },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [
      { languageCode: "en", baseUrl: "https://www.youtube.com/api/timedtext?v=" + id },
    ] } } };
  const context = vm.createContext({ URL, AbortSignal, setTimeout, Date, location: { href: "https://www.youtube.com/watch?v=P2zRQ3BUu30" },
    window: {}, document: { querySelector: selector => selector === "#movie_player" ? { getPlayerResponse: () => response } : null,
      querySelectorAll: () => [] },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ events }) }),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../captions.js"), "utf8"), context);
  return context;
}

test("captures complete current-video captions without exporting signed URLs", async () => {
  const context = page({ events: [
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "Opening" }] },
    { tStartMs: 95000, dDurationMs: 5000, segs: [{ utf8: "End" }] },
  ] });
  const result = await vm.runInContext('collectPageCaptions("P2zRQ3BUu30")', context);
  assert.equal(result.status, "ok");
  assert.equal(result.entries.length, 2);
  assert.ok(!JSON.stringify(result).includes("timedtext"));
});

test("rejects a stale player response from another video", async () => {
  const result = await vm.runInContext('collectPageCaptions("P2zRQ3BUu30")', page({ id: "previousVideo" }));
  assert.equal(result.status, "player_not_ready");
});

test("empty HTTP 200 is diagnosed without expanding description or transcript", async () => {
  const context = page();
  let clicks = 0;
  let timers = 0;
  const player = context.document.querySelector("#movie_player");
  context.document.querySelector = selector => selector === "#movie_player" ? player
    : selector === "#movie_player.ad-showing" ? null : { click: () => { clicks++; } };
  context.fetch = async () => ({ ok: true, status: 200, text: async () => "" });
  context.setTimeout = callback => { timers++; callback(); };
  const result = await vm.runInContext('collectPageCaptions("P2zRQ3BUu30")', context);
  assert.equal(result.diagnostic, "caption_response_empty");
  assert.equal(clicks, 0);
  assert.equal(timers, 0);
});

test("reads complete native model even when only visible rows are mounted", async () => {
  const context = page();
  context.document.querySelectorAll = selector => selector === "ytd-transcript-renderer" ? [{ data: { body: { segments: [
    { transcriptSegmentRenderer: { startMs: "0", endMs: "1000", snippet: { runs: [{ text: "Opening" }] } } },
    { transcriptSegmentRenderer: { startMs: "95000", endMs: "100000", snippet: { runs: [{ text: "End" }] } } },
  ] } } }] : [];
  const result = await vm.runInContext('collectPageCaptions("P2zRQ3BUu30")', context);
  assert.equal(result.status, "ok");
  assert.equal(result.entries.length, 2);
});

test("separates malformed payloads, empty event lists, and rejected requests", async () => {
  for (const [response, diagnostic] of [
    [{ ok: true, status: 200, text: async () => "not JSON" }, "caption_json_invalid"],
    [{ ok: true, status: 200, text: async () => '{"events":[]}' }, "caption_events_empty"],
    [{ ok: false, status: 429 }, "caption_http_429"],
  ]) {
    const context = page();
    context.fetch = async () => response;
    const result = await vm.runInContext('collectPageCaptions("P2zRQ3BUu30")', context);
    assert.equal(result.diagnostic, diagnostic);
  }
});

test("duplicate transcript panels produce one ordered transcript", async () => {
  const context = page();
  const row = (stamp, text) => ({ querySelector: selector => ({ textContent: selector === ".segment-timestamp" ? stamp : text }) });
  context.document.querySelectorAll = () => [row("0:00", "Opening"), row("1:35", "End"), row("0:00", "Opening"), row("1:35", "End")];
  const result = await vm.runInContext('collectPageCaptions("P2zRQ3BUu30")', context);
  assert.equal(result.status, "ok");
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[1].start, 95);
});

test("reuses a complete player response when independent timedtext requests are empty", async () => {
  const context = page();
  let requests = 0;
  context.fetch = async () => { requests++; return { ok: true, status: 200, text: async () => "" }; };
  context.window.__videoNoteForgeCaptionsV1 = { tracks: [{ video_id: "P2zRQ3BUu30", language: "en",
    entries: [{ start: 0, end: 2, text: "Opening" }, { start: 95, end: 100, text: "End" }] }] };
  const result = await vm.runInContext('collectPageCaptions("P2zRQ3BUu30")', context);
  assert.equal(result.status, "ok");
  assert.equal(result.source, "browser:youtube-player-response");
  assert.equal(requests, 0);
});

test("cache-only observation never downloads and rejects partial or previous-video tracks", async () => {
  for (const track of [
    { video_id: "previous", entries: [{ start: 0, text: "Wrong" }, { start: 95, text: "Wrong end" }] },
    { video_id: "P2zRQ3BUu30", entries: [{ start: 0, text: "Only current line" }] },
  ]) {
    const context = page();
    context.window.__videoNoteForgeCaptionsV1 = { tracks: [track] };
    context.fetch = async () => { throw Error("cache-only must not download"); };
    const result = await vm.runInContext('collectPageCaptions("P2zRQ3BUu30", { cacheOnly: true })', context);
    assert.equal(result.status, "player_cache_unavailable");
  }
});

test("ad state cannot supply captions or the advertisement duration", async () => {
  const context = page();
  const player = context.document.querySelector("#movie_player");
  context.document.querySelector = selector => selector === "#movie_player.ad-showing" ? {} : player;
  assert.equal((await vm.runInContext('collectPageCaptions("P2zRQ3BUu30")', context)).status, "ad_playing");
});
