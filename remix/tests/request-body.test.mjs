import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL("../app/utils/request-body.server.ts", import.meta.url))],
  bundle: true, write: false, platform: "node", format: "esm",
});
const { readBoundedBody, readBoundedForm, readTextSaveForm } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64")
);

test("wire limit counts chunked bytes and cancels at the first excess chunk", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array([1, 2])); },
    cancel() { cancelled = true; },
  });
  const request = new Request("http://localhost", { method: "POST", body, duplex: "half" });
  await assert.rejects(readBoundedBody(request, 3), error => error.status === 413);
  assert.equal(cancelled, true);
  const over = new Request("http://localhost", { method: "POST", body: "a", headers: { "Content-Length": "99" } });
  await assert.rejects(readBoundedBody(over, 5), error => error.status === 413);
});

test("bounded form decoding preserves URL encoding and multipart boundaries", async () => {
  const text = "共同编辑\n&=%";
  for (const source of [new URLSearchParams(), new FormData()]) {
    source.set("intent", "save");
    source.set("content", text);
    const fields = await readTextSaveForm(new Request("http://localhost", { method: "POST", body: source }));
    assert.equal(fields.get("intent"), "save");
    // Browser multipart serialization uses CRLF for newlines in text fields.
    assert.equal(fields.get("content").replaceAll("\r\n", "\n"), text);
  }
  const invalid = new Request("http://localhost", {
    method: "POST", body: "not a multipart form", headers: { "Content-Type": "multipart/form-data" },
  });
  await assert.rejects(readBoundedForm(invalid), error => error.status === 400);
});
