import { withHistoryLock } from "./history-lock";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { fileRemovalTag, recordFileRemoval, watchFileRemovals } from "./file-receive-intent";
import { copyVerifiedToken } from "./copy-token";

export interface PublicShare {
  id: string;
  magnet: string;
  filename: string;
  type: string;
  size: number;
  token: string;
  lastAccessedAt: string;
}

/** Short codes can be recycled while a detail page, editor or toast stays open. */
export async function currentFileShare(share: PublicShare, refresh?: () => void): Promise<PublicShare> {
  let current: PublicShare;
  try {
    const response = await fetch(`/api/files?shareId=${encodeURIComponent(share.id)}&verify=1`, { cache: "no-store" });
    const result: { share?: PublicShare } = await response.json();
    if (!response.ok || result.share?.id !== share.id) throw new Error("This share is unavailable.");
    current = result.share;
  } catch (error) {
    refresh?.();
    throw error;
  }
  if (current.token !== share.token) refresh?.();
  return current;
}

export async function copyFileToken(share: PublicShare, refresh?: () => void) {
  try {
    await copyVerifiedToken(async () => (await currentFileShare(share, refresh)).token);
    toast.success("Token copied to clipboard");
  } catch {
    toast.error("Could not verify and copy the token. Reopen this share and try again.");
  }
}

export interface LocalFile {
  id: string;
  shareId?: string;
  displayName: string;
  notes: string;
  favorite: boolean;
  createdAt: string;
  direction: "seed" | "receive";
  // Public metadata is a cache, never the authority for availability or expiry.
  share?: PublicShare;
  status?: "expired";
}

export type FileDetails = Partial<Pick<LocalFile, "displayName" | "notes" | "favorite">>;

export const LOCAL_FILES_KEY = "w2w.files.v1";
const changeEvent = "w2w:files-changed";
const pastedFiles = new Map<string, File>();

function isLocalFile(file: Partial<LocalFile> | null): file is LocalFile {
  return !!file && typeof file === "object" && typeof file.id === "string" &&
    typeof file.displayName === "string" && typeof file.notes === "string" &&
    typeof file.favorite === "boolean" && typeof file.createdAt === "string";
}

export function listLocalFiles(): LocalFile[] {
  if (typeof window === "undefined") return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LOCAL_FILES_KEY) || "[]");
    return Array.isArray(value) ? value.filter(isLocalFile) : [];
  } catch {
    return [];
  }
}

function writeFiles(files: LocalFile[]) {
  try {
    localStorage.setItem(LOCAL_FILES_KEY, JSON.stringify(files));
  } catch {
    const message = "This browser could not save your file history. Check its storage settings or free some space.";
    toast.error(message);
    throw new Error(message);
  }
  window.dispatchEvent(new Event(changeEvent));
}

export function getLocalFile(id: string) {
  if (/^[a-f0-9]{40}$/i.test(id)) id = id.toLowerCase();
  return listLocalFiles().find((file) => file.id === id || file.shareId === id);
}

// Tabs opened before the removal journal only broadcast changes to the file list.
type HistoryObserver = (file: LocalFile, change: "added" | "removed" | "restored") => void;
const historyObservers = new Set<HistoryObserver>();
function historyByShare(value: string | null) {
  const result = new Map<string, LocalFile>();
  for (const row of JSON.parse(value || "[]")) {
    if (typeof row?.shareId === "string" && typeof row.id === "string") result.set(row.shareId, row);
  }
  return result;
}
if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("storage", event => {
  if (event.key !== LOCAL_FILES_KEY || !historyObservers.size) return;
  try {
    const before = historyByShare(event.oldValue);
    const after = historyByShare(event.newValue);
    const latest = localStorage.getItem(LOCAL_FILES_KEY);
    const current = latest === event.newValue ? after : historyByShare(latest);
    for (const [shareId, file] of before) {
      if (after.get(shareId)?.id === file.id) continue;
      // Undo can restore the same UUID before this deletion event is delivered.
      const change = current.get(shareId)?.id === file.id ? "restored" : "removed";
      for (const observer of historyObservers) observer(file, change);
    }
    for (const [shareId, file] of after) {
      if (before.get(shareId)?.id === file.id || current.get(shareId)?.id !== file.id) continue;
      for (const observer of historyObservers) observer(file, "added");
    }
  } catch { /* A malformed or unavailable list cannot identify a removed record. */ }
});

