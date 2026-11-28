// One bounded acquisition session, shared by every rendered-panel observation.
(function (root) {
  async function captureCaptions({ readRendered, readNative, readPlayer, isCurrent = () => true,
    now = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), budgetMs = 14000 }) {
    const deadline = now() + budgetMs;
    const read = async (reader, status) => {
      try { return await reader() || { status }; }
      catch { return { status }; }
    };
    if (!isCurrent()) return { status: "capture_cancelled" };
    let rendered = await read(readRendered, "panel_capture_failed");
    if (rendered.status === "ok" || rendered.status === "video_mismatch") return rendered;
    const native = await read(readNative, "native_capture_failed");
    if (!isCurrent()) return { status: "capture_cancelled" };
    if (native.status === "ok" || native.status === "video_mismatch") return native;
    let player;
    // Native requests and the independently mounted extension panel are not one state machine.
    // Observe the panel again, even if it was empty when the request started.
    do {
      if (!isCurrent()) return { status: "capture_cancelled" };
      rendered = await read(readRendered, "panel_capture_failed");
      if (rendered.status === "ok" || rendered.status === "video_mismatch") return rendered;
      if (readPlayer) {
        player = await read(readPlayer, "player_cache_unavailable");
        if (!isCurrent()) return { status: "capture_cancelled" };
        if (player.status === "ok" || player.status === "video_mismatch") return player;
      }
      if ((!rendered.diagnostic?.hosts && (!readPlayer || player?.status === "player_observer_missing")) || now() >= deadline) break;
      await sleep(Math.min(250, Math.max(0, deadline - now())));
    } while (now() <= deadline);
    return { ...native, diagnostics: { rendered, native, ...(player ? { player } : {}) } };
  }
  root.YouTubeReaderCaptionCapture = { captureCaptions };
  if (typeof module !== "undefined") module.exports = { captureCaptions };
})(globalThis);
