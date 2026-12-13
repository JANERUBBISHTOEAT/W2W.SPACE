import { toast, type ToastT } from "sonner";
import { verifySeed } from "./verify-seed.client";
import { seedStore } from "./seed-store.client";
import { ownTransfer, watchSeedRemoval } from "./transfer-cleanup.client";
import { prettyBytes } from "./functions";
import { createTransferState, type DownloadControl } from "./transfer-state";
import { createDownloadControl } from "./download-control.client";
import { normalizeMagnet } from "./infohash";
import { beginFileReceive, getLocalFile } from "./files.local";
import { getBackup, saveBackup, type FileBackup } from "./share-backups";

// @types/webtorrent describes the pre-v2 callback API. Keep the current browser
// Promise-based file API explicit at this boundary instead of using `any`.
export interface BrowserTorrentFile {
  readonly name: string;
  readonly path?: string;
  readonly type?: string;
  stream(): ReadableStream<Uint8Array<ArrayBuffer>>;
}

export interface BrowserTorrent {
  readonly infoHash: string;
  readonly magnetURI: string;
  readonly torrentFile?: Uint8Array;
  readonly name: string;
  readonly length: number;
  readonly progress: number;
  readonly downloadSpeed: number;
  readonly uploadSpeed: number;
  readonly numPeers: number;
  readonly ready: boolean;
  readonly done: boolean;
  readonly destroyed?: boolean;
  readonly files: BrowserTorrentFile[];
  on(event: "ready" | "done" | "close" | "error" | "download", listener: () => void): this;
  on(event: "download" | "upload", listener: (bytes: number) => void): this;
  on(event: "error" | "warning", listener: (error: Error | string) => void): this;
  off(event: string, listener: () => void): this;
  load(streams: ReadableStream<Uint8Array>[], callback: (error?: Error | null) => void): Promise<unknown>;
  destroy(): void;
}

export interface BrowserTorrentClient {
  readonly torrents: BrowserTorrent[];
  get(magnet: string): Promise<BrowserTorrent | null>;
  add(input: string | Uint8Array, options?: { deselect?: boolean; announce?: string[]; store?: ReturnType<typeof seedStore>; skipVerify?: boolean }, ready?: (torrent: BrowserTorrent) => void): BrowserTorrent;
  seed(file: File | File[], options: { name?: string; announce?: string[]; store?: ReturnType<typeof seedStore> }, callback: (torrent: BrowserTorrent) => void): BrowserTorrent;
  on(event: "error", listener: (error: Error | string) => void): this;
}

const controls = new WeakMap<BrowserTorrent, DownloadControl>();
const transfers = createTransferState(torrent => controls.get(torrent));
export const getTransferSnapshot = transfers.snapshot;
export const subscribeTransfers = transfers.subscribe;
let clientPromise: Promise<BrowserTorrentClient> | undefined;
// A receive owns its links and pending saves independently of WebTorrent's
// longer-lived seed. Re-receiving the same torrent starts a fresh session.
interface ReceiveSession {
  cancelled: boolean;
  intent: ReturnType<typeof beginFileReceive>;
  recordId?: string;
  completed: boolean;
  torrent?: Promise<BrowserTorrent>;
  active?: BrowserTorrent;
  trackers: Set<string>;
  progressHidden?: boolean;
  saving?: Promise<void>;
  copying?: Promise<void>;
  writingBackup?: Promise<unknown>;
  unsubscribe: Set<() => void>;
  saved: Set<BrowserTorrentFile>;
  blobs: Map<BrowserTorrentFile, Blob>;
}
const receiving = new Map<string, ReceiveSession>();
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === null) {
      for (const id of receiving.keys()) void forgetReceivedFile(id);
    }
  });
}