/** A short code can resolve to any file. Capture just the record IDs until its target is known. */
export function beginFileReceive(shareId?: string, onRemoved?: () => void) {
  const started = Date.now();
  const removals = watchFileRemovals(shareId, onRemoved);
  const records = new Map(listLocalFiles().filter(file => file.shareId && (!shareId || file.shareId === shareId))
    .map(file => [file.shareId, { id: file.id, atStart: true }]));
  let target = shareId;
  const observe: HistoryObserver = (file, change) => {
    const id = file.shareId;
    if (!id || (target && target !== id)) return;
    const known = records.get(id);
    if (change === "added") {
      if (!known && isLocalFile(file)) records.set(id, { id: file.id, atStart: false });
      return;
    }
    if (known && known.id !== file.id) return;
    const created = Date.parse(file.createdAt);
    const dated = Number.isFinite(created) && new Date(created).toISOString() === file.createdAt;
    if (change === "restored") {
      // An already-restored row can also belong to a fresh request after Undo.
      // Only creation strictly after this request proves the deletion was later.
      if (!known?.atStart && dated && created > started) removals.removed(id);
    } else if (known || !dated || created >= started) {
      // While the row is gone, an ambiguous timestamp yields to deletion.
      removals.removed(id);
    }
  };
  historyObservers.add(observe);
  return {
    allows(id: string) {
      const previous = records.get(id);
      return removals.allows(id) && (!previous || getLocalFile(id)?.id === previous.id);
    },
    identify(id: string) { target = id; return removals.identify(id); },
    changed: removals.changed,
    close() { historyObservers.delete(observe); removals.close(); },
  };
}

function putLocalFileNow(file: LocalFile): LocalFile {
  const files = listLocalFiles();
  const index = files.findIndex((entry) => entry.id === file.id);
  if (index < 0) files.unshift(file);
  else files[index] = file;
  writeFiles(files);
  return file;
}

const fileWriter = { rememberShare: rememberShareNow, keepBackedUpFileInList: keepBackedUpFileInListNow, removeLocalFile: removeLocalFileNow };

export function withFileHistoryLock<T>(change: (writer: typeof fileWriter) => T | Promise<T>): Promise<T> {
  return withHistoryLock(LOCAL_FILES_KEY, () => change(fileWriter));
}

function fileMutation<A extends unknown[], T>(change: (...args: A) => T) {
  return (...args: A) => withFileHistoryLock(() => change(...args));
}

export const putLocalFile = fileMutation(putLocalFileNow);
export const createLocalFile = fileMutation(createLocalFileNow);
export const createPastedFile = fileMutation(createPastedFileNow);
export const removeLocalFile = fileMutation(removeLocalFileNow);
export const rememberShare = fileMutation(rememberShareNow);
export const keepBackedUpFileInList = fileMutation(keepBackedUpFileInListNow);
export const refreshLocalFileShares = fileMutation(refreshLocalFileSharesNow);

/** Patch only the fields a user changed, preserving newer fields from another tab. */
export function updateFileDetails(id: string, changes: FileDetails) {
  return withFileHistoryLock(() => {
    const current = getLocalFile(id);
    if (!current) throw new Error("This file was removed from your browser.");
    return putLocalFileNow({ ...current, ...changes });
  });
}

function sameShareSnapshot(current: LocalFile | undefined, previous: LocalFile | undefined) {
  return current?.id === previous?.id && current?.shareId === previous?.shareId &&
    current?.status === previous?.status && current?.share?.token === previous?.share?.token &&
    current?.share?.lastAccessedAt === previous?.share?.lastAccessedAt;
}

