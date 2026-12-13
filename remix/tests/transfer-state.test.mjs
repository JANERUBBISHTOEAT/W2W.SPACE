import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  createTransferState,
  currentDownload,
  hasActiveTransfers,
} from "../app/utils/transfer-state.ts";

class FakeTorrent extends EventEmitter {
  destroyed = false;
  done = false;
  progress = 0;
  destroyCalls = 0;

  destroy() {
    this.destroyCalls++;
    this.destroyed = true;
    this.emit("close");
  }
}

test("controls target only the displayed file or an unambiguous single download", () => {
  const first = Object.assign(new FakeTorrent(), { infoHash: "first", progress: 0.25 });
  const second = Object.assign(new FakeTorrent(), { infoHash: "second", progress: 0.5 });
  const toggle = () => {};
  const controls = new Map([[first, { shareId: "first", paused: false, setPaused: toggle }]]);
  const state = createTransferState(torrent => controls.get(torrent));
  state.track(first);
  assert.equal(currentDownload(state.snapshot()).setPaused, toggle);
  assert.equal(currentDownload(state.snapshot(), "unrelated"), undefined);
  state.track(second);
  assert.equal(currentDownload(state.snapshot()), undefined);
  assert.equal(currentDownload(state.snapshot(), "first").progress, 25);
  assert.equal(currentDownload(state.snapshot(), "second").setPaused, undefined);

  // Per-file changes matter even when the average and number remain constant.
  first.progress = 0.5;
  second.progress = 0.25;
  controls.get(first).paused = true;
  state.refresh();
  assert.equal(currentDownload(state.snapshot(), "first").progress, 50);
  assert.equal(currentDownload(state.snapshot(), "first").paused, true);
  assert.equal(currentDownload(state.snapshot(), "second").paused, false);
  first.done = true;
  first.emit("done");
  assert.equal(currentDownload(state.snapshot(), "first"), undefined);
  assert.equal(currentDownload(state.snapshot()).shareId, "second");
  assert.equal(state.snapshot().seeding, 1);
});

test("preparation protects pending work and each finish is idempotent", () => {
  const state = createTransferState();
  const finishFirst = state.prepare();
  const finishSecond = state.prepare();

  assert.equal(state.snapshot().preparing, 2);
  assert.equal(hasActiveTransfers(state.snapshot()), true);

  finishFirst();
  finishFirst();
  assert.equal(state.snapshot().preparing, 1);
  assert.equal(hasActiveTransfers(state.snapshot()), true);

  finishSecond();
  assert.equal(state.snapshot().preparing, 0);
  assert.equal(hasActiveTransfers(state.snapshot()), false);
});

test("leaving and returning to a route preserves the torrent and its progress", () => {
  const state = createTransferState();
  const torrent = new FakeTorrent();
  let firstRouteUpdates = 0;
  const unsubscribe = state.subscribe(() => firstRouteUpdates++);
  state.track(torrent);
  assert.equal(firstRouteUpdates, 1);

  unsubscribe();
  torrent.progress = 0.4;
  torrent.emit("download", 1024);

  assert.equal(firstRouteUpdates, 1);
  assert.equal(torrent.destroyCalls, 0);
  assert.equal(state.snapshot().downloading, 1);
  assert.equal(state.snapshot().progress, 0.4);

  let nextRouteUpdates = 0;
  const unsubscribeNext = state.subscribe(() => nextRouteUpdates++);
  torrent.progress = 0.7;
  torrent.emit("download", 1024);
  assert.equal(nextRouteUpdates, 1);
  assert.equal(state.snapshot().progress, 0.7);
  unsubscribeNext();
});

test("reusing a torrent does not duplicate activity or event subscriptions", () => {
  const state = createTransferState();
  const torrent = new FakeTorrent();
  state.track(torrent);
  const eventCounts = new Map(
    ["ready", "done", "download", "error", "close"].map((event) => [
      event,
      torrent.listenerCount(event),
    ]),
  );

  state.track(torrent);
  state.track(torrent);
  assert.equal(state.snapshot().downloading, 1);
  for (const [event, count] of eventCounts) {
    assert.equal(torrent.listenerCount(event), count, event);
  }

  let updates = 0;
  state.subscribe(() => updates++);
  torrent.progress = 0.25;
  torrent.emit("download", 1024);
  assert.equal(updates, 1);
});

