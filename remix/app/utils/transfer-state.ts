import type { BrowserTorrent } from "./webtorrent.client";

export interface DownloadControl {
  shareId: string;
  readonly paused: boolean;
  setPaused(paused: boolean): void;
}

export interface DownloadSnapshot {
  shareId: string;
  progress: number;
  paused: boolean;
  setPaused?: DownloadControl["setPaused"];
}

export interface TransferSnapshot {
  downloads: readonly DownloadSnapshot[];
  preparing: number;
  downloading: number;
  seeding: number;
  progress: number;
  files: ReadonlyArray<{ shareId: string; name: string; url: string; path?: string }>;
}

export const EMPTY_TRANSFERS: TransferSnapshot = {
  preparing: 0, downloading: 0, seeding: 0, progress: 0, files: [], downloads: [],
};

// Transfers belong to the browser tab, not to a route. Unsubscribing a view
// must never destroy a torrent or remove its completion handlers.
export function createTransferState(controlFor?: (torrent: BrowserTorrent) => DownloadControl | undefined) {
  let snapshot = EMPTY_TRANSFERS;
  const preparing = new Set<object>();
  const torrents = new Set<BrowserTorrent>();
  const listeners = new Set<() => void>();
  let files: TransferSnapshot["files"] = [];
  const publish = () => {
    const active = [...torrents].filter((torrent) => !torrent.destroyed);
    let total = 0;
    const downloads = active.filter(torrent => !torrent.done).map(torrent => {
      const control = controlFor?.(torrent);
      const fraction = torrent.progress;
      const progress = Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : 0;
      total += progress;
      return {
        shareId: control?.shareId ?? torrent.infoHash,
        progress: Math.floor(progress * 100),
        paused: control?.paused ?? false,
        setPaused: control?.setPaused,
      };
    });
    const next = {
      downloads,
      preparing: preparing.size,
      downloading: downloads.length,
      seeding: active.length - downloads.length,
      progress: downloads.length ? Math.floor(total / downloads.length * 100) / 100 : 0,
      files,
    };
    if (snapshot.preparing === next.preparing && snapshot.downloading === next.downloading &&
      snapshot.seeding === next.seeding && snapshot.progress === next.progress && snapshot.files === next.files &&
      downloads.every((download, index) => {
        const previous = snapshot.downloads[index];
        return previous.shareId === download.shareId && previous.progress === download.progress &&
          previous.paused === download.paused && previous.setPaused === download.setPaused;
      })) return;
    snapshot = next;
    listeners.forEach((listener) => listener());
  };
  // WebTorrent computes progress by walking pieces. Coalesce bursts across
  // torrents but publish ready, done and removal immediately.
  let lastProgress = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flushProgress = () => {
    timer = undefined;
    lastProgress = Date.now();
    publish();
  };
  const progress = () => {
    const remaining = 150 - (Date.now() - lastProgress);
    if (remaining <= 0) {
      clearTimeout(timer);
      flushProgress();
    } else if (!timer) timer = setTimeout(flushProgress, remaining);
  };
  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      lastProgress = 0;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    prepare() {
      const operation = {};
      preparing.add(operation);
      publish();
      let finished = false;
      return () => {
        if (finished) return;
        finished = true;
        preparing.delete(operation);
        publish();
      };
    },
    track(torrent: BrowserTorrent) {
      if (torrents.has(torrent) || torrent.destroyed) return;
      torrents.add(torrent);
      const remove = () => { torrents.delete(torrent); publish(); };
      torrent.on("ready", publish);
      torrent.on("done", publish);
      torrent.on("download", progress);
      torrent.on("close", remove);
      torrent.on("error", remove);
      publish();
    },
    addFile(shareId: string, name: string, url: string, path?: string) {
      files = [...files, { shareId, name, url, ...(path ? { path } : {}) }];
      publish();
    },
    removeFiles(shareId: string) {
      const removed = files.filter(file => file.shareId === shareId);
      if (!removed.length) return;
      files = files.filter(file => file.shareId !== shareId);
      for (const file of removed) URL.revokeObjectURL(file.url);
      publish();
    },
    refresh: publish,
    clear() {
      clearTimeout(timer);
      timer = undefined;
      torrents.clear();
      preparing.clear();
      publish();
    },
  };
}

// A summary of several transfers must never pause a guessed target. A file
// route stays scoped to that file even after its download completes.
export function currentDownload(snapshot: TransferSnapshot, fileId?: string) {
  if (fileId) return snapshot.downloads.find(download => download.shareId === fileId);
  return snapshot.downloads.length === 1 ? snapshot.downloads[0] : undefined;
}

export function hasActiveTransfers(snapshot: TransferSnapshot) {
  return snapshot.preparing + snapshot.downloading + snapshot.seeding > 0;
}
