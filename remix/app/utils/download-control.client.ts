import type { BrowserTorrent } from "./webtorrent.client";

// WebTorrent 3.0.21's pause() stops new peers but not requests on connected
// wires. Gate its per-peer download scheduler before it scans selections or
// reserves regular or allowed-fast blocks. This also catches queued idle callbacks
// and new peers, on this instance only. Already-issued replies,
// piece verification, incoming upload requests and other torrents keep running.
type Scheduler = BrowserTorrent & {
  _updateWire?: (wire: unknown) => void;
  _update?: () => void;
};

export function createDownloadControl(
  torrent: BrowserTorrent,
  shareId: string,
  current: () => boolean,
  changed: (paused: boolean) => void,
) {
  const scheduler = torrent as Scheduler;
  const schedule = scheduler._updateWire;
  const update = scheduler._update;
  if (typeof schedule !== "function" || typeof update !== "function" || !Object.isExtensible(scheduler)) return;
  const blocked = () => {};
  let disposed = false;

  return {
    shareId,
    get paused() { return scheduler._updateWire === blocked; },
    setPaused(paused: boolean) {
      if (disposed || torrent.done || torrent.destroyed || !current()) return;
      if (paused) {
        if (scheduler._updateWire !== schedule) return;
        scheduler._updateWire = blocked;
      } else {
        if (scheduler._updateWire !== blocked) return;
        scheduler._updateWire = schedule;
        // The last in-flight block may have arrived long ago. Wake idle peers
        // without reconnecting, clearing reservations, or changing selections.
        update.call(scheduler);
      }
      changed(paused);
    },
    dispose() {
      disposed = true;
      if (scheduler._updateWire === blocked) scheduler._updateWire = schedule;
    },
  };
}
