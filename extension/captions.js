// Runs in the current YouTube page; no cookies or signed caption URLs leave it.
async function collectPageCaptions(expectedId, { cacheOnly = false } = {}) {
  const currentId = () => new URL(location.href).searchParams.get("v") || location.pathname.split("/")[2];
  if (currentId() !== expectedId) return { status: "video_mismatch" };
  if (document.querySelector("#movie_player.ad-showing")) return { status: "ad_playing" };
  const player = document.querySelector("#movie_player");
  const liveResponse = player?.getPlayerResponse?.();
  const response = liveResponse?.videoDetails?.videoId === expectedId ? liveResponse : window.ytInitialPlayerResponse || {};
  if (response.videoDetails?.videoId !== expectedId) return { status: "player_not_ready" };
  const duration = Number(response.videoDetails.lengthSeconds);
  const metadata = {
    id: expectedId, title: response.videoDetails.title, duration,
    channel: response.videoDetails.author,
    thumbnail: `https://i.ytimg.com/vi/${expectedId}/hqdefault.jpg`,
    webpage_url: `https://www.youtube.com/watch?v=${expectedId}`,
  };
  function finish(entries, language, source) {
    entries = entries.filter(e => Number.isFinite(e.start) && e.start >= 0 && e.text?.trim());
    // YouTube may mount the same transcript in multiple panels, including hidden ones.
    const seen = new Set();
    entries = entries.sort((a, b) => a.start - b.start).filter(e => {
      const key = JSON.stringify([e.start, e.end ?? null, e.text.trim()]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (currentId() !== expectedId || !entries.length) return null;
    const last = entries[entries.length - 1];
    // Never treat the currently visible player caption or a truncated panel as a transcript.
    if (!Number.isFinite(duration) || duration <= 0 || entries[0].start > 90 ||
        (last.end || last.start) < duration * 0.7) return null;
    return { status: "ok", video_id: expectedId, metadata, language, source, entries };
  }
  function panelTranscript() {
    // Read the complete native panel model when only a viewport of rows is mounted.
    for (const panel of document.querySelectorAll("ytd-transcript-renderer")) {
      const entries = [];
      const visit = (node, depth = 0) => {
        if (!node || typeof node !== "object" || depth > 18) return;
        const segment = node.transcriptSegmentRenderer;
        if (segment) entries.push({ start: Number(segment.startMs) / 1000,
          end: Number(segment.endMs) / 1000,
          text: (segment.snippet?.runs || []).map(run => run.text || "").join("") || segment.snippet?.simpleText || "" });
        for (const value of Object.values(node)) visit(value, depth + 1);
      };
      visit(panel.data);
      const ready = finish(entries, "und", "browser:youtube-transcript");
      if (ready) return ready;
    }
    const rows = [...document.querySelectorAll("ytd-transcript-segment-renderer, ytd-transcript-segment-list-renderer [role=listitem]")];
    const entries = rows.map(row => {
      const stamp = (row.querySelector(".segment-timestamp") || row.querySelector("[class*=timestamp]"))?.textContent?.trim() || "";
      const start = stamp.split(":").reduce((n, s) => n * 60 + Number(s), 0);
      return { start, text: (row.querySelector(".segment-text") || row.querySelector("yt-formatted-string[class*=segment]"))?.textContent?.trim() || "" };
    });
    return finish(entries, "und", "browser:youtube-transcript");
  }
  function translatorModelTranscript() {
    for (const translator of document.querySelectorAll("youtube-translator")) {
      if (translator.videoId !== expectedId || !Array.isArray(translator.translationText)) continue;
      const entries = translator.translationText.map(item => ({
        start: Number(item?.start),
        end: Number.isFinite(Number(item?.end)) ? Number(item.end) : undefined,
        text: String(item?.text || "").trim(),
      }));
      const ready = finish(entries, String(translator.currentLanguage || "und"), "browser:transcript-youtube-model");
      if (ready) return ready;
    }
    return null;
  }
  const cachedTracks = window.__videoNoteForgeCaptionsV1?.tracks;
  if (Array.isArray(cachedTracks)) {
    const selectedLanguage = player?.getOption?.("captions", "track")?.languageCode;
    const tracks = cachedTracks.filter(track => track.video_id === expectedId && Array.isArray(track.entries));
    tracks.sort((a, b) => Number(b.language === selectedLanguage) - Number(a.language === selectedLanguage)
      || Number(a.translated) - Number(b.translated));
    for (const track of tracks) {
      const ready = finish(track.entries, track.language, "browser:youtube-player-response");
      if (ready) return ready;
    }
  }
  const translatorModel = translatorModelTranscript();
  if (translatorModel) return translatorModel;
  const existing = panelTranscript();
  if (existing) return existing;
  if (cacheOnly) return { status: cachedTracks ? "player_cache_unavailable" : "player_observer_missing" };
  let tracks = response.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  if (!tracks.length) {
    const refreshed = player?.getPlayerResponse?.() || {};
    tracks = refreshed.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  }
  const original = tracks.find(t => t.languageCode === response.microformat?.playerMicroformatRenderer?.defaultAudioLanguage)
    || tracks.find(t => t.kind === "asr") || tracks[0];
  let diagnostic = tracks.length ? "caption_download_failed" : "tracks_not_exposed";
  let entryCount = 0;
  if (original?.baseUrl) {
    try {
      const url = new URL(original.baseUrl);
      if (url.protocol !== "https:" || !/(^|\.)youtube\.com$/.test(url.hostname)) throw new Error("caption_host_invalid");
      url.searchParams.set("fmt", "json3");
      const result = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(5000) });
      diagnostic = `caption_http_${result.status}`;
      if (result.ok) {
        const text = typeof result.text === "function" ? await result.text() : undefined;
        if (text === "") diagnostic = "caption_response_empty";
        const payload = text === undefined ? await result.json() : text.trim() ? JSON.parse(text) : {};
        const entries = (Array.isArray(payload.events) ? payload.events : []).filter(e => Array.isArray(e.segs)).map(e => ({
          start: e.tStartMs / 1000, end: (e.tStartMs + (e.dDurationMs || 0)) / 1000,
          text: e.segs.map(s => s.utf8 || "").join("").trim(),
        }));
        entryCount = entries.length;
        if (!entries.length && text !== "") diagnostic = "caption_events_empty";
        else if (entries.length) diagnostic = "caption_coverage_incomplete";
        const ready = finish(entries, original.languageCode, "browser:youtube-captions");
        if (ready) return ready;
      }
    } catch (error) {
      diagnostic = error?.name === "SyntaxError" ? "caption_json_invalid"
        : error?.name === "TimeoutError" || error?.name === "AbortError" ? "caption_request_timeout" : "caption_request_failed";
    }
  }
  const ready = translatorModelTranscript() || panelTranscript();
  if (ready) return ready;
  return { status: "transcript_incomplete", diagnostic, video_id: expectedId, entry_count: entryCount };
}

// Transcript YouTube 1.0.8 used a closed custom element; 1.0.10 uses an open div.
// Run in ISOLATED world so both versions can be read without accessing React state.
function collectRenderedCaptions(expectedId) {
  const url = new URL(location.href);
  if (url.searchParams.get("v") !== expectedId) return { status: "video_mismatch" };
  if (document.querySelector("#movie_player.ad-showing")) return { status: "ad_playing" };
  const duration = Number(document.querySelector("video")?.duration);
  if (!Number.isFinite(duration) || duration <= 0) return { status: "player_not_ready" };
  const hosts = [...document.querySelectorAll("youtube-translator, #transcript-youtube-root")];
  let readableRoots = 0;
  let tables = 0;
  let rows = 0;
  let invalidTables = 0;
  let incompleteTables = 0;
  for (const host of hosts) {
    const root = host.shadowRoot || globalThis.chrome?.dom?.openOrClosedShadowRoot?.(host);
    if (!root || root.querySelector(".In.loading")) continue;
    readableRoots++;
    // Tables are inspected independently so alternate languages are never merged.
    for (const table of root.querySelectorAll(".Translation .Table")) {
      tables++;
      const entries = [];
      let invalid = false;
      for (const startNode of table.querySelectorAll(".Start")) {
        rows++;
        const link = startNode.querySelector("a");
        const textNode = startNode.nextElementSibling;
        if (!link || !textNode?.classList.contains("RowText")) { invalid = true; break; }
        const target = new URL(link.href, location.href);
        if (target.hostname !== url.hostname || target.searchParams.get("v") !== expectedId) { invalid = true; break; }
        const timestamp = target.searchParams.get("t") || "";
        if (!/^\d+(?:\.\d+)?s?$/.test(timestamp)) { invalid = true; break; }
        const start = Number(timestamp.replace(/s$/, ""));
        const text = textNode.textContent?.trim();
        if (text && start <= duration + 2) entries.push({ start, text });
      }
      const unique = [...new Map(entries.map(entry => [JSON.stringify(entry), entry])).values()].sort((a, b) => a.start - b.start);
      if (invalid) { invalidTables++; continue; }
      if (unique.length < 3 || unique[0].start > 90 || unique.at(-1).start < duration * .7) {
        incompleteTables++;
        continue;
      }
      return { status: "ok", video_id: expectedId, source: "browser:transcript-youtube-panel", language: "und",
        metadata: { id: expectedId, title: document.title.replace(/^\(\d+\)\s*/, "").replace(/ - YouTube$/, ""), duration,
          webpage_url: `https://www.youtube.com/watch?v=${expectedId}`, thumbnail: `https://i.ytimg.com/vi/${expectedId}/hqdefault.jpg` },
        entries: unique, diagnostic: { branch: host.shadowRoot ? "open-shadow-panel" : "closed-shadow-panel", count: unique.length, first: unique[0].start, last: unique.at(-1).start } };
    }
  }
  return { status: "panel_unavailable", video_id: expectedId,
    diagnostic: { branch: "shadow-panel", hosts: hosts.length, readable_roots: readableRoots, tables, rows,
      invalid_tables: invalidTables, incomplete_tables: incompleteTables } };
}

if (typeof module !== "undefined") module.exports = { collectPageCaptions, collectRenderedCaptions };
