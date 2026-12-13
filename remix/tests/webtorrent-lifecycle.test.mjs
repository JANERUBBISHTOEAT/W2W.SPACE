import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Exercise the actual helper and transfer registry. Only the external torrent
// transport and toast renderer are substituted; no production test hooks needed.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../app/utils/webtorrent.client.ts", import.meta.url))],
  bundle: true,
  write: false,
  platform: "browser",
  define: { "import.meta.url": JSON.stringify("https://test.invalid/transfer.js") },
  format: "cjs",
  plugins: [{
    name: "browser-module-boundaries",
    setup(builder) {
      builder.onResolve({ filter: /^(webtorrent|sonner)$/ }, (args) => ({
        path: args.path,
        namespace: "test-boundary",
      }));
      builder.onLoad({ filter: /.*/, namespace: "test-boundary" }, (args) => ({
        contents: args.path === "sonner"
          ? "export const toast = globalThis.testToast;"
          : `export default class WebTorrent {
              constructor() {
                globalThis.clientConstructions++;
                return globalThis.testClient;
              }
            }`,
        loader: "js",
      }));
    },
  }],
});
const helperSource = outputFiles[0].text;
const hash = "f".repeat(40);
const magnet = `magnet:?xt=urn:btih:${hash}`;

class FakeTorrent extends EventEmitter {
  infoHash = hash;
  magnetURI = magnet;
  name = "example.txt";
  length = 7;
  progress = 0;
  downloadSpeed = 1024;
  uploadSpeed = 0;
  numPeers = 1;
  ready = false;
  done = false;
  destroyed = false;
  files = [];
  destroyCalls = 0;

  destroy() {
    this.destroyCalls++;
    this.destroyed = true;
    this.emit("close");
  }
}

class FakeClient extends EventEmitter {
  torrents = [];
  getCalls = [];
  addCalls = [];
  seedCalls = [];
  nextTorrent = new FakeTorrent();
  seedImplementation;

  async get(value) {
    this.getCalls.push(value);
    return this.torrents.find((torrent) => !torrent.destroyed) ?? null;
  }

  add(value) {
    this.addCalls.push(value);
    this.torrents.push(this.nextTorrent);
    return this.nextTorrent;
  }

  seed(file, options, callback) {
    assert.equal(typeof callback, "function", "WebTorrent seed requires a third-argument callback");
    this.seedCalls.push({ file, options });
    if (!this.seedImplementation) throw new Error("Unexpected seed call");
    return this.seedImplementation(file, callback);
  }
}

function streamText(value) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(value));
      controller.close();
    },
  });
}

