import { fileRemovalTag, recordFileRemoval, watchFileRemovals } from "./file-receive-intent";
import { listLocalFiles } from "./files.local";
import type { BrowserTorrent } from "./webtorrent.client";

const transferKey = (hash: string) => `w2w:transfer:${hash}`;
const active = new Map<BrowserTorrent, string>();

// Ordinary list removal invalidates receives, but must not cancel a live seed.
// Permanent deletion has a separate journal tag, shared by every participating tab.
export function ownTransfer(torrent: BrowserTorrent, hash: string, forget: () => Promise<void>) {
  const key = transferKey(hash);
  active.set(torrent, hash);
  const removal = watchFileRemovals(key, () => {
    void forget();
    if (!torrent.destroyed) torrent.destroy();
  });
  void removal.identify(key);
  let release: () => void;
  const closed = new Promise<void>(resolve => { release = resolve; });
  torrent.on("close", () => {
    active.delete(torrent);
    removal.close();
    release();
  });
  if (typeof navigator !== "undefined" && navigator.locks) {
    void navigator.locks.request(key, { mode: "shared" }, () => closed).catch(() => {});
  }
}

// Start watching before the selected file has a known infoHash.
export function watchSeedRemoval() {
  const removal = watchFileRemovals();
  return {
    async allows(hash: string) {
      const key = transferKey(hash);
      await removal.identify(key);
      return removal.allows(key);
    },
    close: removal.close,
  };
}

async function clearPieces(hash: string, names: Set<string>) {
  if (!navigator.storage?.getDirectory) return;
  const root = await navigator.storage.getDirectory();
  // WebTorrent 3 uses the torrent's original name, not its edited sidebar title.
  const prefix = hash.slice(0, 8);
  const otherFiles = listLocalFiles().filter(file => file.shareId !== hash && file.shareId?.startsWith(prefix));
  for (const name of names) {
    if (!name || /[/\\]/.test(name)) continue;
    if (otherFiles.some(file => file.share?.filename === name)) {
      throw new Error("Another file uses the same browser cache. Its copy was kept.");
    }
    try { await root.removeEntry(`${name} - ${prefix}`, { recursive: true }); }
    catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
  }
}

export async function eraseTransfers(hash: string, names: Set<string>) {
  const key = transferKey(hash);
  const tag = await fileRemovalTag(key);
  recordFileRemoval(key, tag);
  for (const [torrent, id] of active) {
    if (hash === id && !torrent.destroyed) torrent.destroy();
  }
  const cleanup = () => clearPieces(hash, names);
  try {
    if (navigator.locks) {
      // Wait for active transfer owners to release their shared locks. A frozen
      // tab must not result in a misleading successful deletion.
      await navigator.locks.request(key, { signal: AbortSignal.timeout(5000) }, cleanup);
    } else await cleanup();
  } catch {
    throw new Error("Could not finish clearing this file. Close its other W2W tabs and try again.");
  }
}
