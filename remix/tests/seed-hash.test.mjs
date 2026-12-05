import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import bencode from "bencode";

test("offline verification hashes file names, sizes and contents using the original torrent layout", async () => {
  let result;
  globalThis.self = { postMessage(message) { result = message; } };
  try {
    await import("../app/utils/verify-seed.worker.js");
    const digest = value => createHash("sha1").update(value).digest();
    const bytes = Buffer.from("signed A");
    const name = "signed.pdf";
    const expected = digest(bencode.encode({ length: bytes.length, name, "piece length": 16384, pieces: digest(bytes) })).toString("hex");
    const calculate = async (content) => {
      const file = new File([content], name);
      await self.onmessage({ data: { files: [file], paths: [], name } });
      assert.equal(result.error, undefined);
      return result.hash;
    };
    assert.equal(await calculate(bytes), expected);
    assert.notEqual(await calculate("signed B"), expected);
  } finally {
    delete globalThis.self;
  }
});