function fixture(client = new FakeClient()) {
  const toastCalls = [];
  const downloads = [];
  const blobURLs = [];
  const revokedURLs = [];
  const timers = new Map();
  let timerID = 0;
  const context = vm.createContext({
    module: { exports: {} },
    testClient: client,
    clientConstructions: 0,
    testToast: Object.fromEntries(["loading", "success", "error", "dismiss", "warning"].map((kind) => [
      kind,
      (...args) => toastCalls.push({ kind, args }),
    ])),
    URLSearchParams,
    Blob,
    Worker: class {
      postMessage({ files }) { queueMicrotask(() => this.onmessage({ data: { hash: files[0].hash } })); }
      terminate() {}
    },
    URL: class extends URL {
      static createObjectURL(blob) {
        const url = `blob:test-${blobURLs.length + 1}`;
        blobURLs.push({ blob, url });
        return url;
      }
      static revokeObjectURL(url) { revokedURLs.push(url); }
    },
    document: {
      createElement(tag) {
        assert.equal(tag, "a");
        return {
          href: "",
          download: "",
          click() { downloads.push({ href: this.href, name: this.download }); },
        };
      },
    },
    setTimeout(callback, delay) {
      const id = ++timerID;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  vm.runInContext(helperSource, context, { filename: "webtorrent-helper.bundle.cjs" });
  return {
    api: context.module.exports,
    client,
    context,
    toastCalls,
    downloads,
    blobURLs,
    revokedURLs,
    timers,
  };
}

test("the browser client initializes lazily once for concurrent callers", async () => {
  const { api, client, context } = fixture();
  assert.equal(context.clientConstructions, 0);
  const first = api.loadTorrentClient();
  const second = api.loadTorrentClient();
  assert.equal(first, second);
  const clients = await Promise.all([first, second, api.loadTorrentClient()]);
  for (const result of clients) assert.equal(result, client);
  assert.equal(context.clientConstructions, 1);
});

test("concurrent hex/base32 magnets with different trackers share one download", async () => {
  const { api, client } = fixture();
  // Twenty 0xff bytes encode as 40 hex F characters or 32 base32 7 characters.
  const alternatives = [
    `${magnet}&tr=wss%3A%2F%2Ffirst.example%2Fannounce`,
    `magnet:?xt=urn:btih:${hash.toUpperCase()}&dn=Other+name`,
    `magnet:?tr=wss%3A%2F%2Fsecond.example&xt=urn:btih:${"7".repeat(32)}`,
  ];
  const results = await Promise.all(alternatives.map((value) => api.receiveFile(value)));

  assert.equal(client.getCalls.length, 1);
  assert.equal(client.addCalls.length, 1);
  for (const torrent of results) assert.equal(torrent, client.nextTorrent);
  assert.equal(api.getTransferSnapshot().preparing, 0);
  assert.equal(api.getTransferSnapshot().downloading, 1);
});

test("a later encoded magnet restarts stalled discovery with the missing tracker", async () => {
  const { api, client } = fixture();
  const first = await api.receiveFile(magnet);
  first.numPeers = 0;
  client.nextTorrent = new FakeTorrent();
  const encoded = "magnet:?" + new URLSearchParams({ xt: "urn:btih:" + hash, tr: "wss://local.invalid/example" });
  const retry = await api.receiveFile(encoded);
  assert.equal(first.destroyed, true);
  assert.equal(retry.destroyed, false);
  assert.equal(client.addCalls.length, 2);
  assert.equal(client.addCalls[1], magnet + "&tr=wss%3A%2F%2Flocal.invalid%2Fexample");
  assert.equal(api.getTransferSnapshot().downloading, 1);
  await api.receiveFile(encoded);
  assert.equal(client.addCalls.length, 2);
});

function fireTimer(timers, delay) {
  const entry = [...timers].find(([, timer]) => timer.delay === delay);
  assert.ok(entry, `missing timer for ${delay}ms`);
  timers.delete(entry[0]);
  entry[1].callback();
}

test("pausing suspends scheduling and the stall timer while in-flight data still counts", async () => {
  const { api, client, context, timers, toastCalls } = fixture();
  context.now = 100_000;
  vm.runInContext("Date.now = () => globalThis.now", context);
  let requests = 0;
  Object.assign(client.nextTorrent, {
    ready: true, progress: 0.2, numPeers: 0,
    _updateWire() { requests++; },
    _update() { this._updateWire(); },
  });
  const torrent = await api.receiveFile(magnet);
  const current = () => api.getTransferSnapshot().downloads[0];
  const loading = () => toastCalls.filter(call => call.kind === "loading");
  current().setPaused(true);
  current().setPaused(true);
  assert.equal(current().paused, true);
  torrent._updateWire();
  assert.equal(requests, 0);
  assert.equal(timers.size, 0);
  assert.equal(await api.receiveFile(magnet + "&tr=wss%3A%2F%2Fanother.example"), torrent);
  assert.equal(client.addCalls.length, 1);
  context.now += 25_000;
  torrent.progress = 0.32;
  torrent.emit("download", 1);
  assert.equal(current().progress, 32);
  assert.equal(timers.size, 0);
  assert.equal(loading().length, 1);
  current().setPaused(false);
  current().setPaused(false);
  assert.equal(requests, 1);
  assert.equal(current().paused, false);
  assert.equal(loading().at(-1).args[0], "Downloading 32%");
  assert.equal(timers.size, 1);
  context.now += 20_000;
  fireTimer(timers, 20_000);
  const warning = toastCalls.find(call => call.kind === "warning");
  current().setPaused(true);
  warning.args[1].action.onClick();
  assert.equal(torrent.destroyed, false);
  current().setPaused(false);
  assert.equal(requests, 2);
  assert.equal(timers.size, 1);
});

test("paused downloads respect dismissal, terminal in-flight completion and stale controls", async () => {
  for (const end of ["done", "forget", "error", "close"]) {
    const { api, client, timers, toastCalls } = fixture();
    let wakes = 0;
    Object.assign(client.nextTorrent, { _updateWire() {}, _update() { wakes++; } });
    const first = await api.receiveFile(magnet);
    const { setPaused } = api.getTransferSnapshot().downloads[0];
    toastCalls.find(call => call.kind === "loading").args[1].onDismiss();
    setPaused(true);
    setPaused(false);
    setPaused(true);
    assert.equal(toastCalls.filter(call => call.kind === "loading").length, 1);
    if (end === "forget") {
      await api.forgetReceivedFile(hash);
      assert.equal(first.destroyCalls, 1);
    } else {
      first.done = end === "done";
      first.emit(end);
    }
    await setImmediate();
    assert.equal(api.getTransferSnapshot().downloads.length, 0);
    assert.equal(api.getTransferSnapshot().seeding, end === "done" ? 1 : 0);
    assert.equal(timers.size, 0);
    setPaused(false);
    setPaused(true);
    assert.equal(wakes, 1);
    assert.equal(timers.size, 0);
  }
});

test("the original loading toast waits for metadata and updates a single real percentage", async () => {
  const { api, context, timers, toastCalls } = fixture();
  context.now = 100_000;
  vm.runInContext("Date.now = () => globalThis.now", context);
  const torrent = await api.receiveFile(magnet);
  const updates = () => toastCalls.filter(call => call.kind === "loading");
  const first = updates()[0];
  assert.equal(first.args[0], "Downloading");
  assert.equal(first.args[1].testId, first.args[1].id);
  torrent.emit("download", 64);
  assert.equal(updates().length, 1, "metadata traffic cannot supply a file percentage");
  torrent.ready = true;
  torrent.emit("ready");
  assert.equal(updates().at(-1).args[0], "Downloading 0%");
  for (const [progress, title] of [[0.42, "Downloading 42%"], [0.731, "Downloading 73.1%"], [0.99999, "Downloading 99.9%"]]) {
    context.now += 2000;
    torrent.progress = progress;
    torrent.emit("download", 100);
    assert.equal(updates().at(-1).args[0], title);
    assert.equal(updates().at(-1).args[1].id, first.args[1].id);
  }
  await api.receiveFile(magnet);
  assert.equal(updates().length, 5);
  assert.ok(!toastCalls.some(call => call.kind === "dismiss"));
  assert.ok(![...timers.values()].some(timer => timer.delay === 4000));
  assert.equal(api.getTransferSnapshot().downloading, 1);
});

test("the loading title uses resumed progress and never invents a percentage", async () => {
  for (const [length, progress, expected] of [
    [150, 0.24, "Downloading 24%"], [0, 0, "Downloading"], [NaN, 0, "Downloading"],
    [100, NaN, "Downloading"], [100, Infinity, "Downloading"], [100, -0.3, "Downloading"], [100, 2, "Downloading"],
  ]) {
    const { api, client, toastCalls } = fixture();
    Object.assign(client.nextTorrent, { ready: true, length, progress });
    await api.receiveFile(magnet);
    assert.equal(toastCalls.find(call => call.kind === "loading").args[0], expected);
  }
});

test("replacing the spinner with a stall warning still allows progress after Retry", async () => {
  const { api, context, client, timers, toastCalls } = fixture();
  context.now = 100_000;
  vm.runInContext("Date.now = () => globalThis.now", context);
  await api.receiveFile(magnet);
  const loading = () => toastCalls.filter(call => call.kind === "loading");
  const first = loading()[0].args[1];
  context.now += 20_000;
  fireTimer(timers, 20_000);
  const warning = toastCalls.find(call => call.kind === "warning");
  first.onDismiss({ id: first.id, delete: true });
  client.nextTorrent = new FakeTorrent();
  warning.args[1].action.onClick();
  await setImmediate();
  assert.equal(loading().length, 2);
  const retry = client.nextTorrent;
  retry.ready = true;
  retry.progress = 0.42;
  retry.emit("ready");
  assert.equal(loading().at(-1).args[0], "Downloading 42%");
  retry.destroy();
});

test("dismissing the loading toast keeps stall recovery available without replaying it", async () => {
  const { api, context, client, timers, toastCalls } = fixture();
  context.now = 100_000;
  vm.runInContext("Date.now = () => globalThis.now", context);
  const first = await api.receiveFile(magnet);
  toastCalls.find(call => call.kind === "loading").args[1].onDismiss();
  assert.equal(timers.size, 1);
  context.now += 20_000;
  fireTimer(timers, 20_000);
  const warning = toastCalls.find(call => call.kind === "warning");
  assert.equal(warning.args[1].action.label, "Retry");
  client.nextTorrent = new FakeTorrent();
  warning.args[1].action.onClick();
  await setImmediate();
  assert.equal(first.destroyed, true);
  assert.equal(client.addCalls.length, 2);
  context.now += 20_000;
  fireTimer(timers, 20_000);
  assert.equal(toastCalls.filter(call => call.kind === "warning").length, 2);
  client.nextTorrent.emit("download", 10);
  assert.equal(toastCalls.at(-1).kind, "dismiss");
  assert.equal(toastCalls.at(-1).args[0], warning.args[1].id);
  assert.equal(toastCalls.filter(call => call.kind === "loading").length, 1);
  assert.equal(api.getTransferSnapshot().downloading, 1);
});

test("quick completion, cancellation, error and close retire only the affected download notice", async () => {
  for (const end of ["done", "forget", "error", "close"]) {
    const { api, client, timers, toastCalls } = fixture();
    const first = await api.receiveFile(magnet);
    const other = "a".repeat(40);
    client.get = async () => null;
    client.nextTorrent = Object.assign(new FakeTorrent(), { infoHash: other });
    const second = await api.receiveFile("magnet:?xt=urn:btih:" + other);
    const ids = toastCalls.filter(call => call.kind === "loading").map(call => call.args[1].id);
    assert.equal(new Set(ids).size, 2);
    if (end === "forget") await api.forgetReceivedFile(hash);
    else {
      first.done = end === "done";
      first.emit(end);
    }
    await setImmediate();
    const dismissed = () => toastCalls.filter(call => call.kind === "dismiss").map(call => call.args[0]);
    assert.ok(dismissed().includes(ids[0]), end);
    assert.ok(!dismissed().includes(ids[1]), end);
    assert.equal(timers.size, 1, end);
    assert.equal(second.destroyed, false);
    second.destroy();
    assert.ok(dismissed().includes(ids[1]));
    assert.equal(timers.size, 0, end);
  }
});

test("dismissing download progress silences updates without cancelling the transfer", async () => {
  const { api, toastCalls, timers } = fixture();
  const torrent = await api.receiveFile(magnet);
  const progress = toastCalls.find(call => call.kind === "loading");
  progress.args[1].onDismiss();
  torrent.emit("download", 1000);
  assert.equal(toastCalls.filter(call => call.kind === "loading").length, 1);
  assert.equal(torrent.destroyed, false);
  torrent.done = true;
  torrent.emit("done");
  await setImmediate();
  assert.equal(timers.size, 0);
  assert.equal(toastCalls.filter(call => call.kind === "success").length, 1);
});

test("completion changes download to seeding and saves each file only once", async () => {
  const { api, client, downloads, blobURLs, toastCalls } = fixture();
  let blobReads = 0;
  client.nextTorrent.files = [{
    name: "example.txt",
    stream() { blobReads++; return streamText("example"); },
  }];
  const torrent = await api.receiveFile(magnet);
  assert.equal(api.getTransferSnapshot().downloading, 1);
  torrent.progress = 1;
  torrent.done = true;
  torrent.emit("done");
  torrent.emit("done");
  await setImmediate();
  await api.receiveFile(`${magnet}&dn=Repeated`);
  await setImmediate();

  assert.equal(api.getTransferSnapshot().downloading, 0);
  assert.equal(api.getTransferSnapshot().seeding, 1);
  assert.equal(blobReads, 1);
  assert.equal(blobURLs.length, 1);
  assert.deepEqual(downloads, [{ href: "blob:test-1", name: "example.txt" }]);
  assert.equal(api.getTransferSnapshot().files.length, 1);
  assert.equal(toastCalls.filter((call) => call.kind === "success").length, 1);
});

test("multi-batch export preserves bytes and MIME type using the torrent stream", async () => {
  const { api, client, blobURLs } = fixture();
  const chunk = new Uint8Array(1024 * 1024).fill(42);
  client.nextTorrent.files = [{
    name: "large.bin", type: "application/octet-stream",
    stream() {
      let index = 0;
      return new ReadableStream({
        pull(controller) {
          if (index++ < 9) controller.enqueue(chunk);
          else controller.close();
        },
      });
    },
  }];
  const torrent = await api.receiveFile(magnet);
  torrent.done = true;
  torrent.emit("done");
  await setImmediate();
  const blob = blobURLs[0].blob;
  assert.equal(blob.size, chunk.byteLength * 9);
  assert.equal(blob.type, "application/octet-stream");
  assert.deepEqual(new Uint8Array(await blob.slice(-4).arrayBuffer()), new Uint8Array([42, 42, 42, 42]));
});

test("a client-level error does not hide torrents that remain active", async () => {
  const { api, client, toastCalls } = fixture();
  const torrent = await api.receiveFile(magnet);
  client.emit("error", new Error("Tracker temporarily unavailable"));

  assert.equal(torrent.destroyed, false);
  assert.equal(api.getTransferSnapshot().downloading, 1);
  assert.equal(api.getTransferSnapshot().preparing, 0);
  assert.equal(toastCalls.filter((call) => call.kind === "error").length, 1);
});

test("synchronous seed failure immediately clears preparation and its timeout", async () => {
  const { api, client, timers } = fixture();
  client.seedImplementation = () => { throw new Error("Cannot read selected file"); };
  const operation = api.seedFile({ name: "unreadable.txt" });
  assert.equal(api.getTransferSnapshot().preparing, 1);
  await assert.rejects(operation, /Cannot read selected file/);

  assert.equal(api.getTransferSnapshot().preparing, 0);
  assert.equal(api.getTransferSnapshot().downloading, 0);
  assert.equal(api.getTransferSnapshot().seeding, 0);
  assert.equal(timers.size, 0);
});

test("mismatched files are refused before any live client exists, and correct files can hash slowly", async () => {
  const { api, client, context, timers } = fixture();
  await assert.rejects(api.seedFile({ hash: "a".repeat(40) }, undefined, { expectedInfoHash: hash }), /originally shared file/);
  assert.equal(context.clientConstructions, 0);
  assert.equal(client.seedCalls.length, 0);
  const pending = new FakeTorrent();
  let finish;
  client.seedImplementation = (_file, callback) => {
    finish = () => { pending.done = true; callback(pending); };
    return pending;
  };
  const operation = api.seedFile({ hash }, undefined, { expectedInfoHash: hash });
  await setImmediate();
  for (const timer of timers.values()) timer.callback();
  assert.equal(pending.destroyed, false);
  assert.equal(api.getTransferSnapshot().preparing, 1);
  finish();
  assert.equal(await operation, pending);
});

test("a known wrong file never enters the active client's seed path", async () => {
  const { api, client } = fixture();
  const active = await api.receiveFile(magnet);
  await assert.rejects(api.seedFile({ hash }, undefined, { expectedInfoHash: "a".repeat(40) }), /originally shared file/);
  assert.equal(client.seedCalls.length, 0);
  assert.equal(active.destroyed, false);
});

test("explicit cancellation ends preparation and destroys only the pending seed", async () => {
  const { api, client } = fixture();
  const pending = new FakeTorrent();
  client.seedImplementation = () => pending;
  const controller = new AbortController();
  const operation = api.seedFile({}, undefined, { signal: controller.signal });
  await setImmediate();
  controller.abort(new Error("Cancelled"));
  await assert.rejects(operation, /Cancelled/);
  assert.equal(pending.destroyCalls, 1);
  assert.equal(api.getTransferSnapshot().preparing, 0);
});

test("a duplicate seed returning an incomplete download rejects without interrupting it", { timeout: 5000 }, async () => {
  const { api, client, timers } = fixture();
  const downloading = await api.receiveFile(magnet);
  const activeTimers = [...timers.keys()];
  client.seedImplementation = (_file, callback) => {
    const temporary = new FakeTorrent();
    queueMicrotask(() => { temporary.destroy(); callback(downloading); });
    return temporary;
  };

  await assert.rejects(api.seedFile({ name: "example.txt" }), /already downloading.*seed when complete/i);
  assert.equal(downloading.destroyCalls, 0);
  assert.equal(api.getTransferSnapshot().downloading, 1);
  assert.equal(api.getTransferSnapshot().seeding, 0);
  assert.equal(api.getTransferSnapshot().preparing, 0);
  assert.deepEqual([...timers.keys()], activeTimers, "only the original receive watchdog stays active");
});

test("seed callbacks returning a different existing torrent register it only once", { timeout: 5000 }, async () => {
  const { api, client, timers } = fixture();
  const existing = new FakeTorrent();
  existing.done = true;
  existing.ready = true;
  existing.progress = 1;
  const temporaryTorrents = [];
  client.seedImplementation = (_file, callback) => {
    const temporary = new FakeTorrent();
    temporaryTorrents.push(temporary);
    queueMicrotask(() => { temporary.destroy(); callback(existing); });
    return temporary;
  };

  assert.equal(await api.seedFile({ name: "example.txt" }), existing);
  const doneListeners = existing.listenerCount("done");
  const errorListeners = existing.listenerCount("error");
  assert.equal(await api.seedFile({ name: "example.txt" }), existing);
  assert.equal(api.getTransferSnapshot().seeding, 1);
  assert.equal(api.getTransferSnapshot().downloading, 0);
  assert.equal(api.getTransferSnapshot().preparing, 0);
  assert.equal(existing.listenerCount("done"), doneListeners);
  assert.equal(existing.listenerCount("error"), errorListeners);
  assert.equal(existing.destroyCalls, 0);
  assert.equal(temporaryTorrents.every((torrent) => torrent.destroyed), true);
  assert.equal(timers.size, 0);
});

test("retrying a failed save keeps successful files and retries only missing files", async () => {
  const { api, client, downloads } = fixture();
  let successfulReads = 0;
  let retriedReads = 0;
  client.nextTorrent.files = [
    { name: "first.txt", stream() { successfulReads++; return streamText("first"); } },
    {
      name: "second.txt",
      stream() {
        retriedReads++;
        if (retriedReads === 1) throw new Error("Temporary save failure");
        return streamText("second");
      },
    },
  ];
  const torrent = await api.receiveFile(magnet);
  torrent.done = true;
  torrent.progress = 1;
  torrent.emit("done");
  await setImmediate();
  assert.equal(downloads.length, 1);

  await api.receiveFile(magnet);
  await setImmediate();
  assert.equal(successfulReads, 1);
  assert.equal(retriedReads, 2);
  assert.deepEqual(downloads.map((file) => file.name), ["first.txt", "second.txt"]);
  assert.equal(api.getTransferSnapshot().files.length, 2);
});

test("forgetting an active receive prevents its late blob read from recreating links", async () => {
  const { api, client, downloads, blobURLs, revokedURLs } = fixture();
  let cancelled = false;
  let reads = 0;
  client.nextTorrent.files = [{
    name: "example.txt",
    stream: () => ++reads === 1 ? new ReadableStream({ cancel() { cancelled = true; } }) : streamText("example"),
  }];
  const torrent = await api.receiveFile(magnet);
  torrent.done = true;
  torrent.emit("done");
  await api.forgetReceivedFile(hash);
  await api.receiveFile(magnet);
  assert.equal(cancelled, true);
  await setImmediate();
  assert.equal(reads, 2);
  assert.equal(downloads.length, 1);
  assert.equal(blobURLs.length, 1);
  assert.equal(api.getTransferSnapshot().files[0].shareId, hash);

  await api.forgetReceivedFile(hash);
  assert.deepEqual(revokedURLs, [blobURLs[0].url]);
  assert.equal(api.getTransferSnapshot().files.length, 0);
  assert.equal(torrent.destroyed, false);
});

test("an authenticated original torrent loads local streams without creating new metainfo", async () => {
  const { api, client } = fixture();
  const metainfo = new Uint8Array([1, 2, 3]);
  const torrent = client.nextTorrent;
  const file = Object.assign(new File(["local bytes"], "example.txt"), { hash });
  client.add = (input, options, onReady) => {
    assert.equal(input, metainfo);
    assert.equal(options.deselect, true);
    queueMicrotask(() => { torrent.ready = true; onReady(torrent); });
    return torrent;
  };
  torrent.load = async ([stream], done) => {
    assert.equal(await new Response(stream).text(), "local bytes");
    torrent.done = true;
    done();
  };
  assert.equal(await api.seedFile(file, file.name, { expectedInfoHash: hash, torrentFile: metainfo }), torrent);
  assert.equal(client.seedCalls.length, 0);
});
