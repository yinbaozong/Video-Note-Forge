const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const payload = JSON.stringify({ events: [
  { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: "Opening" }] },
  { tStartMs: 95000, dDurationMs: 5000, segs: [{ utf8: "End" }] },
] });
const url = "https://www.youtube.com/api/timedtext?v=current&lang=en&pot=PRIVATE&signature=PRIVATE";
const flush = () => new Promise(resolve => setImmediate(resolve));
function page() {
  class XHR {
    open() {}
    send() {}
    addEventListener(name, fn) { this[name] = fn; }
  }
  let body = payload;
  const response = { ok: true, clone: () => ({ text: async () => body }) };
  const context = vm.createContext({ URL, XMLHttpRequest: XHR,
    location: { href: "https://www.youtube.com/watch?v=current" },
    document: { querySelector: () => null },
    fetch: async () => response,
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../player-captions.js"), "utf8"), context);
  return { context, setBody: value => { body = value; }, response };
}

test("observes the actual fetch response without changing it or retaining signed URLs", async () => {
  const { context, response } = page();
  assert.equal(await context.fetch(url), response);
  await flush();
  const cache = context.__videoNoteForgeCaptionsV1;
  assert.equal(cache.tracks[0].entries.length, 2);
  assert.equal(cache.tracks[0].language, "en");
  assert.doesNotMatch(JSON.stringify(cache), /PRIVATE|timedtext|signature|pot/);
});

test("observes XHR too and keeps language tracks separate", async () => {
  const { context } = page();
  await context.fetch(url);
  const xhr = new context.XMLHttpRequest();
  xhr.open("GET", url + "&tlang=zh-Hans");
  xhr.send();
  xhr.status = 200;
  xhr.responseType = "json";
  xhr.response = JSON.parse(payload);
  xhr.load();
  await flush();
  assert.equal(context.__videoNoteForgeCaptionsV1.tracks.length, 2);
  assert.ok(context.__videoNoteForgeCaptionsV1.tracks.some(track => track.language === "zh-Hans"));
});

test("ignores unrelated hosts, other videos, advertisements and late responses after navigation", async () => {
  const { context } = page();
  await context.fetch(url.replace("www.youtube.com", "youtube.com.evil.test"));
  await context.fetch(url.replace("v=current", "v=previous"));
  context.document.querySelector = () => ({});
  await context.fetch(url);
  await flush();
  assert.equal(context.__videoNoteForgeCaptionsV1.tracks.length, 0);
  context.document.querySelector = () => null;
  const pending = context.fetch(url);
  context.location.href = "https://www.youtube.com/watch?v=next";
  await pending;
  await flush();
  assert.equal(context.__videoNoteForgeCaptionsV1.tracks.length, 0);
});

test("empty, malformed and oversized responses never break playback or overwrite good captions", async () => {
  const { context, setBody, response } = page();
  await context.fetch(url);
  await flush();
  for (const body of ["", "not JSON", "x".repeat(2_000_001)]) {
    setBody(body);
    assert.equal(await context.fetch(url), response);
    await flush();
  }
  assert.equal(context.__videoNoteForgeCaptionsV1.tracks.length, 1);
  assert.equal(context.__videoNoteForgeCaptionsV1.tracks[0].entries.length, 2);
});

test("manifest installs the observer before player requests, including SPA navigation from home", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../manifest.json"), "utf8"));
  const script = manifest.content_scripts.find(item => item.js.includes("player-captions.js"));
  assert.equal(script.run_at, "document_start");
  assert.equal(script.world, "MAIN");
  assert.ok(script.matches.includes("https://*.youtube.com/*"));
});
