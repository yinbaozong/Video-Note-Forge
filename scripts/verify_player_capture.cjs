// Optional isolated-browser check: NODE_PATH may point to a bundled Playwright.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");
const { collectPageCaptions } = require("../extension/captions.js");

async function main() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "reader-capture-browser-"));
  let context;
  try {
    const extension = path.resolve(__dirname, "../extension");
    context = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
    let captionRequests = 0;
    const errors = [];
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.hostname === "www.youtube.com" && url.pathname === "/watch") {
        await route.fulfill({ contentType: "text/html", body: `<!doctype html><html><body>
          <div id="movie_player"></div><script>
          document.querySelector('#movie_player').getPlayerResponse = () => ({
            videoDetails: {videoId:'fixture',lengthSeconds:'100',title:'Fixture'},
            captions:{playerCaptionsTracklistRenderer:{captionTracks:[{languageCode:'en',baseUrl:'https://www.youtube.com/api/timedtext?v=fixture&lang=en'}]}}
          });
          window.clicks=0; document.addEventListener('click',()=>window.clicks++);
          window.loaded = Promise.all([
            fetch('/api/timedtext?v=fixture&lang=en&pot=fixture-proof').then(r=>r.text()),
            new Promise(resolve=>{const x=new XMLHttpRequest();x.open('GET','/api/timedtext?v=fixture&lang=fr&pot=fixture-proof');x.onload=resolve;x.send();})
          ]);
          </script></body></html>` });
      } else if (url.hostname === "www.youtube.com" && url.pathname === "/api/timedtext") {
        captionRequests++;
        if (!url.searchParams.has("pot")) return route.fulfill({ body: "" });
        await route.fulfill({ contentType: url.searchParams.get("lang") === "fr" ? "text/xml" : "application/json",
          body: url.searchParams.get("lang") === "fr"
            ? '<timedtext><body><p t="0" d="2000"><s>Bonjour &amp; </s><s>monde</s></p><p t="95000" d="5000">Fin</p></body></timedtext>'
            : JSON.stringify({ events: [
              { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: "Opening" }] },
              { tStartMs: 95000, dDurationMs: 5000, segs: [{ utf8: "End" }] },
            ] }) });
      } else await route.abort();
    });
    await page.goto("https://www.youtube.com/watch?v=fixture");
    await page.evaluate(() => window.loaded);
    await page.waitForFunction(() => window.__videoNoteForgeCaptionsV1?.tracks.length === 2);
    const result = await page.evaluate(collectPageCaptions, "fixture");
    assert.equal(result.status, "ok");
    assert.equal(result.source, "browser:youtube-player-response");
    assert.equal(result.entries.length, 2);
    assert.equal(captionRequests, 2, "capture must not redownload player subtitles");
    const evidence = await page.evaluate(() => ({ cache: window.__videoNoteForgeCaptionsV1,
      clicks: window.clicks, scroll: window.scrollY }));
    assert.equal(evidence.cache.tracks.find(track => track.language === "fr").entries[0].text, "Bonjour & monde");
    assert.equal(evidence.clicks, 0);
    assert.equal(evidence.scroll, 0);
    assert.doesNotMatch(JSON.stringify(evidence.cache), /fixture-proof|timedtext/);
    assert.deepEqual(errors, []);
    console.log("PASS: real Chromium extension document_start; fetch + XML XHR; complete captions; no extra requests, UI actions, signed URLs or page errors.");
  } finally {
    await context?.close();
    if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith("reader-capture-browser-")) {
      await fs.rm(profile, { recursive: true, force: true });
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