/** Apply a completed availability check without recreating entries removed while it ran. */
function refreshLocalFileSharesNow(
  results: ReadonlyMap<string, PublicShare | null>,
  atRequest: ReadonlyMap<string, LocalFile>,
) {
  let changed = false;
  const files = listLocalFiles().map(file => {
    const share = file.shareId ? results.get(file.shareId) : undefined;
    if (share === undefined || !file.shareId || !sameShareSnapshot(file, atRequest.get(file.shareId))) return file;
    if (share === null) {
      if (file.status === "expired") return file;
      changed = true;
      return { ...file, status: "expired" as const };
    }
    if (!file.status && file.share?.token === share.token && file.share.lastAccessedAt >= share.lastAccessedAt) return file;
    changed = true;
    return { ...file, share, status: undefined };
  });
  if (changed) writeFiles(files);
}

// Restore the single entry captured before a backup started. If another tab
// already has it, preserve the latest name, notes, favorite and availability.
function keepBackedUpFileInListNow(snapshot: LocalFile) {
  return getLocalFile(snapshot.shareId || snapshot.id) ?? putLocalFileNow(snapshot);
}

function newLocalFile(values: Partial<LocalFile>): LocalFile {
  return {
    id: crypto.randomUUID(),
    displayName: "",
    notes: "",
    favorite: false,
    createdAt: new Date().toISOString(),
    direction: "seed",
    ...values,
  };
}

function createLocalFileNow(values: Partial<LocalFile> = {}): LocalFile {
  return putLocalFileNow(newLocalFile(values));
}

function createPastedFileNow(file: File) {
  const draft = createLocalFileNow({ displayName: file.name });
  // Keep clipboard payloads in this tab, keyed to their own draft.
  pastedFiles.set(draft.id, file);
  return draft;
}

export function takePastedFile(id: string) {
  const file = pastedFiles.get(id);
  pastedFiles.delete(id);
  return file;
}

// Compute the opaque journal tag before the IndexedDB transaction, whose
// success callback must remove the history entry synchronously.
export async function prepareLocalFileRemoval(file: LocalFile) {
  const tag = file.shareId ? await fileRemovalTag(file.shareId) : undefined;
  return () => removeLocalFileNow(file.id, tag);
}

function removeLocalFileNow(id: string, tag?: string) {
  const files = listLocalFiles();
  const removed = files.find(file => file.id === id);
  writeFiles(files.filter(file => file.id !== id));
  if (removed?.shareId) recordFileRemoval(removed.shareId, tag);
  pastedFiles.delete(id);
}

function rememberShareNow(
  share: PublicShare, direction: LocalFile["direction"] = "receive", draftId?: string,
  details: FileDetails = {}, previousShareId?: string,
): LocalFile {
  const files = listLocalFiles();
  const existing = files.find(file => file.shareId === share.id);
  const candidate = draftId ? files.find(file => file.id === draftId) : undefined;
  // A slow publication may finish after another tab has bound this draft.
  // Only an explicit restore can replace the binding it originally opened.
  const draft = candidate && (!candidate.shareId || candidate.shareId === share.id ||
    candidate.shareId === previousShareId) ? candidate : undefined;
  const file = existing ?? draft ?? newLocalFile({ direction });
  const result: LocalFile = {
    ...file,
    shareId: share.id,
    displayName: file.displayName || share.filename,
    ...(draft && draft.id === file.id ? details : {}),
    share,
    status: undefined,
  };
  // Replace the entry and retire only an actual duplicate draft in one write.
  const remaining = files.filter(entry => entry.id !== result.id && entry.id !== draft?.id);
  writeFiles([result, ...remaining]);
  return result;
}

export async function completeFilePublication(share: PublicShare, draftId: string, details: FileDetails, intent?: ReturnType<typeof beginFileReceive>) {
  await intent?.identify(share.id);
  const bind = () => getLocalFile(draftId) && (!intent || intent.allows(share.id))
    ? rememberShareNow(share, "seed", draftId, details) : undefined;
  // Tabs can complete different hashes for the same draft concurrently.
  return withFileHistoryLock(bind);
}

