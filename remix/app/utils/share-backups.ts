import { useEffect, useState } from "react";
import type { TextLanguage } from "./text-language";

export type TextBackup = { content: string; title?: string; language?: TextLanguage };
export type FileBackup = { name: string; entries: { name: string; path?: string; blob: Blob }[] };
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

export function saveBackup<K extends Kind>(kind: K, id: string, value: Backups[K], isCurrent?: () => boolean) {
  return transaction("readwrite", store => {
    if (isCurrent && !isCurrent()) return;
    return store.put(value, `${kind}:${id}`);
  });
}
export function getBackup<K extends Kind>(kind: K, id: string): Promise<Backups[K] | undefined> {
  return transaction("readonly", store => store.get(`${kind}:${id}`));
}
export function deleteBackup(kind: Kind, id: string) {
  return transaction("readwrite", store => store.delete(`${kind}:${id}`));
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
