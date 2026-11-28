// Observe only successful subtitle responses already requested by the player.
// No extra request, UI action, credential or signed URL is stored or exported.
(function () {
  const slot = "__videoNoteForgeCaptionsV1";
  if (window[slot]) return;
  const cache = { tracks: [] };
  Object.defineProperty(window, slot, { value: cache, configurable: true });
  const maxBytes = 2_000_000;
  const currentId = () => new URL(location.href).searchParams.get("v") || location.pathname?.split("/")[2];
  function requestInfo(input) {
    try {
      const url = new URL(typeof input === "string" ? input : input.url || String(input), location.href);
      const id = url.searchParams.get("v");
      if (url.protocol !== "https:" || !/(^|\.)youtube\.com$/.test(url.hostname) ||
          url.pathname !== "/api/timedtext" || !id || id !== currentId() ||
          document.querySelector("#movie_player.ad-showing")) return null;
      const language = url.searchParams.get("tlang") || url.searchParams.get("lang") || "und";
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(language)) return null;
      return { video_id: id, language, translated: url.searchParams.has("tlang") };
    } catch { return null; }
  }
  function remember(info, payload) {
    try {
      if (!info || currentId() !== info.video_id || document.querySelector("#movie_player.ad-showing")) return;
      let entries;
      if (typeof payload === "string") {
        if (!payload.trim() || payload.length > maxBytes) return;
        if (payload.trimStart().startsWith("<")) {
          const xml = new DOMParser().parseFromString(payload, "text/xml");
          if (xml.querySelector("parsererror")) return;
          entries = [...xml.querySelectorAll("p[t], text[start]")].map(node => {
            const milliseconds = node.hasAttribute("t");
            const scale = milliseconds ? 1000 : 1;
            const start = Number(node.getAttribute(milliseconds ? "t" : "start")) / scale;
            return { start, end: start + Number(node.getAttribute(milliseconds ? "d" : "dur") || 0) / scale,
              text: node.textContent.trim() };
          });
        } else payload = JSON.parse(payload);
      }
      if (!entries) entries = (Array.isArray(payload?.events) ? payload.events : [])
        .filter(event => Array.isArray(event.segs)).map(event => ({
          start: Number(event.tStartMs) / 1000,
          end: (Number(event.tStartMs) + Number(event.dDurationMs || 0)) / 1000,
          text: event.segs.map(segment => segment.utf8 || "").join("").trim(),
        }));
      entries = entries.filter(entry => Number.isFinite(entry.start) && entry.start >= 0 &&
        Number.isFinite(entry.end) && entry.end >= entry.start && entry.text);
      if (!entries.length || entries.length > 40_000 || JSON.stringify(entries).length > maxBytes) return;
      const same = track => track.video_id === info.video_id && track.language === info.language && track.translated === info.translated;
      const prior = cache.tracks.find(same);
      // A later partial response must not replace a complete track. Never merge languages/chunks.
      const last = rows => Math.max(...rows.map(row => row.end));
      if (prior && (prior.entries.length > entries.length || last(prior.entries) > last(entries))) return;
      cache.tracks = [...cache.tracks.filter(track => !same(track)), { ...info, entries }].slice(-4);
    } catch { /* Parsing must never affect the original player's response. */ }
  }
  const nativeFetch = window.fetch;
  window.fetch = function (...args) {
    const info = requestInfo(args[0]);
    const pending = Reflect.apply(nativeFetch, this, args);
    if (info) pending.then(response => {
      if (response.ok) return response.clone().text().then(text => remember(info, text));
    }).catch(() => {});
    return pending;
  };
  const prototype = window.XMLHttpRequest?.prototype;
  if (prototype) {
    const requests = new WeakMap();
    const open = prototype.open;
    const send = prototype.send;
    prototype.open = function (method, url, ...args) {
      requests.set(this, requestInfo(url));
      return Reflect.apply(open, this, [method, url, ...args]);
    };
    prototype.send = function (...args) {
      const info = requests.get(this);
      if (info) this.addEventListener("load", () => {
        try {
          if (this.status >= 200 && this.status < 300) {
            if (this.responseType === "json") remember(info, this.response);
            else if (!this.responseType || this.responseType === "text") remember(info, this.responseText);
          }
        } catch { /* Ignore unsupported response types without affecting playback. */ }
      }, { once: true });
      return Reflect.apply(send, this, args);
    };
  }
})();
