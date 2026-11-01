import assert from "node:assert/strict";
import test from "node:test";
import { videoAssetId, videoKey } from "../src/video-identity";
test("YouTube aliases share identity while Bilibili parts do not", () => {
  assert.equal(videoKey("https://youtu.be/example?t=3"), videoKey("https://www.youtube.com/watch?v=example"));
  assert.notEqual(videoKey("https://www.bilibili.com/video/BV17YHY6LEPN/?p=1"), videoKey("https://www.bilibili.com/video/BV17YHY6LEPN/?p=2"));
  assert.equal(videoAssetId("https://www.bilibili.com/video/BV17YHY6LEPN/?p=2"), "BV17YHY6LEPN_p2");
  assert.throws(() => videoKey("https://bilibili.com.evil.test/video/BV123/"));
  assert.throws(() => videoKey("https://www.bilibili.com/video/BV123/?p=../"));
});
