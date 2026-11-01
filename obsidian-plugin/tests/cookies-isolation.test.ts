import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import { saveYouTubeCookies, saveBrowserCookies } from "../src/cookies";
test("parallel jobs have separate cookie jars and atomic temporary files", async () => {
  const prefix = `test-${Date.now()}`;
  const files = await Promise.all(["a", "b"].map(id => saveYouTubeCookies([{ domain: ".youtube.com", name: "SID", value: id }], `${prefix}-${id}`)));
  try {
    assert.notEqual(files[0].path, files[1].path);
    assert.match(await fs.readFile(files[0].path, "utf8"), /\tSID\ta/);
    assert.match(await fs.readFile(files[1].path, "utf8"), /\tSID\tb/);
  } finally {
    for (const file of files) await fs.rm(path.dirname(file.path), { force: true, recursive: true });
  }
});

test("platform jars cannot contain another platform's credentials", async () => {
  const id = `test-platform-${Date.now()}`;
  const saved = await saveBrowserCookies([{ domain: ".bilibili.com", name: "SESSDATA", value: "bili" }, { domain: ".youtube.com", name: "SID", value: "youtube" }], "bilibili", id);
  try {
    const body = await fs.readFile(saved.path, "utf8");
    assert.match(body, /SESSDATA/);
    assert.doesNotMatch(body, /SID|youtube/);
  } finally { await fs.rm(path.dirname(saved.path), { recursive: true, force: true }); }
});
