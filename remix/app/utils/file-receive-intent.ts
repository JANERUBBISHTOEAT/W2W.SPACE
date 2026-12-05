// Keep a bounded window to bridge queued storage events from another tab.
// A new epoch distinguishes site storage that was cleared and then reused.
const key = "w2w.file-removals.v1";
const limit = 32;
type Journal = { epoch: string; revision: number; tags: string[] };
function parse(value: string | null): Journal | undefined {
  if (!value) return;
  const log = JSON.parse(value);
  if (log && typeof log.epoch === "string" && Number.isSafeInteger(log.revision) && Array.isArray(log.tags)) return log;
}
function read(): Journal | undefined {
  try { return parse(localStorage.getItem(key)); }
  catch { return undefined; }
}

export async function fileRemovalTag(shareId: string): Promise<string | undefined> {
  try {
    // A stored tag cannot be used as a magnet or a public file URL.
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(shareId));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  } catch { return undefined; }
}

type Observer = { observe: (log: Journal | undefined, fromDisk: boolean) => void; local: (id: string) => void };
const observers = new Set<Observer>();
if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("storage", event => {
    if (event.key !== key && event.key !== null) return;
    const current = read();
    let next: Journal | undefined;
    try { next = parse(event.newValue); } catch { /* Re-read the current journal. */ }
    // Old events can arrive after a fresh receive (including after a clear).
    if (next && current && next.epoch === current.epoch && next.revision <= current.revision) {
      for (const observer of observers) observer.observe(next, false);
    } else {
      for (const observer of observers) observer.observe(current, true);
    }
  });
}

// Called inside the same file-history lock as a successful removal.
export function recordFileRemoval(shareId: string, tag: string | undefined) {
  let next: Journal | undefined;
  if (tag) {
    try {
      const previous = read();
      const log = {
        epoch: previous?.epoch ?? crypto.randomUUID(),
        revision: (previous?.revision ?? 0) + 1,
        tags: [...(previous?.tags ?? []).slice(1 - limit), tag],
      };
      localStorage.setItem(key, JSON.stringify(log));
      next = log;
    } catch { /* Local operations still see the removal if storage cannot accept the journal. */ }
  }
  for (const observer of observers) {
    observer.local(shareId);
    if (next) observer.observe(next, false);
  }
}

export function watchFileRemovals(shareId?: string, onRemoved?: () => void) {
  let observed = read();
  let target = shareId;
  let tag: string | undefined;
  let identifying: Promise<void> | undefined;
  let invalid = false;
  let closed = false;
  const removedTags = new Set<string>();
  const localIds = new Set<string>();
  const invalidate = () => {
    if (invalid || closed) return;
    invalid = true;
    onRemoved?.();
  };
  const observe = (log: Journal | undefined, fromDisk: boolean) => {
    if (closed || invalid) return;
    if (observed && (log?.epoch !== observed.epoch || (fromDisk && log.revision < observed.revision))) {
      invalidate();
      return;
    }
    const count = (log?.revision ?? 0) - (observed?.revision ?? 0);
    if (!log || count <= 0) return;
    observed = log;
    if (count > log.tags.length) return invalidate();
    for (const removed of log.tags.slice(-count)) {
      if (!tag) removedTags.add(removed);
      else if (tag === removed) invalidate();
    }
  };
  const local = (id: string) => {
    if (target === id) invalidate();
    else if (!target) localIds.add(id);
  };
  const observer = { observe, local };
  observers.add(observer);
  return {
    removed: local,
    identify(id: string) {
      target = id;
      return identifying ??= fileRemovalTag(id).then(value => {
        tag = value;
        observe(read(), true);
        if (localIds.has(id) || (tag && removedTags.has(tag))) invalidate();
        localIds.clear();
        removedTags.clear();
      });
    },
    allows(id: string) {
      observe(read(), true);
      return !closed && !invalid && !localIds.has(id);
    },
    changed() {
      observe(read(), true);
      return invalid || localIds.size > 0 || removedTags.size > 0;
    },
    close() { closed = true; observers.delete(observer); },
  };
}
