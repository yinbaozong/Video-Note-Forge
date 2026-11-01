export function videoKey(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error("VIDEO_URL_INVALID: 仅支持 HTTPS 视频链接。");
  if (["www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be"].includes(url.hostname)) {
    const id = url.hostname === "youtu.be" ? url.pathname.slice(1) : url.searchParams.get("v") || (/^\/shorts\/([^/]+)/.exec(url.pathname)?.[1]);
    if (id && /^[A-Za-z0-9_-]+$/.test(id)) return `youtube:${id}`;
  }
  if (["www.bilibili.com", "bilibili.com"].includes(url.hostname)) {
    const id = /^\/video\/(BV[A-Za-z0-9]+|av\d+)\/?$/.exec(url.pathname)?.[1];
    const part = url.searchParams.get("p") || "1";
    if (id && /^[1-9]\d{0,4}$/.test(part)) return `bilibili:${id}:p${part}`;
  }
  throw new Error("VIDEO_URL_INVALID: 请打开 YouTube 或 Bilibili 的具体视频页面。");
}

export function videoAssetId(url: string): string {
  const key = videoKey(url);
  return key.replace(/^youtube:/, "").replace(/^bilibili:/, "").replace(":", "_");
}
