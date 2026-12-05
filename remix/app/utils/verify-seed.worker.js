import bencode from "bencode";
import createTorrent from "create-torrent";

// Hash browser Files with the same create-torrent version and name used by
// WebTorrent. This worker has no torrent client, peer connections or storage.
self.onmessage = async ({ data: { files, paths, name } }) => {
  try {
    // Structured cloning preserves the File, but not its custom directory path.
    files.forEach((file, index) => {
      if (paths[index]) Object.defineProperty(file, "fullPath", { value: paths[index] });
    });
    const metadata = await new Promise((resolve, reject) =>
      createTorrent(files, { name, announce: [] }, (error, bytes) => error ? reject(error) : resolve(bytes)),
    );
    const info = bencode.encode(bencode.decode(metadata).info);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", info));
    self.postMessage({ hash: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Could not read the selected file." });
  }
};
