import { useRef, useState } from "react";
import { toast } from "sonner";

export default function DeletedShare({ itemName, onRemove, onRestore, availability }: {
  itemName?: string;
  onRemove?: () => Promise<void>;
  onRestore?: () => Promise<void>;
  availability?: "available" | "missing" | "error";
}) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const act = async (run: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try { await run(); }
    catch (error) { toast.error(error instanceof Error ? error.message : "Could not complete this action."); }
    finally { lock.current = false; setBusy(false); }
  };
  return (
    <section className="deleted-share" aria-labelledby="deleted-share-title">
      <i className="fas fa-trash" aria-hidden="true" />
      <h1 id="deleted-share-title">Content Expired</h1>
      {itemName && <p className="deleted-share-name">{itemName}</p>}
      {onRemove && <div className="file-actions deleted-share-actions">
        <button type="button" disabled={busy} onClick={() => void act(onRemove)}>Delete from my list</button>
        {onRestore && <button type="button" disabled={busy || availability !== "available"} onClick={() => void act(onRestore)}>Restore and share</button>}
      </div>}
      {availability === "missing" && <small>No local copy in this browser.</small>}
      {availability === "error" && <small>Browser storage is unavailable.</small>}
    </section>
  );
}
