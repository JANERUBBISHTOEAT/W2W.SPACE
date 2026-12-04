export default function DeletedShare({ itemName, message = "This item has been automatically deleted after 30 days without access.", onRemove }: {
  itemName?: string;
  message?: string;
  onRemove?: () => void;
}) {
  return (
    <section className="deleted-share" aria-labelledby="deleted-share-title">
      <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6m5 4v7m4-7v7" />
      </svg>
      <h1 id="deleted-share-title">Content Expired</h1>
      {itemName && <p className="deleted-share-name">{itemName}</p>}
      <p className="deleted-share-message" role="status">{message}</p>
      {onRemove && <div className="file-actions">
        <button type="button" onClick={onRemove}>Delete from my list</button>
      </div>}
    </section>
  );
}