function receiveSession(shareId: string): ReceiveSession {
  let session = receiving.get(shareId);
  const recordId = getLocalFile(shareId)?.id;
  if (session && (!session.intent.allows(shareId) || (session.recordId && session.recordId !== recordId))) {
    void forgetReceivedFile(shareId);
    session = undefined;
  }
  if (!session) {
    const intent: ReturnType<typeof beginFileReceive> = beginFileReceive(shareId, () => {
      if (receiving.get(shareId)?.intent === intent) void forgetReceivedFile(shareId);
    });
    session = { intent, cancelled: false, completed: false, trackers: new Set(), unsubscribe: new Set(), saved: new Set(), blobs: new Map() };
    receiving.set(shareId, session);
  }
  session.recordId ??= recordId;
  return session;
}

function subscribeReceive(session: ReceiveSession, torrent: BrowserTorrent, event: "close" | "error" | "download" | "done" | "ready", listener: () => void) {
  if (session.cancelled) return;
  torrent.on(event, listener);
  session.unsubscribe.add(() => torrent.off(event, listener));
}

export async function forgetReceivedFile(shareId: string) {
  const session = receiving.get(shareId);
  if (session) {
    session.cancelled = true;
    session.intent.close();
    receiving.delete(shareId);
    for (const unsubscribe of session.unsubscribe) unsubscribe();
    session.unsubscribe.clear();
    session.blobs.clear();
    session.saved.clear();
  }
  transfers.removeFiles(shareId);
  // A write already handed to IndexedDB must finish before the caller deletes
  // its backup. A pending blob read checks cancellation before starting a write.
  await session?.writingBackup?.catch(() => {});
}
const observed = new WeakSet<BrowserTorrent>();

// Keep the client alive across navigation: saving, searching and opening another
// page do not stop sharing. Only closing/reloading the tab interrupts transfers.
export function loadTorrentClient(): Promise<BrowserTorrentClient> {
  if (!clientPromise) {
    clientPromise = import("webtorrent")
      .then(({ default: WebTorrent }) => {
        const client = new WebTorrent() as unknown as BrowserTorrentClient;
        client.on("error", () => {
          transfers.refresh();
          toast.error("The file-sharing client failed. Please reload and try again.");
        });
        return client;
      })
      .catch((error: unknown) => {
        clientPromise = undefined;
        throw error;
      });
  }
  return clientPromise;
}

function track(torrent: BrowserTorrent, hash = torrent.infoHash) {
  transfers.track(torrent);
  if (observed.has(torrent)) return;
  observed.add(torrent);
  ownTransfer(torrent, hash, () => forgetReceivedFile(hash));
  torrent.on("error", () => {
    toast.error("The transfer failed. Check that the sender is still online.");
  });
}

