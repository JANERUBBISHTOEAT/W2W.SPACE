/** A magnet's tracker list, display name and query order are not its identity. */
export function normalizeInfoHash(value: string): string {
  if (/^[a-f\d]{40}$/i.test(value)) return value.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(value)) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0;
    let accumulator = 0;
    const bytes: number[] = [];
    for (const character of value.toUpperCase()) {
      accumulator = (accumulator << 5) | alphabet.indexOf(character);
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((accumulator >>> bits) & 255);
      }
    }
    return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  throw new Error("A valid BitTorrent infoHash is required");
}

// URLSearchParams encodes the colons in xt, while WebTorrent expects the
// literal urn:btih: prefix. Preserve all other parameters and their ordering.
export function normalizeMagnet(value: string) {
  if (!value.startsWith("magnet:?")) throw new Error("A valid magnet link is required");
  const query = value.slice("magnet:?".length).split("#")[0];
  const params = new URLSearchParams(query);
  const hashes = params.getAll("xt").filter(topic => /^urn:btih:/i.test(topic))
    .map(topic => normalizeInfoHash(topic.slice(9)));
  if (!hashes.length || hashes.some(hash => hash !== hashes[0])) {
    throw new Error("One unambiguous BitTorrent infoHash is required");
  }
  const id = hashes[0];
  const fields = query.split("&").map(field => {
    const topic = new URLSearchParams(field).get("xt");
    return topic && /^urn:btih:/i.test(topic) ? `xt=urn:btih:${id}` : field;
  });
  return { id, magnet: "magnet:?" + fields.join("&"), params };
}

