const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

// Fixture follows Transcript YouTube 1.0.8's renderTranslation DOM:
// youtube-translator (closed root) > .Translation .Table > .Start + .RowText.
function capture({ rowId = "mD2Kl9kslBs", times = [0, 9, 95], loading = false, support = true, modern = false } = {}) {
  const host = { shadowRoot: null };
  const rows = times.map((time) => ({
    querySelector: () => ({ href: `https://www.youtube.com/watch?v=${rowId}&t=${time}s` }),
    nextElementSibling: { classList: { contains: name => name === "RowText" }, textContent: `Sentence at ${time}` },
  }));
  const root = { querySelector: () => loading ? {} : null, querySelectorAll: () => [{ querySelectorAll: () => rows }] };
  if (modern) host.shadowRoot = root;
  const context = vm.createContext({ URL, location: { href: "https://www.youtube.com/watch?v=mD2Kl9kslBs" },
    chrome: support ? { dom: { openOrClosedShadowRoot: node => node === host ? root : null } } : {},
    document: { title: "How we actually test a robot hand | RLWRLD - YouTube",
      querySelector: selector => selector === "video" ? { duration: 100 } : null,
      querySelectorAll: selector => (modern
        ? selector.includes("#transcript-youtube-root")
        : selector.includes("youtube-translator")) ? [host] : [] },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../captions.js"), "utf8"), context);
  return vm.runInContext('collectRenderedCaptions("mD2Kl9kslBs")', context);
}

test("reads closed panel without downloading or ASR", () => {
  const result = capture();
  assert.equal(result.status, "ok");
  assert.equal(result.entries.length, 3);
  assert.equal(result.metadata.id, "mD2Kl9kslBs");
  assert.equal(result.diagnostic.last, 95);
});
test("rejects stale video links after YouTube navigation", () => {
  assert.notEqual(capture({ rowId: "previousVideo" }).status, "ok");
});
test("rejects partial or loading panels", () => {
  assert.notEqual(capture({ times: [0, 9, 17] }).status, "ok");
  assert.notEqual(capture({ loading: true }).status, "ok");
});
test("missing closed root API leaves native fallback available", () => {
  assert.equal(capture({ support: false }).status, "panel_unavailable");
});

test("reads Transcript YouTube 1.0.10 open shadow host without the Chrome closed-root API", () => {
  const result = capture({ modern: true, support: false });
  assert.equal(result.status, "ok");
  assert.equal(result.entries.length, 3);
  assert.equal(result.entries.at(-1).start, 95);
});

test("modern panel still rejects another video or an incomplete transcript", () => {
  assert.notEqual(capture({ modern: true, rowId: "previousVideo" }).status, "ok");
  assert.notEqual(capture({ modern: true, times: [0, 9, 17] }).status, "ok");
});

test("reads the loaded Transcript YouTube model in the main world", async () => {
  let nowCalls = 0;
  class TestDate extends Date {
    static now() { return nowCalls++ === 0 ? 0 : 20000; }
  }
  const response = {
    videoDetails: { videoId: "mD2Kl9kslBs", title: "Robot hand", lengthSeconds: "100", author: "RLWRLD" },
  };
  const translator = {
    videoId: "mD2Kl9kslBs",
    currentLanguage: "en",
    translationText: [
      { start: 0, text: "First sentence" },
      { start: 45, text: "Middle sentence" },
      { start: 95, text: "Last sentence" },
    ],
  };
  const player = { getPlayerResponse: () => response };
  const context = vm.createContext({
    AbortSignal, Date: TestDate, URL, fetch, location: { href: "https://www.youtube.com/watch?v=mD2Kl9kslBs", pathname: "/watch" },
    window: { ytInitialPlayerResponse: response },
    document: {
      querySelector: selector => selector === "#movie_player" ? player : null,
      querySelectorAll: selector => selector === "youtube-translator" ? [translator] : [],
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../captions.js"), "utf8"), context);
  const result = await vm.runInContext('collectPageCaptions("mD2Kl9kslBs")', context);
  assert.equal(result.status, "ok");
  assert.equal(result.source, "browser:transcript-youtube-model");
  assert.equal(result.entries.length, 3);
});
