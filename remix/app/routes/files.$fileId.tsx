import {
  type LoaderFunctionArgs,
  data,
  Form,
  useLoaderData,
  useLocation,
  useNavigate,
} from "react-router";
import type { FunctionComponent } from "react";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import DeletedShare from "~/components/DeletedShare";
import { DownloadLinks } from "~/components/TransferStatus";
import { fileIconMap } from "~/utils/constants";
import { beginFileReceive, copyFileToken, currentFileShare, getLocalFile, keepBackedUpFileInList, updateFileDetails, rememberShare, prepareLocalFileRemoval, removeLocalFile, useLocalFile, withFileHistoryLock, type PublicShare, type LocalFile } from "~/utils/files.local";
import { prettyBytes } from "~/utils/functions";
import { useRestoredShare } from "~/utils/use-restored-share";
import { usePageNavigation } from "~/utils/use-page-navigation";
import { deleteRetiredFileBackup, filesFromBackup, getBackup, restoreFileBackupIfMissing, takeFileBackup, useBackupAvailability } from "~/utils/share-backups";
import { forgetReceivedFile, receiveFile, seedFile } from "~/utils/webtorrent.client";

export const loader = async ({ params }: LoaderFunctionArgs) => {
  return data({ fileId: params.fileId || "" });
};

async function removeBrowserCopy(entry: LocalFile) {
  if (!entry.shareId) {
    removeLocalFile(entry.id);
    return;
  }
  const shareId = entry.shareId;
  const remove = await prepareLocalFileRemoval(entry);
  return withFileHistoryLock(async () => {
    if (getLocalFile(shareId)?.id !== entry.id) throw new Error("The browser record changed.");
    await forgetReceivedFile(shareId);
    let removed = false;
    try {
      return await takeFileBackup(shareId, () => {
        if (getLocalFile(shareId)?.id !== entry.id) throw new Error("The browser record changed.");
        remove();
        removed = true;
      });
    } catch (error) {
      if (removed) keepBackedUpFileInList(entry);
      throw error;
    }
  });
}