test("a burst of progress events coalesces expensive piece scans and publishes the last value", async () => {
  const state = createTransferState();
  const torrent = new FakeTorrent();
  let reads = 0;
  let value = 0;
  Object.defineProperty(torrent, "progress", { get: () => { reads++; return value; } });
  state.track(torrent);
  for (let n = 1; n <= 1000; n++) {
    value = n / 2000;
    torrent.emit("download", 1);
  }
  assert.ok(reads < 10, "a burst should not recalculate the entire torrent per event");
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(state.snapshot().progress, 0.5);
  torrent.done = true;
  torrent.emit("done");
  assert.equal(state.snapshot().seeding, 1);
});

test("a completed download becomes a seed and still needs unload protection", () => {
  const state = createTransferState();
  const torrent = new FakeTorrent();
  state.track(torrent);
  assert.equal(state.snapshot().downloading, 1);
  assert.equal(state.snapshot().seeding, 0);

  torrent.done = true;
  torrent.progress = 1;
  torrent.emit("done");

  assert.equal(state.snapshot().downloading, 0);
  assert.equal(state.snapshot().seeding, 1);
  assert.equal(hasActiveTransfers(state.snapshot()), true);
});

test("fatal errors and closed torrents stop contributing active transfers", () => {
  const state = createTransferState();
  const failed = new FakeTorrent();
  const closed = new FakeTorrent();
  state.track(failed);
  state.track(closed);

  failed.destroyed = true;
  failed.emit("error", new Error("Storage unavailable"));
  assert.equal(state.snapshot().downloading, 1);
  assert.equal(hasActiveTransfers(state.snapshot()), true);

  // WebTorrent emits close after error; this must not remove another torrent.
  failed.emit("close");
  assert.equal(state.snapshot().downloading, 1);

  closed.destroy();
  assert.equal(state.snapshot().downloading, 0);
  assert.equal(hasActiveTransfers(state.snapshot()), false);
});

test("destroyed torrents are ignored and completed existing torrents count as seeds", () => {
  const state = createTransferState();
  const destroyed = new FakeTorrent();
  destroyed.destroyed = true;
  state.track(destroyed);
  assert.equal(hasActiveTransfers(state.snapshot()), false);
  assert.deepEqual(destroyed.eventNames(), []);

  const existing = new FakeTorrent();
  existing.done = true;
  existing.progress = 1;
  state.track(existing);
  assert.equal(state.snapshot().seeding, 1);
  assert.equal(state.snapshot().downloading, 0);
});

test("clearing activity followed by pending completions cannot create negative counts", () => {
  const state = createTransferState();
  const finishFirst = state.prepare();
  const finishSecond = state.prepare();
  state.track(new FakeTorrent());

  state.clear();
  assert.equal(hasActiveTransfers(state.snapshot()), false);
  finishFirst();
  finishSecond();
  finishFirst();
  state.clear();

  assert.equal(state.snapshot().preparing, 0);
  assert.equal(state.snapshot().downloading, 0);
  assert.equal(state.snapshot().seeding, 0);
  assert.equal(hasActiveTransfers(state.snapshot()), false);
});

test("download links remain available when views unsubscribe and return", () => {
  const state = createTransferState();
  const unsubscribe = state.subscribe(() => {});
  state.addFile("report", "report.txt", "blob:report");
  unsubscribe();
  state.addFile("photo", "photo.png", "blob:photo", "album/photo.png");

  assert.deepEqual(state.snapshot().files, [
    { shareId: "report", name: "report.txt", url: "blob:report" },
    { shareId: "photo", name: "photo.png", url: "blob:photo", path: "album/photo.png" },
  ]);
});

test("completion from before a clear cannot cancel newly preparing work", () => {
  const state = createTransferState();
  const finishPrevious = state.prepare();
  state.clear();
  const finishCurrent = state.prepare();

  finishPrevious();
  finishPrevious();
  assert.equal(state.snapshot().preparing, 1);
  assert.equal(hasActiveTransfers(state.snapshot()), true);

  finishCurrent();
  assert.equal(state.snapshot().preparing, 0);
  assert.equal(hasActiveTransfers(state.snapshot()), false);
});
