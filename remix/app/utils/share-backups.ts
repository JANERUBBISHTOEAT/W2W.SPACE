import { useEffect, useState } from "react";
import type { TextLanguage } from "./text-language";

export type TextBackup = { content: string; title?: string; language?: TextLanguage };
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

async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("w2w.share-backups.v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("copies");
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(request.error ?? Error("Browser storage unavailable"));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("copies", mode);
      const request = run(tx.objectStore("copies"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = tx.onerror = () => reject(tx.error ?? Error("Browser storage unavailable"));
    });
  } finally { db.close(); }
}

export function saveBackup<K extends Kind>(kind: K, id: string, value: Backups[K]) {
  return transaction("readwrite", store => store.put(value, `${kind}:${id}`));
}
export function getBackup<K extends Kind>(kind: K, id: string): Promise<Backups[K] | undefined> {
  return transaction("readonly", store => store.get(`${kind}:${id}`));
}
export function deleteBackup(kind: Kind, id: string) {
  return transaction("readwrite", store => store.delete(`${kind}:${id}`));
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
