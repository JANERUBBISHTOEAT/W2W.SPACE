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

export async function saveTextBackup(id: string, copy: TextBackup, revision: number) {
  await transaction("readwrite", store => {
    const read = store.get(textRevisionKey(id));
    read.onsuccess = () => {
      if (read.result === undefined || read.result < revision) {
        store.delete(`text:${id}`);
        store.put({ ...copy, revision }, textCopyKey(id));
        store.put(revision, textRevisionKey(id));
      }
    };
    return read;
  });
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
export function deleteBackup(kind: Kind, id: string) {
  return transaction("readwrite", store => {
    if (kind === "text") {
      store.delete(textCopyKey(id));
      store.delete(textRevisionKey(id));
    }
    return store.delete(`${kind}:${id}`);
  });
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
export function useBackupAvailability(kind: Kind, id?: string) {
  const [status, setStatus] = useState<{ id: string; value: "available" | "missing" | "error" }>();
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    const read = () => void getBackup(kind,id).then(
      value => { if (!cancelled) setStatus({ id, value: value ? "available" : "missing" }); },
      () => { if (!cancelled) setStatus({ id, value: "error" }); },
    );
    read();
    window.addEventListener("focus", read);
    return () => { cancelled = true; window.removeEventListener("focus", read); };
  }, [kind,id]);
  return status?.id === id ? status?.value : undefined;
}