export async function seedFile(
  file: File | File[],
  name?: string,
  options: { expectedInfoHash?: string; torrentFile?: Uint8Array; announce?: string[]; signal?: AbortSignal; onCreated?: (torrent: BrowserTorrent) => void } = {},
): Promise<BrowserTorrent> {
  const { expectedInfoHash, announce } = options;
  const size = (Array.isArray(file) ? file : [file]).reduce((bytes, item) => bytes + (item.size || 0), 0);
  const limit = Math.min(2_147_483_647, 120_000 + Math.ceil(size / (512 * 1024)) * 1000);
  const deadline = typeof AbortSignal !== "undefined" ? AbortSignal.timeout(limit) : undefined;
  const signal = deadline && options.signal ? AbortSignal.any([deadline, options.signal]) : deadline ?? options.signal;
  const removal = watchSeedRemoval();
  const finishPreparing = transfers.prepare();
  try {
    let torrentFile = options.torrentFile;
    if (expectedInfoHash) {
      if (!torrentFile) {
        const cached = await getBackup("file", expectedInfoHash).catch(() => undefined);
        torrentFile = cached?.torrentFile;
        if (!torrentFile && clientPromise) {
          const active = await (await clientPromise).get(expectedInfoHash);
          if (active?.ready) torrentFile = active.torrentFile;
        }
      }
      await verifySeed(file, name, expectedInfoHash, signal, torrentFile);
    } else if (torrentFile) {
      throw new Error("An original torrent requires its expected infoHash.");
    }
    const client = await loadTorrentClient();
    const existing = torrentFile && expectedInfoHash ? await client.get(expectedInfoHash) : null;
    signal?.throwIfAborted();
    return await new Promise<BrowserTorrent>((resolve, reject) => {
      let settled = false;
      let preparing: BrowserTorrent | undefined;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", cancel);
        reject(error);
      };
      const cancel = () => {
        fail(deadline?.aborted ? new Error("Preparing this file timed out. Check browser storage and try again.") : signal?.reason);
        if (preparing && !preparing.destroyed) preparing.destroy();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      const complete = async (torrent: BrowserTorrent) => {
        if (settled) return;
        if (!torrent.done) {
          fail(new Error("This file is already downloading. It will seed when complete."));
          return;
        }
        const allowed = await removal.allows(torrent.infoHash);
        if (settled) return;
        if (!allowed || torrent.destroyed) {
          fail(new Error("This file was removed while preparing it."));
          if (preparing === torrent && !torrent.destroyed) torrent.destroy();
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", cancel);
        if (preparing === torrent) options.onCreated?.(torrent);
        track(torrent);
        resolve(torrent);
      };
      try {
        if (existing) { void complete(existing); return; }
        const store = seedStore(file);
        if (torrentFile) {
          // The worker authenticated every local piece before adding this
          // torrent. Load the checked streams under their original metainfo.
          preparing = client.add(torrentFile, { deselect: true, announce, store, skipVerify: true }, (torrent) => {
            if (settled) return;
            if (torrent !== preparing || torrent.done) return complete(torrent);
            const onLoadError = (error: unknown) => {
              fail(error);
              if (!torrent.destroyed) torrent.destroy();
            };
            const files = Array.isArray(file) ? file : [file];
            void torrent.load(files.map(entry => entry.stream()), error => {
              if (error) onLoadError(error);
              else complete(torrent);
            }).catch(onLoadError);
          });
        } else {
          preparing = client.seed(file, { name, announce, store }, complete);
        }
        preparing.on("error", fail);
      } catch (error) {
        fail(error);
      }
    });
  } finally {
    removal.close();
    finishPreparing();
  }
}

// WebTorrent's file.blob() first allocates a Uint8Array the size of the
// whole file. Assemble native Blob parts in bounded batches instead.
async function exportFile(file: BrowserTorrentFile, session: ReceiveSession) {
  const reader = file.stream().getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  session.unsubscribe.add(cancel);
  try {
    const parts: Blob[] = [];
    let chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    while (!session.cancelled) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
      if (bytes >= 4 * 1024 * 1024) {
        parts.push(new Blob(chunks));
        chunks = [];
        bytes = 0;
      }
    }
    if (session.cancelled) throw new Error("Receive cancelled");
    if (chunks.length) parts.push(new Blob(chunks));
    return new Blob(parts, { type: file.type || "" });
  } finally {
    session.unsubscribe.delete(cancel);
    reader.releaseLock();
  }
}

export async function rememberTorrentBackup(torrent: BrowserTorrent, session = receiveSession(torrent.infoHash)) {
  await session.intent.identify(torrent.infoHash);
  if (session.cancelled || !session.intent.allows(torrent.infoHash) || !torrent.done || !torrent.files.length) return;
  if (!session.copying) {
    const snapshot = getLocalFile(torrent.infoHash);
    if (!snapshot) return;
    session.copying = (async () => {
      const entries: FileBackup["entries"] = [];
      for (const file of torrent.files) {
        const blob = session.blobs.get(file) ?? await exportFile(file, session);
        if (session.cancelled) return;
        entries.push({ name: file.name, path: file.path, blob });
      }
      session.writingBackup = saveBackup("file", torrent.infoHash, { name: torrent.name, entries, torrentFile: torrent.torrentFile },
        () => !session.cancelled && session.intent.allows(torrent.infoHash) && getLocalFile(torrent.infoHash)?.id === snapshot.id);
      await session.writingBackup;
      session.blobs.clear();
    })().catch(() => {
      session.copying = undefined;
      if (!session.cancelled) toast.error("The file downloaded, but this browser could not save a backup.");
    });
  }
  await session.copying;
}