export function useLocalFiles() {
  const [files, setFiles] = useState<LocalFile[]>([]);
  useEffect(() => {
    const refresh = () => setFiles(listLocalFiles());
    refresh();
    window.addEventListener(changeEvent, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(changeEvent, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);
  return files;
}

export function useLocalFile(id: string) {
  if (/^[a-f0-9]{40}$/i.test(id)) id = id.toLowerCase();
  const files = useLocalFiles();
  const file = files.find((entry) => entry.id === id || entry.shareId === id);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [confirmed, setConfirmed] = useState<{ route: string; share: PublicShare; historyUnavailable: boolean }>();
  const [missing, setMissing] = useState<{ route: string; snapshot?: LocalFile }>();
  const mountedEntry = useRef<{ id: string; observed: boolean; present: boolean }>();
  const hasEntry = Boolean(file);
  const [recheck, setRecheck] = useState(0);
  useEffect(() => {
    const previous = mountedEntry.current;
    if (!previous || previous.id !== id) {
      mountedEntry.current = { id, observed: hasEntry, present: hasEntry };
      return;
    }
    // An already-open tab must check the share again after a deleted local
    // entry comes back, but removing it must not itself reopen a live share.
    if (hasEntry && previous.observed && !previous.present) setRecheck(value => value + 1);
    previous.observed ||= hasEntry;
    previous.present = hasEntry;
  }, [id, hasEntry]);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    setMissing(undefined);
    setConfirmed(undefined);
    const local = getLocalFile(id);
    const shareId = local?.shareId || (/^[a-f0-9]{40}$/i.test(id) ? id.toLowerCase() : undefined);
    if (!shareId) {
      setLoading(false);
      return;
    }
    // Only a mounted, explicitly opened detail page renews the share. Route
    // preloads and sidebar refreshes never call this access action.
    const intent = beginFileReceive(shareId);
    const body = new FormData();
    body.set("intent", "access");
    body.set("shareId", shareId);
    void fetch("/api/files", { method: "POST", body }).then(async (response) => {
      const result: { share?: PublicShare | null } = await response.json();
      await intent.identify(shareId);
      await withFileHistoryLock(() => {
        if (cancelled) return;
        const current = getLocalFile(id);
        if (!intent.allows(shareId) || !sameShareSnapshot(current, local)) {
          // A batch or another tab changed the record during access. Check its
          // new binding before offering a token; a removed entry stays removed.
          if (current) setRecheck(value => value + 1);
          return;
        }
        if (response.ok && result.share?.id === shareId) {
          try {
            rememberShareNow(result.share, local?.direction, local?.id);
            setConfirmed({ route: id, share: result.share, historyUnavailable: false });
          }
          catch {
            setConfirmed({ route: id, share: result.share, historyUnavailable: true });
            setError("This share is available, but this browser could not save it to your history.");
          }
        }
        else if (response.status === 404 || response.status === 410) {
          setMissing({ route: id, snapshot: current });
          if (current && current.status !== "expired") {
            try { putLocalFileNow({ ...current, status: "expired" }); }
            catch { /* The confirmed expiry still applies when the cache is full. */ }
          }
        } else setError("Could not load this share. Please try again.");
      });
    }).catch(() => {
      if (!cancelled) setError("Could not load this share. Please try again.");
    }).finally(() => { intent.close(); if (!cancelled) setLoading(false); });
    return () => { cancelled = true; intent.close(); };
  }, [id, recheck]);
  const verified = confirmed?.route === id ? confirmed : undefined;
  return {
    file, loading, error, expired: missing?.route === id && sameShareSnapshot(file, missing.snapshot),
    verifiedShare: verified?.share,
    publicShare: verified?.historyUnavailable ? verified.share : undefined,
    refresh: () => setRecheck(value => value + 1),
  };
}
