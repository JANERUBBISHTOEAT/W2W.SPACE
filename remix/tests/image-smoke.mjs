// Executed via stdin inside the final image, paired with disposable Redis.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

const revision = process.argv[2];
const request = (path, options) => fetch(new URL(path, "http://127.0.0.1:3000"), {
  signal: AbortSignal.timeout(5000), redirect: "error", ...options,
});
async function check(path, type, options) {
  const response = await request(path, options);
  assert.ok(response.ok, `${path} returned ${response.status}`);
  assert.match(response.headers.get("content-type") ?? "", type, path);
  return response;
}

const deadline = Date.now() + 60_000;
for (;;) {
  try {
    const health = await (await check("/health", /application\/json/)).json();
    assert.deepEqual(health, { status: "ok", version: revision });
    break;
  } catch (error) {
    if (Date.now() >= deadline) throw error;
    await setTimeout(500);
  }
}

assert.match(await (await check("/", /text\/html/)).text(), /id="sidebar"/);
const text = await (await check("/api/new/text", /application\/json/, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ intent: "restore", title: "Image smoke", content: "saved in disposable Redis" }),
})).json();
assert.equal(typeof text.id, "string");
assert.match(await (await check(`/texts/${text.id}`, /text\/html/)).text(), /id="text-editor-container"/);

const hash = "a".repeat(40);
const { share } = await (await check("/api/files", /application\/json/, {
  method: "POST", body: new URLSearchParams({
    intent: "publish", magnet: `magnet:?xt=urn:btih:${hash}`, filename: "smoke.txt", filesize: "13", filetype: "text/plain",
  }),
})).json();
assert.equal(share.id, hash);
const metadata = await (await check(`/api/files?shareId=${hash}`, /application\/json/)).json();
assert.equal(metadata.share.filename, "smoke.txt");
assert.match(await (await check(`/files/${hash}`, /text\/html/)).text(), /Loading…/);

async function asset(path, type) {
  const response = await check(path, type);
  assert.ok(Number(response.headers.get("content-length")) > 0, `Empty static asset: ${path}`);
  await response.body.cancel();
}
async function emitted(directory, prefix, pattern, type) {
  const name = (await readdir(directory)).find(name => pattern.test(name));
  assert.ok(name, `Missing ${pattern} in ${directory}`);
  await asset(prefix + name, type);
}

await asset("/svg/w2w.svg", /image\/svg/);
await asset("/monaco/vs/loader.js", /javascript/);
await asset("/monaco/vs/editor/editor.main.js", /javascript/);
await asset("/monaco/vs/editor/editor.main.css", /text\/css/);
await emitted("node_modules/monaco-editor/min/vs/assets", "/monaco/vs/assets/", /^editor\.worker-.*\.js$/, /javascript/);
await emitted("build/client/assets", "/assets/", /^fa-solid-900-.*\.woff2$/, /woff/);
await emitted("build/client/assets", "/assets/", /^webtorrent\.min-.*\.js$/, /javascript/);
await emitted("build/client/assets", "/assets/", /^verify-seed\.worker-.*\.js$/, /javascript/);
console.log("Image verified: health, SSR, Redis text/file routes, Monaco editor/worker and client assets");
