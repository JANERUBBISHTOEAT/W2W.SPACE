import { saveBackup } from "~/utils/share-backups";
import {
  type LoaderFunctionArgs,
  data,
  Form,
  useLoaderData,
  useLocation,
  useNavigate,
} from "react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { fileIconMap, FIELD_MAX_SIZE } from "~/utils/constants";
import { beginFileReceive, copyFileToken, completeFilePublication, getLocalFile, withFileHistoryLock, updateFileDetails, takePastedFile, useLocalFile } from "~/utils/files.local";
import type { FileDetails, LocalFile, PublicShare } from "~/utils/files.local";
import { seedFile } from "~/utils/webtorrent.client";
import type { BrowserTorrent } from "~/utils/webtorrent.client";
import { usePageNavigation } from "~/utils/use-page-navigation";

export const loader = async ({ params }: LoaderFunctionArgs) => {
  return data({ fileId: params.fileId || "" });
};

export default function EditFile() {
  const { fileId } = useLoaderData<typeof loader>();
  const { file, loading, error, verifiedShare, refresh } = useLocalFile(fileId);
  if (!file) return <p>{loading ? "Loading…" : error || "This file is not in this browser."}</p>;
  const share = file.status !== "expired" && verifiedShare?.id === file.shareId ? verifiedShare : undefined;
  return <Editor key={file.id} savedFile={file} verifiedShare={share} refresh={refresh} />;
}

