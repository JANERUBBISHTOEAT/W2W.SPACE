import assert from "node:assert/strict";
import { randomUUID, webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { build } from "esbuild";

const compiled = await build({
  entryPoints: [fileURLToPath(new URL("../app/utils/files.local.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "browser",
  plugins: [{
    name: "store-only-react-boundary",
    setup(build) {
      build.onResolve({ filter: /^(react|sonner)$/ }, ({ path }) => ({ path, namespace: "boundary" }));
      build.onLoad({ filter: /.*/, namespace: "boundary" }, ({ path }) => ({
        contents: path === "react"
          ? "export const useEffect = () => {}; export const useRef = () => ({}); export const useState = () => {};"
          : "export const toast = { error: (message) => globalThis.notifications.push(message) };",
      }));
    },
  }],
});

function browser(records = new Map(), clock = Date) {
  const notifications = [];
  const module = { exports: {} };
  const window = new EventTarget();
  const storage = {
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
  };
  runInNewContext(compiled.outputFiles[0].text, {
    module, exports: module.exports,
    window,
    localStorage: storage,
    crypto: { randomUUID, subtle: webcrypto.subtle }, TextEncoder,
    Event, notifications, Date: clock,
  });
  return { store: module.exports, records, storage, notifications, window };
}

const share = {
  id: "a".repeat(40),
  filename: "original.txt",
  type: "text/plain",
  size: 42,
  magnet: `magnet:?xt=urn:btih:${"a".repeat(40)}`,
  token: "123456",
  lastAccessedAt: "2026-11-06T00:00:00.000Z",
};

test("drafts have a stable local URL before a share or token exists", async () => {
  const { store } = browser();
  const draft = await store.createLocalFile();
  assert.match(draft.id, /^[a-f0-9-]{36}$/);
  assert.equal(draft.shareId, undefined);
  assert.equal(draft.share, undefined);
  const bound = await store.rememberShare(share, "seed", draft.id);
  assert.equal(bound.id, draft.id);
  assert.equal(bound.shareId, share.id);
  assert.equal(store.getLocalFile(share.id).id, draft.id);
  assert.equal(store.getLocalFile(share.id.toUpperCase()).id, draft.id);
  assert.equal(store.listLocalFiles().length, 1);
});

test("pasted files are consumed once by their own draft in the originating tab", async () => {
  const first = browser();
  const second = browser(first.records);
  const firstFile = new File(["first payload"], "first.txt");
  const secondFile = new File(["second payload"], "second.txt");
  const firstDraft = await first.store.createPastedFile(firstFile);
  const secondDraft = await second.store.createPastedFile(secondFile);

  assert.equal(second.store.getLocalFile(firstDraft.id).displayName, firstFile.name);
  assert.equal(second.store.takePastedFile(firstDraft.id), undefined);
  assert.equal(first.store.takePastedFile(secondDraft.id), undefined);
  assert.equal(first.store.takePastedFile(firstDraft.id), firstFile);
  assert.equal(second.store.takePastedFile(secondDraft.id), secondFile);
  assert.equal(first.store.takePastedFile(firstDraft.id), undefined);
});

test("personal metadata is isolated across browsers and deletion leaves the shared record intact", async () => {
  const first = browser().store;
  const second = browser().store;
  const a = await first.rememberShare(share);
  const b = await second.rememberShare(share);
  await first.putLocalFile({ ...a, displayName: "My name", notes: "Private note", favorite: true });
  await first.rememberShare({ ...share, lastAccessedAt: "2026-11-07T00:00:00.000Z" });
  assert.equal(first.getLocalFile(a.id).notes, "Private note");
  assert.equal(first.getLocalFile(a.id).displayName, "My name");
  assert.equal(first.getLocalFile(a.id).favorite, true);
  assert.equal(second.getLocalFile(b.id).notes, "");
  assert.equal(second.getLocalFile(b.id).displayName, "original.txt");
  await first.removeLocalFile(a.id);
  assert.equal(first.listLocalFiles().length, 0);
  assert.equal(second.listLocalFiles().length, 1);
  assert.equal(share.filename, "original.txt");
  assert.equal("notes" in share, false);
});

test("repeated publication reuses personal metadata and removes only the duplicate draft", async () => {
  const { store } = browser();
  const original = await store.rememberShare(share);
  await store.putLocalFile({ ...original, notes: "Keep me", favorite: true });
  const draft = await store.createLocalFile();
  const duplicate = await store.rememberShare(share, "seed", draft.id);
  assert.equal(duplicate.id, original.id);
  assert.equal(duplicate.notes, "Keep me");
  assert.equal(duplicate.favorite, true);
  assert.equal(store.listLocalFiles().length, 1);
});

test("storage failure is visible and never reported as a saved record", async () => {
  const { store, storage, notifications } = browser();
  storage.setItem = () => { throw new Error("Quota exceeded"); };
  await assert.rejects(store.createLocalFile(), /could not save your file history/);
  assert.equal(notifications.length, 1);
  assert.equal(store.listLocalFiles().length, 0);
});


test("backup writeback restores only a missing entry and never overwrites current personal metadata", async () => {
  const { store } = browser();
  const saved = await store.rememberShare(share, "receive");
  const other = await store.createLocalFile({ displayName: "another-file.txt", notes: "unrelated" });
  await store.removeLocalFile(saved.id);
  assert.equal((await store.keepBackedUpFileInList(saved)).id, saved.id);
  assert.equal(store.getLocalFile(other.id).notes, "unrelated");
  await store.putLocalFile({ ...saved, displayName: "recent rename", notes: "recent notes", favorite: true });
  assert.equal((await store.keepBackedUpFileInList(saved)).displayName, "recent rename");
  assert.equal(store.getLocalFile(share.id).notes, "recent notes");
  assert.equal(store.getLocalFile(share.id).favorite, true);
  assert.equal(store.listLocalFiles().length, 2);
});

test("a batch refresh writes only changed shares once and preserves local edits and removals", async () => {
  const { store, storage } = browser();
  const second = { ...share, id: "b".repeat(40) };
  const removed = { ...share, id: "c".repeat(40) };
  const local = await store.rememberShare(share);
  await store.rememberShare(second);
  await store.removeLocalFile((await store.rememberShare(removed)).id);
  await store.putLocalFile({ ...local, notes: "written during refresh", favorite: true });
  const set = storage.setItem;
  let writes = 0;
  storage.setItem = (...args) => { writes++; return set(...args); };
  const refreshed = { ...share, lastAccessedAt: "2026-12-01T00:00:00.000Z" };
  const atRequest = new Map(store.listLocalFiles().map(file => [file.shareId, file]));
  const results = new Map([[share.id, refreshed], [second.id, null], [removed.id, removed]]);
  await store.refreshLocalFileShares(results, atRequest);
  await store.refreshLocalFileShares(results, atRequest);
  assert.equal(writes, 1);
  assert.equal(store.getLocalFile(share.id).favorite, true);
  assert.equal(store.getLocalFile(share.id).notes, "written during refresh");
  assert.equal(store.getLocalFile(share.id).share.lastAccessedAt, refreshed.lastAccessedAt);
  assert.equal(store.getLocalFile(second.id).status, "expired");
  assert.equal(store.getLocalFile(removed.id), undefined);
});

test("late publication cannot rebind or remove a draft already published by another tab", async () => {
  for (const alreadyKnown of [false, true]) {
    const first = browser();
    const second = browser(first.records);
    const other = { ...share, id: "b".repeat(40), filename: "other.txt" };
    const existing = alreadyKnown ? await first.store.rememberShare(other) : undefined;
    const draft = await first.store.createLocalFile({ displayName: "Custom title", notes: "private", favorite: true });
    await first.store.completeFilePublication(share, draft.id, { notes: "newer notes" });
    const later = await second.store.completeFilePublication(other, draft.id, { displayName: "stale title", notes: "stale" });
    assert.equal(first.store.listLocalFiles().length, 2);
    assert.equal(first.store.getLocalFile(draft.id).shareId, share.id);
    assert.equal(first.store.getLocalFile(draft.id).displayName, "Custom title");
    assert.equal(first.store.getLocalFile(draft.id).notes, "newer notes");
    assert.equal(first.store.getLocalFile(draft.id).favorite, true);
    assert.notEqual(later.id, draft.id);
    if (existing) assert.equal(later.id, existing.id);
    assert.equal(later.displayName, other.filename);
    assert.equal(later.notes, "");
  }
});

test("late status responses cannot expire or replace a restored canonical share", async () => {
  const { store } = browser();
  const first = await store.rememberShare(share);
  const snapshot = new Map([[share.id, first]]);
  const restored = { ...share, token: "58", lastAccessedAt: "2026-12-05T11:00:00.000Z" };
  await store.rememberShare(restored);
  for (const stale of [null, share]) {
    await store.refreshLocalFileShares(new Map([[share.id, stale]]), snapshot);
    assert.equal(store.getLocalFile(share.id).status, undefined);
    assert.equal(store.getLocalFile(share.id).share.token, "58");
  }
});

test("concurrent field updates preserve other fields and do not recreate a removed entry", async () => {
  const first = browser();
  const second = browser(first.records);
  const file = await first.store.rememberShare(share);
  await Promise.all([
    first.store.updateFileDetails(file.id, { displayName: "New title" }),
    second.store.updateFileDetails(file.id, { notes: "New notes" }),
  ]);
  assert.equal(first.store.getLocalFile(file.id).displayName, "New title");
  assert.equal(first.store.getLocalFile(file.id).notes, "New notes");
  await first.store.removeLocalFile(file.id);
  await assert.rejects(second.store.updateFileDetails(file.id, { notes: "" }), /removed/);
  assert.equal(second.store.listLocalFiles().length, 0);
});

test("Undo after reopening a removed canonical share preserves its new UUID and metadata", async () => {
  const { store } = browser();
  const removed = await store.rememberShare(share);
  await store.removeLocalFile(removed.id);
  const reopened = await store.rememberShare(share);
  await store.updateFileDetails(reopened.id, { favorite: true, notes: "After reopening" });
  const restored = await store.keepBackedUpFileInList(removed);
  assert.equal(restored.id, reopened.id);
  assert.equal(restored.favorite, true);
  assert.equal(restored.notes, "After reopening");
  assert.equal(store.listLocalFiles().length, 1);
});

test("a late receive cannot claim a file another tab added and removed while its token was unresolved", async () => {
  const first = browser();
  const second = browser(first.records);
  const cold = first.store.beginFileReceive();
  const entry = await second.store.rememberShare(share);
  const existing = first.store.beginFileReceive(share.id);
  (await second.store.prepareLocalFileRemoval(entry))();
  const retry = first.store.beginFileReceive(share.id);
  await Promise.all([cold.identify(share.id), existing.identify(share.id), retry.identify(share.id)]);
  assert.equal(cold.allows(share.id), false);
  assert.equal(existing.allows(share.id), false);
  assert.equal(retry.allows(share.id), true);
  assert.ok(![...first.records.values()].some(value => value.includes(share.id)), "deletion stores no usable share link");
  await second.store.keepBackedUpFileInList(entry);
  assert.equal(cold.allows(share.id), false);
  assert.equal(existing.allows(share.id), false, "Undo with the same UUID does not resume the old receive");
  assert.equal(retry.allows(share.id), true);
  for (const intent of [cold, existing, retry]) intent.close();
});

test("a profile without writable history can receive, and a failed deletion-journal write still cancels the local operation", async () => {
  const { store, storage } = browser();
  const cold = store.beginFileReceive();
  const write = storage.setItem;
  storage.setItem = (key, value) => {
    if (key !== store.LOCAL_FILES_KEY) throw new Error("Quota exceeded");
    write(key, value);
  };
  for (const id of ["b".repeat(40), share.id]) {
    const entry = await store.rememberShare({ ...share, id });
    (await store.prepareLocalFileRemoval(entry))();
  }
  await cold.identify(share.id);
  assert.equal(cold.allows(share.id), false);
  assert.equal(cold.changed(), true);
  storage.setItem = () => { throw new Error("Storage unavailable"); };
  const next = store.beginFileReceive(share.id);
  await next.identify(share.id);
  assert.equal(next.allows(share.id), true);
  cold.close();
  next.close();
});

test("clearing the deletion journal invalidates an outstanding lookup without blocking the next receive", async () => {
  const profile = browser();
  const entry = await profile.store.rememberShare(share);
  (await profile.store.prepareLocalFileRemoval(entry))();
  const old = profile.store.beginFileReceive();
  profile.records.clear();
  const change = new Event("storage");
  Object.defineProperty(change, "key", { value: null });
  profile.window.dispatchEvent(change);
  const next = profile.store.beginFileReceive();
  await Promise.all([old.identify(share.id), next.identify(share.id)]);
  assert.equal(old.allows(share.id), false);
  assert.equal(next.allows(share.id), true);
  old.close();
  next.close();
});

// The previous release wrote the filtered list to this key when deleting.
// Deliver events separately so the tests can resume a tab with events queued.
function legacyWrite(profile, rows) {
  const key = "w2w.files.v1";
  const oldValue = profile.storage.getItem(key);
  const newValue = JSON.stringify(rows);
  profile.storage.setItem(key, newValue);
  return () => {
    const event = new Event("storage");
    Object.assign(event, { key, oldValue, newValue });
    profile.window.dispatchEvent(event);
  };
}

function legacyRow(createdAt) {
  return { id: randomUUID(), shareId: share.id, share, createdAt,
    displayName: share.filename, notes: "", favorite: false, direction: "receive" };
}

test("an old tab's queued add and removal cancel a cold receive but spare its later retry and other files", async () => {
  let now = Date.now();
  const profile = browser(new Map(), class extends Date { static now() { return now; } });
  const cold = profile.store.beginFileReceive();
  const other = profile.store.beginFileReceive();
  const record = legacyRow(new Date(++now).toISOString());
  const add = legacyWrite(profile, [record]);
  const remove = legacyWrite(profile, []);
  now++;
  const retry = profile.store.beginFileReceive();
  add();
  remove();
  for (const intent of [cold, retry]) await intent.identify(share.id);
  const otherId = "b".repeat(40);
  await other.identify(otherId);
  assert.equal(cold.allows(share.id), false);
  assert.equal(retry.allows(share.id), true);
  assert.equal(other.allows(otherId), true);
  for (const intent of [cold, retry, other]) intent.close();
});

test("an observed legacy UUID guards its receive, including when the old row was restored with its original date", async () => {
  const profile = browser();
  const cold = profile.store.beginFileReceive(share.id);
  const record = legacyRow("2019-01-01T00:00:00Z");
  legacyWrite(profile, [record])();
  assert.equal(cold.allows(share.id), true);
  const remove = legacyWrite(profile, []);
  const replacement = await profile.store.rememberShare(share);
  const retry = profile.store.beginFileReceive(share.id);
  assert.notEqual(replacement.id, record.id);
  remove();
  await Promise.all([cold.identify(share.id), retry.identify(share.id)]);
  assert.equal(cold.allows(share.id), false);
  assert.equal(retry.allows(share.id), true);
  cold.close();
  retry.close();
});

test("ambiguous old removal dates cancel a pending receive once and allow explicit retry", async () => {
  const now = Date.now();
  for (const createdAt of [new Date(now).toISOString(), undefined, "not a date", "03/04/2020"]) {
    const profile = browser(new Map(), class extends Date { static now() { return now; } });
    const request = profile.store.beginFileReceive();
    const row = legacyRow(createdAt);
    const add = legacyWrite(profile, [row]);
    const remove = legacyWrite(profile, []);
    const sameTick = profile.store.beginFileReceive();
    add();
    remove();
    const retry = profile.store.beginFileReceive();
    await Promise.all([request, sameTick, retry].map(intent => intent.identify(share.id)));
    assert.equal(request.allows(share.id), false);
    assert.equal(sameTick.allows(share.id), false);
    assert.equal(retry.allows(share.id), true);
    request.close();
    sameTick.close();
    retry.close();
  }
});

for (const { scenario, createdOffsetMs, sameId, clockRollback, acceptOriginal } of [
  { scenario: "Undo restores a record first created after the receive started", createdOffsetMs: 1, sameId: true, acceptOriginal: false },
  { scenario: "Undo restores a record created in the receive's starting millisecond", createdOffsetMs: 0, sameId: true, acceptOriginal: true },
  { scenario: "Undo restores a record with an earlier creation date", createdOffsetMs: -1, sameId: true, acceptOriginal: true },
  { scenario: "Undo restores a record without a usable timestamp", sameId: true, acceptOriginal: true },
  { scenario: "a retry reads the restored UUID after a clock rollback", createdOffsetMs: 1, sameId: true, clockRollback: true, acceptOriginal: false },
  { scenario: "reopening the share creates a replacement UUID", createdOffsetMs: 1, sameId: false, acceptOriginal: false },
]) test(`queued legacy file events when ${scenario}`, async () => {
  const start = Date.parse("2026-11-06T12:00:00.000Z");
  let now = start;
  const profile = browser(new Map(), class extends Date { static now() { return now; } });
  const { store } = profile;
  const cold = store.beginFileReceive();
  let cancellations = 0;
  const knownShare = store.beginFileReceive(share.id, () => { cancellations++; });
  const other = store.beginFileReceive();
  const otherId = "b".repeat(40);

  now += 10;
  const createdAt = createdOffsetMs === undefined ? "invalid" : new Date(start + createdOffsetMs).toISOString();
  const row = legacyRow(createdAt);
  const add = legacyWrite(profile, [row]);
  const remove = legacyWrite(profile, []);
  const whileMissing = store.beginFileReceive(share.id);
  const current = sameId ? row : legacyRow(new Date(++now).toISOString());
  const restore = legacyWrite(profile, [current]);
  if (clockRollback) now = start - 1;
  const afterRestore = store.beginFileReceive(share.id);

  // The tab resumes with the final history already on disk. The storage
  // events themselves still contain the original UUID and arrive in order.
  add();
  remove();
  restore();
  for (const intent of [cold, knownShare, whileMissing, afterRestore]) await intent.identify(share.id);
  await other.identify(otherId);
  assert.equal(cold.allows(share.id), acceptOriginal, "short-code lookup already pending before the writes");
  assert.equal(knownShare.allows(share.id), acceptOriginal, "pending receive for the known share ID");
  assert.equal(cancellations, acceptOriginal ? 0 : 1, "notify an active receive only when its deletion is established");
  assert.equal(whileMissing.allows(share.id), true, "explicit receive after deletion but before restore");
  assert.equal(afterRestore.allows(share.id), true, "explicit receive after restore");
  assert.equal(other.allows(otherId), true, "short code resolving to an unrelated share");
  for (const intent of [cold, knownShare, whileMissing, afterRestore, other]) intent.close();
});
