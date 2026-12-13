import { useEffect, useState } from "react";
import { currentDownload, EMPTY_TRANSFERS, hasActiveTransfers } from "~/utils/transfer-state";
import { getTransferSnapshot, subscribeTransfers } from "~/utils/webtorrent.client";

export function useTransfers() {
  const [snapshot, setSnapshot] = useState(EMPTY_TRANSFERS);
  useEffect(() => {
    const update = () => setSnapshot(getTransferSnapshot());
    const unsubscribe = subscribeTransfers(update);
    update();
    return unsubscribe;
  }, []);
  return snapshot;
}

export function DownloadLinks({ shareId }: { shareId?: string }) {
  const { files } = useTransfers();
  const downloads = shareId ? files.filter(file => file.shareId === shareId) : files;
  if (shareId && !downloads.length) return null;
  return <div id="fileList">
    {downloads.map(file => <div key={file.url}>
      <a href={file.url} download={file.name}>Download {file.path || file.name}</a>
    </div>)}
  </div>;
}

export default function TransferStatus({ fileId }: { fileId?: string }) {
  const snapshot = useTransfers();
  const active = hasActiveTransfers(snapshot);
  const [motionPaused, setMotionPaused] = useState(false);
  useEffect(() => {
    if (!active) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [active]);
  if (!active) return null;
  const download = currentDownload(snapshot, fileId);
  const hasDownloads = snapshot.downloading > 0;
  const allPaused = hasDownloads && snapshot.downloads.every(item => item.paused);
  const paused = download?.paused ?? allPaused;
  const progress = download?.progress ?? Math.round(snapshot.progress * 100);
  const stopMotion = motionPaused || (allPaused && !snapshot.seeding && !snapshot.preparing);
  const action = !download ? "Open the downloading file to control its transfer"
    : !download.setPaused ? "Download control unavailable"
    : paused ? "Resume download" : "Pause download";
  const parts = [
    snapshot.preparing ? "Preparing file" : "",
    hasDownloads ? `${paused ? "Paused" : "Downloading"} ${progress}%` : "",
    snapshot.seeding ? `Seeding · ${snapshot.seeding} ${snapshot.seeding === 1 ? "file" : "files"}` : "",
  ].filter(Boolean);
  return (
    <div className={`transfer-status${stopMotion ? " transfer-status--paused" : ""}`}>
      <div className="transfer-tape transfer-tape--top" aria-hidden="true" />
      <div className="transfer-tape transfer-tape--bottom" aria-hidden="true" />
      <div className="transfer-status-label">
        <span className="transfer-status-message" role="status" aria-live="polite" aria-atomic="true">{parts.join(" · ")}</span>
        <span className="transfer-status-hint">Browse freely · keep this tab open</span>
        {hasDownloads ? (
          <button key={download?.shareId ?? "summary"} type="button" className="transfer-download-toggle"
            disabled={!download?.setPaused} onClick={() => download?.setPaused?.(!paused)}
            aria-pressed={paused} title={action} aria-label={action}>
            <i className={`fas ${paused ? "fa-play" : "fa-pause"}`} aria-hidden="true" />
          </button>
        ) : (
          <button type="button" className="transfer-motion-toggle" onClick={() => setMotionPaused(!motionPaused)} aria-pressed={motionPaused} title={motionPaused ? "Resume animation (transfers keep running)" : "Pause animation (transfers keep running)"} aria-label={motionPaused ? "Resume transfer animation" : "Pause transfer animation"}>
            <i className={`fas ${motionPaused ? "fa-play" : "fa-pause"}`} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