function Editor({ savedFile, verifiedShare, refresh }: { savedFile: LocalFile; verifiedShare?: PublicShare; refresh: () => void }) {
  const navigate = useNavigate();
  const capturePage = usePageNavigation();
  const location = useLocation();
  const [file, setFile] = useState<File | null>(null);
  const [edits, setEdits] = useState<FileDetails>({});
  const editsRef = useRef<FileDetails>({});
  const name = edits.displayName ?? (savedFile.displayName || file?.name || "");
  const notes = edits.notes ?? savedFile.notes;
  const changeDetails = (patch: FileDetails) => {
    editsRef.current = { ...editsRef.current, ...patch };
    setEdits(editsRef.current);
  };
  const [torrent, setTorrent] = useState<BrowserTorrent>();
  const [error, setError] = useState<string>();
  const seedController = useRef<AbortController>();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const shownMessageKeyRef = useRef<string>();

  const handleSubmit = useCallback((selectedFile: File) => {
    if (seedController.current) return;
    const original = getLocalFile(savedFile.id);
    if (!original) return;
    const isCurrentPage = capturePage();
    const publication = beginFileReceive(original.shareId);
    setFile(selectedFile);
    const controller = new AbortController();
    seedController.current = controller;
    const params = original.share ? new URL(original.share.magnet).searchParams : undefined;
    const trackers = params?.getAll("tr");
    let unpublished: BrowserTorrent | undefined;
    const seedPromise = seedFile(selectedFile, params?.get("dn") || undefined, {
      onCreated: torrent => { unpublished = torrent; },
      expectedInfoHash: original.shareId,
      announce: trackers?.length ? trackers : undefined,
      signal: controller.signal,
    }).then(async (readyTorrent) => {
      if (mountedRef.current) setTorrent(readyTorrent);
      const formData = new FormData();
      formData.set("intent", "acquireToken");
      formData.set("magnet", readyTorrent.magnetURI);
      formData.set("filename", readyTorrent.name);
      formData.set("filetype", selectedFile.type);
      formData.set("filesize", String(selectedFile.size));
      const response = await fetch(`/api/${savedFile.id}/token`, { method: "POST", body: formData, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) });
      const result: { token?: string; share?: PublicShare; error?: string } = await response.json();
      if (!response.ok || typeof result.token !== "string" || !result.token || !result.share) {
        throw new Error(result.error || "Could not obtain a share token");
      }
      controller.signal.throwIfAborted();
      if (readyTorrent.destroyed) throw new Error("This transfer stopped before the token arrived.");
      unpublished = undefined;
      // Publication may finish after navigation. Keep the local record,
      // but do not resurrect a draft the user explicitly removed.
      const details = editsRef.current;
      let backupFailed = false;
      const localFile = await completeFilePublication(result.share, savedFile.id, details, publication);
      if (localFile) {
        const hash = result.share.id;
        const stillCurrent = () => publication.allows(hash) && getLocalFile(localFile.id)?.shareId === hash;
        try {
          await saveBackup("file", result.share.id, {
            name: readyTorrent.name, torrentFile: readyTorrent.torrentFile, entries: [{ name: readyTorrent.name, blob: selectedFile }],
          }, stillCurrent);
        } catch { backupFailed = true; }
        if (isCurrentPage() && stillCurrent() && editsRef.current === details) {
          navigate(`/files/${localFile.shareId || localFile.id}/?message=File+saved`);
        }
      }
      if (readyTorrent.destroyed) throw new Error("This transfer stopped while saving your browser copy.");
      return { share: result.share, backupFailed };
    }).catch((error: unknown) => {
      // A duplicate selection can return another live transfer. Cancel only
      // a torrent created by this attempt before publication was confirmed.
      if (unpublished && !unpublished.destroyed) unpublished.destroy();
      if (mountedRef.current) { setTorrent(undefined); setFile(null); }
      throw error;
    }).finally(() => { publication.close(); seedController.current = undefined; });
    const toastId = crypto.randomUUID();
    toast.promise(seedPromise, {
      id: toastId, testId: toastId,
      loading: "Seeding...",
      success: ({ share, backupFailed }) => ({
        message: backupFailed ? "The file was shared, but this browser could not save a backup." : "File seeded! Your link is ready for sharing 🎉",
        ...(backupFailed ? { type: "warning" as const, duration: Infinity } : {}),
        action: {
          label: "Copy token",
          onClick: () => { void copyFileToken(share); },
        },
      }),
      error: (error: unknown) => error instanceof Error ? error.message : "Seeding failed",
    });
  }, [savedFile.id, navigate, capturePage]);

  useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      const file = event.clipboardData?.files.item(0);
      if (!file) return;
      event.preventDefault();
      handleSubmit(file);
    };
    document.addEventListener("paste", handlePaste);
    return () => document.removeEventListener("paste", handlePaste);
  }, [handleSubmit]);

  useEffect(() => {
    const file = takePastedFile(savedFile.id);
    if (file) handleSubmit(file);
  }, [handleSubmit, savedFile.id]);

  useEffect(() => {
    const message = new URLSearchParams(location.search).get("message");
    const key = `${location.pathname}:${location.search}`;
    if (!message || shownMessageKeyRef.current === key) return;
    shownMessageKeyRef.current = key;
    if (message === "Existing file found") {
      toast.info(message, {
        action: {
          label: "Go to file",
          onClick: () => navigate(`/files/${savedFile.shareId || savedFile.id}`),
        },
      });
    } else {
      toast.info(message);
    }
    window.history.replaceState({}, "", location.pathname);
  }, [location, navigate, savedFile.id, savedFile.shareId]);

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success("Copied to clipboard");
    } catch {
      toast.error("Could not copy. Please allow clipboard access and try again.");
    }
  };
  const magnet = torrent?.magnetURI || savedFile.share?.magnet || "";
  const shareToken = verifiedShare?.token || "";

  return (
    <Form key={savedFile.id} id="contact-form" method="post" onSubmit={async (event) => {
      event.preventDefault();
      if ([name, notes].some((value) => new TextEncoder().encode(value).length > FIELD_MAX_SIZE)) {
        setError(`File details must each be at most ${FIELD_MAX_SIZE} bytes`);
        return;
      }
      try {
        const isCurrentPage = capturePage();
        const updated = await updateFileDetails(savedFile.id, edits);
        if (isCurrentPage()) navigate(`/files/${updated.shareId || updated.id}/?message=File+saved`);
      } catch (error) {
        setError(error instanceof Error ? error.message : "Could not save file details.");
      }
    }}>
      {error ? <output role="alert">{error}</output> : null}
      <div
        id="dropzone"
        role="button"
        tabIndex={0}
        title="Sharing continues as you browse. Keep this tab open."
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer.files.item(0);
          if (file) handleSubmit(file);
        }}
        onDragOver={(event) => event.preventDefault()}
        onClick={(event) => {
          if (event.target !== document.getElementById("fileInput")) document.getElementById("fileInput")?.click();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            document.getElementById("fileInput")?.click();
          }
        }}
      >
        <i className={`${file ? fileIconMap[file.type] || "fas fa-file" : "fas fa-file-upload"} fa-2x file-icon`} aria-hidden="true" />
        <div className={file ? "" : "grey"}>{file?.name || "Drag & Drop files here"}</div>
        <input type="file" name="file" title="Upload file" id="fileInput" onChange={(event) => {
          const file = event.currentTarget.files?.item(0);
          event.currentTarget.value = "";
          if (file) handleSubmit(file);
        }} />
      </div>
      <p>
        <span>Name</span>
        <input aria-label="Filename" name="fileName" value={name} onChange={(event) => changeDetails({ displayName: event.target.value })} placeholder="Filename" type="text" />
        <input aria-label="Token" name="token" value={shareToken} placeholder="Token" type="text" disabled readOnly />
        <button id="copy-token" type="button" aria-label="Copy token" disabled={!shareToken} onClick={() => verifiedShare && void copyFileToken(verifiedShare, refresh)}>Copy</button>
      </p>
      <div className="file-link-row">
        <label htmlFor="file-magnet">File Link</label>
        <input id="file-magnet" name="_magnet" value={magnet} placeholder="magnet:?" type="text" disabled readOnly />
        <input name="magnet" value={magnet} type="hidden" readOnly />
        <button id="copy-magnet" type="button" aria-label="Copy file link" disabled={!magnet} onClick={() => copy(magnet)}>Copy</button>
      </div>
      <label>
        <span>Notes</span>
        <textarea value={notes} onChange={(event) => changeDetails({ notes: event.target.value })} name="notes" rows={6} />
      </label>
      <input type="hidden" name="fileType" value={file?.type ?? savedFile.share?.type ?? ""} />
      <input type="hidden" name="fileSize" value={file?.size ?? savedFile.share?.size ?? 0} />
      <p>
        <button type="submit">Save</button>
        <button type="button" onClick={async () => {
          seedController.current?.abort(new Error("Seeding cancelled."));
          const isCurrentPage = capturePage();
          try {
            const shareId = await withFileHistoryLock(({ removeLocalFile }) => {
              const current = getLocalFile(savedFile.id);
              if (current && !current.shareId) removeLocalFile(savedFile.id);
              return current?.shareId;
            });
            if (isCurrentPage()) navigate(shareId ? `/files/${shareId}` : "/?message=Aborted");
          } catch { toast.error("Could not clear the draft in this browser."); }
        }}>Cancel</button>
      </p>
    </Form>
  );
}