export default function File() {
  const location = useLocation();
  const navigate = useNavigate();
  const beginRestore = useRestoredShare();
  const capturePage = usePageNavigation();
  const shownMessageKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const search = new URLSearchParams(location.search);
    const message = search.get("message");
    if (!message) return;
    const key = `${location.pathname}:${location.search}`;
    if (shownMessageKeyRef.current === key) return;
    shownMessageKeyRef.current = key;
    if (message !== "File saved") toast.success(message);
    window.history.replaceState({}, "", location.pathname);
  }, [location]);

  const { fileId } = useLoaderData<typeof loader>();
  const { file: personalFile, publicShare, verifiedShare, loading, error, expired, refresh } = useLocalFile(fileId);
  const removeFromList = async (entry: LocalFile, isCurrentPage: () => boolean) => {
    try {
      const copy = await removeBrowserCopy(entry);
      if (isCurrentPage()) navigate("/");
      toast.success("Removed from your list.", {
        action: { label: "Undo", onClick: async () => {
          const isOnList = capturePage("/");
          try {
            if (entry.shareId && copy) await restoreFileBackupIfMissing(entry.shareId, copy);
            const restored = keepBackedUpFileInList(entry);
            if (isOnList()) navigate(`/files/${restored.shareId || restored.id}`);
          } catch { toast.error("Could not restore the browser record."); }
        } },
      });
    } catch { toast.error("Could not remove this browser’s copy."); }
  };
  const showExpired = !publicShare && (expired || personalFile?.status === "expired");
  const backupId = showExpired ? personalFile?.shareId : undefined;
  const availability = useBackupAvailability("file", backupId);
  if (showExpired && personalFile) return <DeletedShare
    key={fileId}
    itemName={personalFile.displayName}
    availability={availability}
    onRemove={async () => {
      const isCurrentPage = capturePage();
      await removeBrowserCopy(personalFile);
      if (isCurrentPage()) navigate("/");
      toast.success("Removed from your list and this browser.");
    }}
    onRestore={backupId ? async () => {
      const showRestored = beginRestore();
      const copy = await getBackup("file", backupId);
      if (!copy?.entries.length) throw new Error("No local copy in this browser.");
      const files = filesFromBackup(copy);
      const torrent = await seedFile(files, copy.name, copy.torrentFile ? {
        expectedInfoHash: backupId, torrentFile: copy.torrentFile,
      } : undefined);
      const response = await fetch("/api/files", {
        method: "POST", body: new URLSearchParams({
          intent: "publish", magnet: torrent.magnetURI, filename: torrent.name,
          filesize: String(torrent.length), filetype: files.length === 1 ? files[0].type : "",
        }), signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new Error("Could not renew this share. Your copy was kept.");
      const { share }: { share: PublicShare } = await response.json();
      if (!share?.id) throw new Error("Could not renew this share. Your copy was kept.");
      const stillOriginal = () => getLocalFile(backupId)?.id === personalFile.id &&
        getLocalFile(personalFile.id)?.shareId === backupId;
      const outcome = await withFileHistoryLock(async () => {
        if (!stillOriginal()) return "changed";
        if (share.id !== backupId) {
          await restoreFileBackupIfMissing(share.id, { ...copy, torrentFile: torrent.torrentFile }, stillOriginal);
          if (!stillOriginal()) return "changed";
        }
        try {
          rememberShare(share, "seed", personalFile.id, {}, backupId);
        } catch {
          return "storage-full";
        }
        if (share.id !== backupId) {
          await deleteRetiredFileBackup(backupId, () => !getLocalFile(backupId));
        }
        return "saved";
      });
      if (outcome === "changed") {
        toast.info("The browser record changed while restoring.");
        return;
      }
      const message = outcome === "storage-full"
        ? "File restored and seeding. The original browser backup was kept."
        : "File restored and seeding. Keep this tab open.";
      if (showRestored(`/files/${share.id}`, message, outcome === "storage-full" ? "warning" : "success")) refresh();
    } : undefined}
  />;
  if (!personalFile && expired) return <DeletedShare />;
  if (!personalFile && !publicShare) return <p>{loading ? "Loading…" : error || "This file is not in this browser."}</p>;
  const file = { ...(publicShare ?? personalFile?.share), notes: personalFile?.notes, filename: personalFile?.displayName || publicShare?.filename };
  const shareId = personalFile?.shareId ?? publicShare?.id;
  const token = verifiedShare?.token;
  return (
    <div id="contact">
      <div className="file-type">
        <i className={`${fileIconMap[file.type ?? "default"] || "fas fa-file"} fa-2x file-icon`} aria-hidden="true" />
      </div>

      <div className="file-description">
        <h1 className="file-title">
          {token ? (
            <span
              className="file-title-copy"
              role="button"
              tabIndex={0}
              onClick={() => verifiedShare && void copyFileToken(verifiedShare, refresh)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  if (verifiedShare) void copyFileToken(verifiedShare, refresh);
                }
              }}
            >
              <span className="file-name">{file.filename}</span>{" "}
              <span className="file-token">#{token}</span>
            </span>
          ) : (
            <span className="file-name file-title-copy">{file.filename || <i>No Name</i>}</span>
          )}{" "}
          {personalFile && <Favorite file={personalFile} />}
        </h1>

        <p className="file-title-spacer" aria-hidden="true" />
        {error ? <p className="file-message" role="alert">{error}</p> : null}
        {typeof file.size === "number" && file.size >= 0 ? <p className="file-size">Size: {prettyBytes(file.size)}</p> : null}
        {file.notes ? (
          <>
            <p className="file-notes">Notes: {file.notes}</p>
          </>
        ) : null}

        <div className="file-actions">
          {verifiedShare && <button type="button" onClick={async () => {
            const intent = beginFileReceive(verifiedShare.id);
            try {
              const share = await currentFileShare(verifiedShare, refresh);
              await intent.identify(share.id);
              const accepted = await withFileHistoryLock(() => intent.allows(share.id)
                ? { transfer: receiveFile(share.magnet) } : undefined);
              await accepted?.transfer;
            } catch { toast.error("Could not receive this file. Reopen the share and try again."); }
            finally { intent.close(); }
          }}>Receive file</button>}
          {personalFile && <>
            <Form action="edit" className="file-seed-action">
              <button type="submit">Seed</button>
            </Form>

            <Form
              id="destroy-file-form"
              action="destroy"
              method="post"
              onSubmit={(event) => {
                event.preventDefault();
                const isCurrentPage = capturePage();
                toast.warning("Remove this record from this browser? The share stays available.", {
                  action: {
                    label: "Yes, delete it!",
                    onClick: () => removeFromList(personalFile, isCurrentPage),
                  },
                  cancel: { label: "Cancel", onClick: () => {} },
                });
              }}
            >
              <button type="submit">Delete</button>
            </Form>
          </>}
        </div>
        {shareId && <DownloadLinks shareId={shareId} />}
      </div>
    </div>
  );
}

const Favorite: FunctionComponent<{ file: LocalFile }> = ({ file }) => (
  <form className="file-favorite" onSubmit={async (event) => {
    event.preventDefault();
    try { await updateFileDetails(file.id, { favorite: !file.favorite }); }
    catch (error) { toast.error(error instanceof Error ? error.message : "Could not update this file."); }
  }}>
    <button aria-label={file.favorite ? "Remove from favorites" : "Add to favorites"} name="favorite" value={file.favorite ? "false" : "true"}>
      {file.favorite ? "★" : "☆"}
    </button>
  </form>
);
