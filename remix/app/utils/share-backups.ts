import { useEffect, useState } from "react";
import type { FileBackup } from "./file-backup";
import type { TextLanguage } from "./text-language";
import { withHistoryLock } from "./history-lock";
import { LOCAL_TEXTS_KEY, textHistoryWriter, type TextSummary } from "./texts.local";

export { filesFromBackup, type FileBackup } from "./file-backup";
export type TextBackup = { content: string; revision?: number; title?: string; language?: TextLanguage };
type Backups = { text: TextBackup; file: FileBackup };
type Kind = keyof Backups;

async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | undefined, historyKey?: string): Promise<T | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("w2w.share-backups.v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("copies");
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(request.error ?? Error("Browser storage unavailable"));
  });
  try {
    const start = () => new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction("copies", mode);
      const request = run(tx.objectStore("copies"));
      tx.oncomplete = () => resolve(request?.result);
      tx.onabort = tx.onerror = () => reject(tx.error ?? Error("Browser storage unavailable"));
    });
    // Open first so a suspended tab cannot block another tab from deleting.
    return await (historyKey ? withHistoryLock(historyKey, start) : start());
  } finally { db.close(); }
}

export function saveBackup(kind: "file", id: string, value: FileBackup, isCurrent: () => boolean) {
  return transaction("readwrite", store => {
    if (!isCurrent()) return;
    return store.put(value, `${kind}:${id}`);
  });
}

// Keep the current copy separate from the unconditional writes made by tabs
// still running an older build. Its small revision key avoids cloning the
// previous document just to decide whether a delayed snapshot is stale.
const textCopyKey = (id: string) => `text-copy:${id}`;
const textRevisionKey = (id: string) => `text-revision:${id}`;

// IndexedDB emits no cross-tab event when a write commits. The channel carries
// only the document ID; listeners still check the database for current state.
const textBackupChange = "w2w:text-backup-changed";
let textChannel: BroadcastChannel | undefined;
function textBackupChannel() {
  try {
    if (typeof BroadcastChannel !== "undefined") textChannel ??= new BroadcastChannel(textBackupChange);
  } catch { /* The same-tab event and focus refresh remain available. */ }
  return textChannel;
}
function notifyTextBackup(id: string) {
  window.dispatchEvent(new CustomEvent(textBackupChange, { detail: id }));
  try { textBackupChannel()?.postMessage(id); }
  catch { /* Notification failures cannot roll back a committed backup. */ }
}

// A restored text always has a new ID. Keep only the revision watermark after
// removal so an older tab cannot roll back the history or resurrect erased bytes.
// Infinity is above every server revision, including for older revision-aware tabs.
const erasedRevision = Number.POSITIVE_INFINITY;

export async function saveTextBackup(id: string, copy: TextBackup, revision: number, summary?: TextSummary) {
  let changed = false;
  await transaction("readwrite", store => {
    const read = store.get(textRevisionKey(id));
    const existing = store.getKey(textCopyKey(id));
    existing.onsuccess = () => {
      if (read.result > revision) return;
      // Ordinary removal permits a writeback of the latest revision only.
      if (read.result !== revision || existing.result === undefined) {
        store.delete(`text:${id}`);
        store.put({ ...copy, revision }, textCopyKey(id));
        store.put(revision, textRevisionKey(id));
        changed = true;
      }
      if (summary) {
        try { textHistoryWriter.remember(summary); }
        catch { /* A full history must not abort the backup. */ }
      }
    };
    return read;
  }, LOCAL_TEXTS_KEY);
  if (changed) notifyTextBackup(id);
}

// Ignore unversioned legacy writes once a revision or deletion marker exists.
function readTextCopy(store: IDBObjectStore, id: string, found: (copy: TextBackup) => void) {
  const revision = store.get(textRevisionKey(id));
  revision.onsuccess = () => {
    if (revision.result === erasedRevision) return;
    const current = store.get(revision.result === undefined ? `text:${id}` : textCopyKey(id));
    current.onsuccess = () => { if (current.result !== undefined) found(current.result); };
  };
  return revision;
}

export async function getBackup<K extends Kind>(kind: K, id: string): Promise<Backups[K] | undefined> {
  if (kind === "file") return transaction("readonly", store => store.get(`file:${id}`));
  let copy: TextBackup | undefined;
  await transaction("readonly", store => readTextCopy(store, id, current => { copy = current; }));
  return copy as Backups[K] | undefined;
}

function removeTextBackup(store: IDBObjectStore, id: string, permanent: boolean) {
  store.delete(textCopyKey(id));
  if (permanent) store.put(erasedRevision, textRevisionKey(id));
  return store.delete(`text:${id}`);
}

