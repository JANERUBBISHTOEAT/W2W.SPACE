import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import bencode from "bencode";
import createTorrent from "create-torrent";
import { filesFromBackup } from "../app/utils/share-backups.ts";

const digest = value => createHash("sha1").update(value).digest();
let result;
globalThis.self = { postMessage(message) { result = message; } };
await import("../app/utils/verify-seed.worker.js");
const verify = async data => {
  result = undefined;
  await self.onmessage({ data });
  return result;
};

test("offline verification can still check original app shares without saved metainfo", async () => {
  const bytes = Buffer.from("signed A");
  const name = "signed.pdf";
  const expected = digest(bencode.encode({ length: bytes.length, name, "piece length": 16384, pieces: digest(bytes) })).toString("hex");
  const calculate = content => verify({ files: [new File([content], name)], paths: [], name });
  assert.equal((await calculate(bytes)).hash, expected);
  assert.notEqual((await calculate("signed B")).hash, expected);
});

test("old backups preserve a nested directory shared by all torrent files", async () => {
  const files = filesFromBackup({
    name: "album",
    entries: ["songA", "songB"].map(name => ({ name, path: `album/disc/${name}`, blob: new Blob([name]) })),
  });
  const metadata = await new Promise((resolve, reject) =>
    createTorrent(files, { name: "album", announce: [] }, (error, bytes) => error ? reject(error) : resolve(bytes)),
  );
  const paths = bencode.decode(metadata).info.files.map(entry =>
    entry.path.map(component => new TextDecoder().decode(component)),
  );
  assert.deepEqual(paths, [["disc", "songA"], ["disc", "songB"]]);
});

for (const multiple of [false, true]) {
  test(`original metainfo preserves a foreign piece layout and rejects mismatched bytes (multi=${multiple})`, async () => {
    const contents = [Buffer.alloc(22000, "a"), Buffer.alloc(20000, "b")];
    const joined = Buffer.concat(contents);
    const pieceLength = 32768;
    const info = {
      name: "album", private: 1, source: "archive", "piece length": pieceLength,
      pieces: Buffer.concat([digest(joined.subarray(0, pieceLength)), digest(joined.subarray(pieceLength))]),
    };
    if (multiple) info.files = contents.map((content, i) => ({ path: ["disc", String(i)], length: content.length }));
    else info.length = joined.length;
    const files = (multiple ? contents : [joined]).map((content, i) => new File([content], String(i)));
    const expected = digest(bencode.encode(info)).toString("hex");
    const torrentFile = bencode.encode({ info });
    assert.deepEqual(await verify({ files, expected, torrentFile }), { hash: expected });
    assert.match((await verify({ files, expected: "0".repeat(40), torrentFile })).error, /metadata does not match/);
    const changed = [new File([Buffer.alloc(files[0].size, "x")], files[0].name), ...files.slice(1)];
    assert.match((await verify({ files: changed, expected, torrentFile })).error, /originally shared/);
    assert.match((await verify({ files: [], expected, torrentFile })).error, /originally shared/);
  });
}
