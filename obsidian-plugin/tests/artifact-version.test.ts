import assert from "node:assert/strict";
import test from "node:test";

import { isPatchCompatibleVersion } from "../src/artifacts";

test("a patch release can resume with the previous frame manifest", () => {
  assert.equal(isPatchCompatibleVersion("4.1.3", "4.1.4"), true);
  assert.equal(isPatchCompatibleVersion("4.0.5", "4.1.4"), false);
  assert.equal(isPatchCompatibleVersion("invalid", "4.1.4"), false);
});