async function saveCompletedFiles(torrent: BrowserTorrent, session: ReceiveSession) {
  if (session.cancelled) return;
  if (session.completed) return rememberTorrentBackup(torrent, session);
  if (session.saving) return session.saving;
  session.saving = (async () => {
    let failed = false;
    for (const file of torrent.files) {
      if (session.saved.has(file)) continue;
      try {
        const blob = await exportFile(file, session);
        if (session.cancelled) return;
        if (!session.intent.allows(torrent.infoHash)) return;
        session.blobs.set(file, blob);
        const url = URL.createObjectURL(blob);
        transfers.addFile(torrent.infoHash, file.name, url, torrent.files.length > 1 ? file.path : undefined);
        const link = document.createElement("a");
        link.href = url;
        link.download = file.name;
        link.click();
        session.saved.add(file);
      } catch {
        if (session.cancelled) return;
        failed = true;
        toast.error("Could not save the downloaded file. Enter its token to try again.");
      }
    }
    if (!failed) {
      session.completed = true;
      void rememberTorrentBackup(torrent, session);
      toast.success("Download finished! Your file is ready for use 🎉");
    }
  })().finally(() => { session.saving = undefined; });
  return session.saving;
}

function downloadTitle(torrent: BrowserTorrent) {
  // WebTorrent also reports zero while metadata and stored pieces are unknown.
  if (!torrent.ready || !Number.isFinite(torrent.length) || torrent.length <= 0) return "Downloading";
  const progress = torrent.progress;
  if (!Number.isFinite(progress) || progress < 0 || progress > 1) return "Downloading";
  return `Downloading ${Math.floor(progress * 1000) / 10}%`;
}

function restartDiscovery(session: ReceiveSession) {
  const previous = session.active;
  if (!previous || previous.done || session.cancelled) return;
  session.torrent = undefined;
  session.active = undefined;
  for (const unsubscribe of session.unsubscribe) unsubscribe();
  session.unsubscribe.clear();
  // WebTorrent retains any verified pieces. Only the stalled discovery and
  // transport are replaced, and the new magnet includes every supplied tracker.
  if (!previous.destroyed) previous.destroy();
}

