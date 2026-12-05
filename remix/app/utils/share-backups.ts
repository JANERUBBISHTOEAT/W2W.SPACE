import { useEffect, useState } from "react";
import type { TextLanguage } from "./text-language";

export type TextBackup = { content: string; revision?: number; title?: string; language?: TextLanguage };
export type FileBackup = { name: string; torrentFile?: Uint8Array; entries: { name: string; path?: string; blob: Blob }[] };

export function filesFromBackup(copy: FileBackup): File[] {
  return copy.entries.map(({ name, path, blob }) => {
    const file = new File([blob], name, { type: blob.type });
    // WebTorrent paths include the torrent root. create-torrent removes that
    // common root itself when rebuilding older backups without metainfo.
    if (copy.entries.length > 1) {
      const prefix = `${copy.name}/`;
      const fullPath = path?.startsWith(prefix) ? path : prefix + (path || name);
      Object.defineProperty(file, "fullPath", { value: fullPath });
    }
    return file;
  });
}
type Backups = { text: TextBackup; file: FileBackup };
type Kind = keyof Backups;

async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | undefined): Promise<T | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("w2w.share-backups.v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("copies");
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(request.error ?? Error("Browser storage unavailable"));
  });
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction("copies", mode);
      const request = run(tx.objectStore("copies"));
      tx.oncomplete = () => resolve(request?.result);
      tx.onabort = tx.onerror = () => reject(tx.error ?? Error("Browser storage unavailable"));
    });
  } finally { db.close(); }
}

export function saveBackup(kind: "file", id: string, value: FileBackup, isCurrent?: () => boolean) {
  return transaction("readwrite", store => {
    if (isCurrent && !isCurrent()) return;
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

export async function saveTextBackup(id: string, copy: TextBackup, revision: number) {
  let changed = false;
  await transaction("readwrite", store => {
    const read = store.get(textRevisionKey(id));
    read.onsuccess = () => {
      if (read.result === undefined || read.result < revision) {
        store.delete(`text:${id}`);
        store.put({ ...copy, revision }, textCopyKey(id));
        store.put(revision, textRevisionKey(id));
        changed = true;
      }
    };
    return read;
  });
  if (changed) notifyTextBackup(id);
}
export async function getBackup<K extends Kind>(kind: K, id: string): Promise<Backups[K] | undefined> {
  if (kind === "file") return transaction("readonly", store => store.get(`file:${id}`));
  let copy: Backups[K] | undefined;
  await transaction("readonly", store => {
    const current = store.get(textCopyKey(id));
    current.onsuccess = () => {
      if (current.result !== undefined) copy = current.result;
      else {
        const legacy = store.get(`text:${id}`);
        legacy.onsuccess = () => { copy = legacy.result; };
      }
    };
    return current;
  });
  return copy;
}

function removeTextBackup(store: IDBObjectStore, id: string) {
  store.delete(textCopyKey(id));
  store.delete(textRevisionKey(id));
  return store.delete(`text:${id}`);
}

export async function moveRestoredTextBackup(sourceId: string, restoredId: string, copy: TextBackup, revision: number, updateHistory: () => void) {
  let moved = false;
  await transaction("readwrite", store => {
    // A deletion in another tab and this handoff share the same IndexedDB write queue.
    const current = store.getKey(textCopyKey(sourceId));
    const legacy = store.getKey(`text:${sourceId}`);
    legacy.onsuccess = () => {
      if (current.result === undefined && legacy.result === undefined) return;
      store.put({ ...copy, revision }, textCopyKey(restoredId));
      const saved = store.put(revision, textRevisionKey(restoredId));
      saved.onsuccess = () => {
        try { updateHistory(); }
        catch { store.transaction.abort(); return; }
        removeTextBackup(store, sourceId);
        moved = true;
      };
    };
    return legacy;
  });
  if (moved) {
    notifyTextBackup(sourceId);
    notifyTextBackup(restoredId);
  }
  return moved;
}

export async function deleteBackup(kind: Kind, id: string) {
  await transaction("readwrite", store => kind === "text" ? removeTextBackup(store, id) : store.delete(`file:${id}`));
  if (kind === "text") notifyTextBackup(id);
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
  let legacy: IDBRequest<IDBValidKey | undefined> | undefined;
  const current = await transaction("readonly", store => {
    if (kind === "file") return store.getKey(`file:${id}`);
    legacy = store.getKey(`text:${id}`);
    return store.getKey(textCopyKey(id));
  });
  return current !== undefined || legacy?.result !== undefined;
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
