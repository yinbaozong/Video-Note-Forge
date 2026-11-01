import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { existingCover } from "../src/artifacts";

test("reuses an existing cover even when the old scaffold omitted its metadata", async () => {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "reader-cover-"));
  try {
    const assets = path.join(vault, "assets", "video");
    await fs.mkdir(assets, { recursive: true });
    const manifest = path.join(assets, "frame-manifest.json");
    assert.equal(await existingCover(vault, "---\ntitle: test\n---\n", manifest), "");
    await fs.writeFile(path.join(assets, "cover.jpg"), "image");
    assert.equal(await existingCover(vault, "---\ntitle: test\n---\n", manifest), "assets/video/cover.jpg");
    assert.equal(await existingCover(vault, '---\ncover: "../private.jpg"\n---\n', manifest), "assets/video/cover.jpg");
  } finally {
    await fs.rm(vault, { recursive: true, force: true });
  }
});
