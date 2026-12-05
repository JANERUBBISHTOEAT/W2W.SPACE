import bencode from "bencode";
import createTorrent from "create-torrent";

async function sha1(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
}

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

// Keep the original info dictionary intact, including private flags, per-file
// metadata and directory layout. Piece hashes cover the concatenated files.
async function verifyOriginal(files, torrentFile, expected) {
  const { info } = bencode.decode(torrentFile);
  const hash = hex(await sha1(bencode.encode(info)));
  if (hash !== expected) throw new Error("The saved torrent metadata does not match this share.");
  const lengths = info.files ? info.files.map(file => file.length) : [info.length];
  const wrongFile = "Please select the originally shared file.";
  if (files.length !== lengths.length || files.some((file, i) => file.size !== lengths[i])) {
    throw new Error(wrongFile);
  }
  const pieceLength = info["piece length"];
  const bytes = new Blob(files);
  if (!Number.isSafeInteger(pieceLength) || pieceLength < 1 ||
      !(info.pieces instanceof Uint8Array) || info.pieces.length !== 20 * Math.ceil(bytes.size / pieceLength)) {
    throw new Error("The saved torrent has invalid piece metadata.");
  }
  for (let offset = 0, index = 0; offset < bytes.size; offset += pieceLength, index += 20) {
    const digest = await sha1(await bytes.slice(offset, offset + pieceLength).arrayBuffer());
    if (digest.some((value, i) => value !== info.pieces[index + i])) throw new Error(wrongFile);
  }
  return hash;
}

self.onmessage = async ({ data: { files, paths, name, torrentFile, expected } }) => {
  try {
    if (torrentFile) {
      self.postMessage({ hash: await verifyOriginal(files, torrentFile, expected) });
      return;
    }
    // Structured cloning preserves the File, but not its custom directory path.
    files.forEach((file, index) => {
      if (paths[index]) Object.defineProperty(file, "fullPath", { value: paths[index] });
    });
    const metadata = await new Promise((resolve, reject) =>
      createTorrent(files, { name, announce: [] }, (error, bytes) => error ? reject(error) : resolve(bytes)),
    );
    const info = bencode.encode(bencode.decode(metadata).info);
    self.postMessage({ hash: hex(await sha1(info)) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Could not read the selected file." });
  }
};
