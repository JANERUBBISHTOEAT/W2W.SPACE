export type FileBackup = { name: string; torrentFile?: Uint8Array; entries: { name: string; path?: string; blob: Blob }[] };

export function filesFromBackup(copy: FileBackup): File[] {
  return copy.entries.map(({ name, path, blob }) => {
    const file = new File([blob], name, { type: blob.type });
    // WebTorrent paths include the torrent root. create-torrent removes that
    // common root itself when rebuilding older backups without metainfo.
    if (copy.entries.length > 1) {
      const prefix = `${copy.name}/`;
      const fullPath = path?.startsWith(prefix) ? path : prefix + (path || name);
      Object.defineProperty(file, "fullPath", { value: fullPath });
    }
    return file;
  });
}
