export default function DeletedShare({ itemName, onRemove }: {
  itemName?: string;
  onRemove?: () => void;
}) {
  return (
    <section className="deleted-share" aria-labelledby="deleted-share-title">
      <i className="fas fa-trash" aria-hidden="true" />
      <h1 id="deleted-share-title">Content Expired</h1>
      {itemName && <p className="deleted-share-name">{itemName}</p>}
      {onRemove && <div className="file-actions">
        <button type="button" onClick={onRemove}>Delete from my list</button>
      </div>}
    </section>
  );
}