// Serialize duplicate receive requests until WebTorrent has parsed the infoHash.
// Different tracker/display-name parameters still identify the same torrent.
export function receiveFile(magnet: string, onReady?: (torrent: BrowserTorrent, isCurrent: () => boolean, backup: () => void) => void): Promise<BrowserTorrent> {
  const { id: identity, magnet: canonical, params } = normalizeMagnet(magnet);
  const session = receiveSession(identity);
  const previousCount = session.trackers.size;
  const supplied = params.getAll("tr").filter(Boolean);
  for (const tracker of supplied) session.trackers.add(tracker);
  if (session.active && !controls.get(session.active)?.paused && !session.active.numPeers && session.trackers.size > previousCount) restartDiscovery(session);
  if (!session.torrent) {
    const finishPreparing = transfers.prepare();
    session.torrent = Promise.all([loadTorrentClient(), session.intent.identify(identity)]).then(async ([client]) => {
      const existing = await client.get(canonical);
      if (session.cancelled || !session.intent.allows(identity)) throw new Error("This receive was cancelled when the file was removed.");
      const additional = [...session.trackers].filter(tracker => !supplied.includes(tracker));
      const joined = canonical + additional.map(tracker => "&tr=" + encodeURIComponent(tracker)).join("");
      const torrent = existing ?? client.add(joined);
      session.active = torrent;
      track(torrent, identity);
      if (!session.cancelled && !session.completed) {
        const done = () => { void saveCompletedFiles(torrent, session); };
        if (torrent.done) done();
        else {
          const toastId = `download-${identity}`;
          const progressOptions = {
            id: toastId, testId: toastId,
            // Sonner also calls onDismiss when the stall warning replaces the spinner.
            onDismiss: (notice: ToastT) => { if (!notice?.delete) session.progressHidden = true; },
          };
          let lastUpdate = 0;
          const stallId = `download-stalled-${identity}`;
          let lastProgress = Date.now();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const inactive = () => session.cancelled || session.active !== torrent || torrent.done || torrent.destroyed || controls.get(torrent)?.paused;
          const clearNotices = () => {
            toast.dismiss(toastId);
            if (timer === undefined) toast.dismiss(stallId);
            else clearTimeout(timer);
            timer = undefined;
          };
          const checkStall = () => {
            if (inactive()) return;
            const remaining = 20_000 - (Date.now() - lastProgress);
            if (remaining > 0) {
              timer = setTimeout(checkStall, remaining);
              return;
            }
            timer = undefined;
            toast.dismiss(toastId);
            toast.warning("Still waiting for peers. Keep the sender online or paste a complete magnet link.", {
              id: stallId, duration: Infinity, action: {
                label: "Retry",
                onClick: () => {
                  if (inactive() || !session.intent.allows(identity)) return;
                  restartDiscovery(session);
                  void receiveFile(canonical, onReady).catch(() => toast.error("Could not reconnect. Please try again."));
                },
              },
            });
          };
          checkStall();
          const showLoading = () => {
            if (session.progressHidden || inactive() || timer === undefined) return;
            toast.loading(downloadTitle(torrent), progressOptions);
          };
          showLoading();
          if (!torrent.ready) subscribeReceive(session, torrent, "ready", showLoading);
          const control = createDownloadControl(torrent, identity,
            () => !session.cancelled && session.active === torrent && session.intent.allows(identity),
            paused => {
              if (paused) clearNotices();
              else {
                lastProgress = Date.now();
                lastUpdate = 0;
                checkStall();
                showLoading();
              }
              transfers.refresh();
            });
          if (control) {
            controls.set(torrent, control);
            transfers.refresh();
          }
          const disconnect = () => {
            clearNotices();
            if (!control || controls.get(torrent) !== control) return;
            controls.delete(torrent);
            const wasPaused = control.paused;
            control.dispose();
            // Removing a paused receive must not restart it in the background.
            if (wasPaused && session.cancelled && !torrent.destroyed && !torrent.done) torrent.destroy();
            transfers.refresh();
          };
          session.unsubscribe.add(disconnect);
          subscribeReceive(session, torrent, "close", disconnect);
          subscribeReceive(session, torrent, "error", disconnect);
          subscribeReceive(session, torrent, "done", () => { disconnect(); done(); });
          subscribeReceive(session, torrent, "download", () => {
            if (inactive()) return;
            lastProgress = Date.now();
            if (timer === undefined) {
              toast.dismiss(stallId);
              checkStall();
            }
            if (!torrent.ready || session.progressHidden || lastProgress - lastUpdate < 500) return;
            lastUpdate = lastProgress;
            toast.loading(downloadTitle(torrent), {
              ...progressOptions,
              description: `${prettyBytes(torrent.downloadSpeed)}/s · ${torrent.numPeers} peers`,
            });
          });
        }
      }
      return torrent;
    }).finally(finishPreparing);
    const operation = session.torrent;
    const release = () => {
      if (session.torrent !== operation) return;
      session.progressHidden = false;
      session.torrent = undefined;
      session.active = undefined;
    };
    void session.torrent.then((torrent) => {
      subscribeReceive(session, torrent, "close", release);
      subscribeReceive(session, torrent, "error", release);
    }, release);
  }
  return session.torrent.then((torrent) => {
    if (session.cancelled) return torrent;
    if (torrent.done) void saveCompletedFiles(torrent, session);
    if (onReady) {
      let handled = false;
      const ready = () => {
        if (handled || session.cancelled || !session.intent.allows(identity)) return;
        handled = true;
        onReady(torrent, () => !session.cancelled && session.intent.allows(identity), () => { void rememberTorrentBackup(torrent, session); });
      };
      if (torrent.ready) ready();
      else subscribeReceive(session, torrent, "ready", ready);
    }
    return torrent;
  });
}