export async function moveRestoredTextBackup(sourceId: string, restored: TextSummary, copy: TextBackup) {
  const { id: restoredId, revision = 0 } = restored;
  const result: { outcome: "missing" | "updated" | "moved" } = { outcome: "missing" };
  await transaction("readwrite", store => readTextCopy(store, sourceId, current => {
    // A different confirmed revision may have arrived while publishing.
    if (current.revision !== copy.revision || current.content !== copy.content ||
        current.title !== copy.title || current.language !== copy.language) {
      result.outcome = "updated";
      return;
    }
    store.put({ ...copy, revision }, textCopyKey(restoredId));
    const saved = store.put(revision, textRevisionKey(restoredId));
    saved.onsuccess = () => {
      try { textHistoryWriter.remember(restored, sourceId); }
      catch { store.transaction.abort(); return; }
      removeTextBackup(store, sourceId, false);
      result.outcome = "moved";
    };
  }), LOCAL_TEXTS_KEY);
  if (result.outcome === "moved") {
    notifyTextBackup(sourceId);
    notifyTextBackup(restoredId);
  }
  return result.outcome;
}

export async function deleteTextBackup(id: string, removal: "permanent" | "from-list") {
  await transaction("readwrite", store => {
    const deleted = removeTextBackup(store, id, removal === "permanent");
    deleted.onsuccess = () => {
      try { textHistoryWriter.forget(id); }
      catch { store.transaction.abort(); }
    };
    return deleted;
  }, LOCAL_TEXTS_KEY);
  notifyTextBackup(id);
}
/** Undo must not replace a backup that another tab has already recreated. */
export function restoreFileBackupIfMissing(id: string, backup: FileBackup, isCurrent?: () => boolean) {
  return transaction("readwrite", store => {
    const key = `file:${id}`;
    const existing = store.getKey(key);
    existing.onsuccess = () => {
      if (existing.result === undefined && (!isCurrent || isCurrent())) store.add(backup, key);
    };
    return existing;
  });
}
// Check history after this transaction reaches the head of the write queue.
export function deleteRetiredFileBackup(id: string, isRetired: () => boolean) {
  return transaction("readwrite", store => {
    const key = `file:${id}`;
    const existing = store.getKey(key);
    existing.onsuccess = () => {
      if (existing.result !== undefined && isRetired()) store.delete(key);
    };
    return existing;
  });
}
// Queue the read and delete together, and remove history once this transaction
// has its place in the IndexedDB write queue. A stale receive in another tab
// must either write before this delete or see the missing local record.
export function takeFileBackup(id: string, removeHistory: () => void): Promise<FileBackup | undefined> {
  return transaction("readwrite", store => {
    const key = `file:${id}`;
    const previous = store.get(key);
    removeHistory();
    store.delete(key);
    return previous;
  });
}
async function hasBackup(kind: Kind, id: string) {
  if (kind === "file") return (await transaction("readonly", store => store.getKey(`file:${id}`))) !== undefined;
  let found = false;
  await transaction("readonly", store => {
    const revision = store.get(textRevisionKey(id));
    revision.onsuccess = () => {
      if (revision.result === erasedRevision) return;
      const key = store.getKey(revision.result === undefined ? `text:${id}` : textCopyKey(id));
      key.onsuccess = () => { found = key.result !== undefined; };
    };
    return revision;
  });
  return found;
}

export function useBackupAvailability(kind: Kind, id?: string) {
  const [status, setStatus] = useState<{ id: string; value: "available" | "missing" | "error" }>();
  useEffect(() => {
    if (!id) return;
    let generation = 0;
    const read = () => {
      const attempt = ++generation;
      void hasBackup(kind, id).then(
        exists => { if (attempt === generation) setStatus({ id, value: exists ? "available" : "missing" }); },
        () => { if (attempt === generation) setStatus({ id, value: "error" }); },
      );
    };
    const local = (event: Event) => { if ((event as CustomEvent).detail === id) read(); };
    const remote = (event: MessageEvent) => { if (event.data === id) read(); };
    const channel = kind === "text" ? textBackupChannel() : undefined;
    if (kind === "text") window.addEventListener(textBackupChange, local);
    channel?.addEventListener("message", remote);
    window.addEventListener("focus", read);
    read();
    return () => {
      generation++;
      window.removeEventListener(textBackupChange, local);
      channel?.removeEventListener("message", remote);
      window.removeEventListener("focus", read);
    };
  }, [kind,id]);
  return status?.id === id ? status?.value : undefined;
}
