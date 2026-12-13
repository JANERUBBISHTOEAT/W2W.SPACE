// Each localStorage list is a single value. All read/modify/write paths must
// reload the latest value after obtaining the same origin-wide lock.
export async function withHistoryLock<T>(key: string, change: () => T | Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return await navigator.locks.request(key, change);
  }
  // Older browsers can serialize via an independent IndexedDB write queue.
  // Never put the lock in the backup database: changes may open a transaction there.
  if (typeof indexedDB === "undefined") return change();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("w2w.history-locks.v1", 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("files");
      open.result.createObjectStore("texts");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const name = key.includes("files") ? "files" : "texts";
      const tx = db.transaction(name, "readwrite");
      const store = tx.objectStore(name);
      tx.onabort = () => reject(tx.error ?? Error("History storage unavailable"));
      let done = false;
      const keepAlive = () => {
        if (!done) store.getKey(key).onsuccess = keepAlive;
      };
      store.getKey(key).onsuccess = () => {
        Promise.resolve().then(change).then(resolve, reject).finally(() => { done = true; });
        keepAlive();
      };
    });
  } finally { db.close(); }
}
