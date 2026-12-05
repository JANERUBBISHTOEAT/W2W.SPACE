import { randomInt, randomUUID } from "node:crypto";
import { config } from "dotenv";
import Redis from "ioredis";
import { FIELD_MAX_SIZE, MAGNET_MAX_SIZE, TEXT_MAX_SIZE } from "./constants";
import { normalizeInfoHash } from "./infohash";
import { isTextLanguage, type TextLanguage } from "./text-language";
export { normalizeInfoHash } from "./infohash";

config();
const redis = new Redis({
  host: process.env.REDIS_HOST || "localhost",
  port: Number(process.env.REDIS_PORT || 6379),
});

export const SHARE_TTL_SECONDS = 30 * 24 * 60 * 60;
const PREFIX = "w2w:v2:";
export type ShareKind = "file" | "text";
type SharedRecord = { id: string; token: string; lastAccessedAt: string };
export type FileShare = SharedRecord & {
  magnet: string;
  filename: string;
  size: number;
  type: string;
};
export type TextShare = SharedRecord & { content: string; contentVersion?: string; revision?: number; title?: string; language?: TextLanguage; draft?: true };
export type FileMetadata = { magnet: string; filename?: string; size?: number; type?: string };

export class ShareValidationError extends Error {}
export class ShareConflictError extends Error {}

function checkedString(value: unknown, name: string, limit = FIELD_MAX_SIZE): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > limit) {
    throw new ShareValidationError(`Invalid ${name}`);
  }
  return value;
}

export function parseMagnet(value: unknown): { id: string; magnet: string; filename: string; size: number } {
  const magnet = checkedString(value, "magnet link", MAGNET_MAX_SIZE).trim();
  let url: URL;
  try { url = new URL(magnet); } catch { throw new ShareValidationError("A valid magnet link is required"); }
  if (url.protocol !== "magnet:" || !magnet.startsWith("magnet:?")) {
    throw new ShareValidationError("A valid magnet link is required");
  }
  const hashes = url.searchParams.getAll("xt")
    .filter((topic) => /^urn:btih:/i.test(topic))
    .map((topic) => {
      try { return normalizeInfoHash(topic.slice(9)); }
      catch { throw new ShareValidationError("A valid BitTorrent infoHash is required"); }
    });
  if (!hashes.length || hashes.some((hash) => hash !== hashes[0])) {
    throw new ShareValidationError("One unambiguous BitTorrent infoHash is required");
  }
  const size = Number(url.searchParams.get("xl") || 0);
  return {
    id: hashes[0], magnet,
    filename: checkedString(url.searchParams.get("dn") || "", "filename"),
    size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
  };
}

function recordKey(kind: ShareKind, id: string) { return `${PREFIX}share:${kind}:${id}`; }

// Records and aliases expire at the same Redis-clock instant. The scripts keep
// lookup, edit and renewal atomic, so a stale request cannot resurrect expiry.
const renewLua = `
local timestampPrefix = '{"lastAccessedAt":"'
local function readHeader(key)
  local header = redis.call('GETRANGE', key, 0, 127)
  local stamp, token = string.match(header, '^{"lastAccessedAt":"([%dT:%.Z%-]+)","token":"(%d+)",')
  if stamp and #stamp == 24 then return stamp, token end
  return nil, nil
end
local function expiresAt()
  local now = redis.call('TIME')
  return tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000) + tonumber(ARGV[1])
end
local function renew(key, record)
  local expires = expiresAt()
  local lastAccess = record.lastAccessedAt or ARGV[2]
  if lastAccess < ARGV[2] then lastAccess = ARGV[2] end
  local token = record.token
  -- Keep valid v2 JSON for old readers while giving new readers a bounded
  -- header. Only these two ASCII fields have a prescribed byte layout.
  record.lastAccessedAt = nil
  record.token = nil
  local header = timestampPrefix .. lastAccess .. '","token":"' .. token .. '",'
  if record.size ~= nil then
    -- cjson's 14-digit precision would round accepted safe integer byte sizes.
    header = header .. '"size":' .. string.format('%.0f', record.size) .. ','
    record.size = nil
  end
  local encoded = header .. string.sub(cjson.encode(record), 2)
  redis.call('SET', key, encoded)
  redis.call('PEXPIREAT', key, expires)
  local tokenKey = ARGV[3] .. 'token:' .. token
  redis.call('SET', tokenKey, cjson.encode({kind=ARGV[4], id=record.id}))
  redis.call('PEXPIREAT', tokenKey, expires)
  return encoded
end
`;
// Preserve immutable metadata on repeat publication. Its former code may
// already belong to a different live record after independent key eviction.
const existingPublicationLua = renewLua + `
local function existingPublication()
  local raw = redis.call('GET', KEYS[1])
  if not raw then return nil, nil end
  local record = cjson.decode(raw)
  local owner = redis.call('GET', ARGV[3] .. 'token:' .. record.token)
  if owner then
    local mapping = cjson.decode(owner)
    if mapping.id ~= record.id or mapping.kind ~= ARGV[4] then return record, nil end
  end
  return record, renew(KEYS[1], record)
end
`;
const publishLua = existingPublicationLua + `
local existing, renewed = existingPublication()
if renewed then return renewed end
if redis.call('EXISTS', KEYS[2]) == 1 then return false end
local proposed = cjson.decode(ARGV[5])
if existing then
  existing.token = proposed.token
  return renew(KEYS[1], existing)
end
return renew(KEYS[1], proposed)
`;
const recycleLua = existingPublicationLua + `
local existing, renewed = existingPublication()
if renewed then return renewed end
local record = existing or cjson.decode(ARGV[5])
-- A candidate may have expired while the caller was finding the oldest Share.
for _, token in ipairs(cjson.decode(ARGV[6])) do
  if redis.call('EXISTS', ARGV[3] .. 'token:' .. token) == 0 then
    record.token = token
    return renew(KEYS[1], record)
  end
end
if #KEYS < 3 then return false end
local alias = redis.call('GET', KEYS[3])
if not alias then return false end
local mapping = cjson.decode(alias)
if KEYS[2] ~= ARGV[3] .. 'share:' .. mapping.kind .. ':' .. mapping.id then return false end
local stamp, token = readHeader(KEYS[2])
if not token then
  local raw = redis.call('GET', KEYS[2])
  if not raw then return false end
  local legacy = cjson.decode(raw)
  if legacy.id ~= mapping.id then return false end
  stamp, token = legacy.lastAccessedAt, legacy.token
end
if stamp ~= ARGV[7] or KEYS[3] ~= ARGV[3] .. 'token:' .. token then return false end
record.token = token
redis.call('DEL', KEYS[2], KEYS[3])
return renew(KEYS[1], record)
`;
const accessLua = renewLua + `
local function aliasMatches(token)
  local raw = redis.call('GET', ARGV[3] .. 'token:' .. token)
  if not raw then return ARGV[7] == '' end
  local alias = cjson.decode(raw)
  return alias.kind == ARGV[4] and alias.id == ARGV[8]
end
local mode = ARGV[5]
if mode ~= 'edit' then
  local stamp, token = readHeader(KEYS[1])
  if token then
    if (ARGV[7] ~= '' and token ~= ARGV[7]) or not aliasMatches(token) then return false end
    if mode == 'inspect' then return 1 end
    local expires = expiresAt()
    if stamp < ARGV[2] then redis.call('SETRANGE', KEYS[1], #timestampPrefix, ARGV[2]) end
    redis.call('PEXPIREAT', KEYS[1], expires)
    local tokenKey = ARGV[3] .. 'token:' .. token
    if redis.call('PEXPIREAT', tokenKey, expires) == 0 then
      redis.call('SET', tokenKey, cjson.encode({kind=ARGV[4], id=ARGV[8]}))
      redis.call('PEXPIREAT', tokenKey, expires)
    end
    if mode == 'touch' then return 1 end
    return redis.call('GET', KEYS[1])
  end
end
-- Legacy JSON has no bounded header. Convert it on the first effective
-- access; a passive lookup must not change its payload or expiration.
local existing = redis.call('GET', KEYS[1])
if not existing then return false end
local record = cjson.decode(existing)
if (ARGV[7] ~= '' and record.token ~= ARGV[7]) or not aliasMatches(record.token) then return false end
if mode == 'inspect' then return 1 end
if mode == 'edit' then
  local patch = cjson.decode(ARGV[6])
  if patch.content ~= nil then
    if patch.expectedVersion and patch.expectedVersion ~= (record.contentVersion or '0') then return -1 end
    if patch.content ~= record.content then
      record.content = patch.content
      record.contentVersion = patch.nextVersion
    end
  end
  if patch.title ~= nil then
    if patch.title == '' then record.title = nil else record.title = patch.title end
  end
  if patch.language then record.language = patch.language end
  -- Body, filename and language belong to a single backup snapshot. Redis
  -- orders all successful saves, including those from different clients.
  record.revision = (record.revision or 0) + 1
  record.draft = nil
end
local encoded = renew(KEYS[1], record)
if mode == 'touch' then return 1 end
return encoded
`;
const cancelTextDraftLua = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local record = cjson.decode(raw)
if record.draft ~= true or record.id ~= ARGV[2] then return 0 end
local tokenKey = ARGV[1] .. 'token:' .. record.token
local alias = redis.call('GET', tokenKey)
if alias then
  local mapping = cjson.decode(alias)
  if mapping.kind == 'text' and mapping.id == record.id then
    redis.call('DEL', tokenKey)
  end
end
redis.call('DEL', KEYS[1])
return 1
`;
function argumentsFor(kind: ShareKind) {
  return [String(SHARE_TTL_SECONDS * 1000), new Date().toISOString(), PREFIX, kind];
}
type OldestShare = { key: string; token: string; lastAccessedAt: string; time: number };
async function findOldestShare(): Promise<OldestShare | null> {
  let cursor = "0";
  let oldest: OldestShare | null = null;
  // Only exhaustion needs this scan. Keep it outside Lua so other Redis users
  // can keep working; the final script checks the selected record atomically.
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `${PREFIX}share:*`, "COUNT", 256);
    cursor = next;
    if (!keys.length) continue;
    // Inspect only the bounded header of current records, even when the
    // database contains many large texts. Fetch legacy JSON one at a time.
    for (let offset = 0; offset < keys.length; offset += 128) {
      const batch = keys.slice(offset, offset + 128);
      const headers = redis.pipeline();
      for (const key of batch) headers.getrange(key, 0, 127);
      const results = await headers.exec();
      if (!results || results.length !== batch.length) throw new Error("Unable to inspect share headers");
      const candidates = [];
      for (const [index, [error, raw]] of results.entries()) {
        if (error) throw error;
        if (!raw || typeof raw !== "string") continue;
        const key = batch[index];
        const match = /^(file|text):([^:]+)$/.exec(key.slice(`${PREFIX}share:`.length));
        if (!match) continue;
        const [, kind, id] = match;
        const header = /^{"lastAccessedAt":"([\dT:.Z-]{24})","token":"(\d{1,6})",/.exec(raw);
        let lastAccessedAt, token;
        if (header) {
          [, lastAccessedAt, token] = header;
        } else {
          const value = await redis.get(key);
          if (!value) continue;
          const legacy = JSON.parse(value) as SharedRecord;
          if (legacy.id !== id || !/^\d{1,6}$/.test(legacy.token)) continue;
          ({ lastAccessedAt, token } = legacy);
        }
        const time = Date.parse(lastAccessedAt);
        if (Number.isFinite(time)) candidates.push({ key, kind, id, token, lastAccessedAt, time });
      }
      if (!candidates.length) continue;
      const aliases = await redis.mget(...candidates.map(({ token }) => `${PREFIX}token:${token}`));
      candidates.forEach((candidate, index) => {
        if (!aliases[index]) return;
        const mapping = JSON.parse(aliases[index]!) as { kind: ShareKind; id: string };
        if (mapping.kind !== candidate.kind || mapping.id !== candidate.id) return;
        if (!oldest || candidate.time < oldest.time || (candidate.time === oldest.time && candidate.key < oldest.key)) {
          oldest = candidate;
        }
      });
    }
  } while (cursor !== "0");
  return oldest;
}
async function publish<T extends SharedRecord>(kind: ShareKind, record: Omit<T, "token" | "lastAccessedAt">): Promise<T> {
  const candidates: string[] = [];
  for (let length = 1; length <= 6; length++) {
    const minimum = length === 1 ? 0 : 10 ** (length - 1);
    const token = randomInt(minimum, 10 ** length).toString();
    candidates.push(token);
    const raw = await redis.eval(publishLua, 2, recordKey(kind, record.id), `${PREFIX}token:${token}`,
      ...argumentsFor(kind), JSON.stringify({ ...record, token }));
    if (typeof raw === "string") return JSON.parse(raw) as T;
  }
  for (let attempt = 0; attempt < 32; attempt++) {
    const oldest = await findOldestShare();
    const keys = [recordKey(kind, record.id)];
    if (oldest) keys.push(oldest.key, `${PREFIX}token:${oldest.token}`);
    const raw = await redis.eval(recycleLua, keys.length, ...keys, ...argumentsFor(kind),
      JSON.stringify(record), JSON.stringify(candidates), oldest?.lastAccessedAt || "");
    if (typeof raw === "string") return JSON.parse(raw) as T;
    // Only inconsistent/orphan aliases can occupy every candidate while no
    // live Share exists. Never delete an unrelated key to repair such data.
    if (!oldest) throw new Error("Unable to allocate a unique sharing token");
    // Another request accessed or reclaimed this Share. Select again.
  }
  throw new Error("Unable to allocate a unique sharing token");
}
async function access(kind: ShareKind, id: string, mode: "access" | "touch" | "inspect" | "edit", expectedToken = "", patch = "") {
  return redis.eval(accessLua, 1, recordKey(kind, id), ...argumentsFor(kind), mode, patch, expectedToken, id);
}
const textIdPattern = /^[a-f\d-]{36}$/i;
/** Check the record and its alias together without returning content or renewing either TTL. */
export async function verifyShareToken(kind: ShareKind, id: string, token: string): Promise<boolean> {
  if (!/^\d{1,6}$/.test(token)) return false;
  if (kind === "file") {
    try { id = normalizeInfoHash(id); } catch { return false; }
  } else if (!textIdPattern.test(id)) return false;
  return await access(kind, id, "inspect", token) === 1;
}
async function read<T>(kind: ShareKind, id: string, touch: boolean, expectedToken = ""): Promise<T | null> {
  if (kind === "file") {
    try { id = normalizeInfoHash(id); } catch { return null; }
  } else if (!textIdPattern.test(id)) return null;
  const raw = touch ? await access(kind, id, "access", expectedToken) : await redis.get(recordKey(kind, id));
  return typeof raw === "string" ? JSON.parse(raw) as T : null;
}
export async function publishShare(metadata: FileMetadata): Promise<FileShare> {
  const parsed = parseMagnet(metadata.magnet);
  const size = metadata.size ?? parsed.size;
  if (!Number.isSafeInteger(size) || size < 0) throw new ShareValidationError("Invalid file size");
  return publish<FileShare>("file", {
    id: parsed.id, magnet: parsed.magnet,
    filename: checkedString(metadata.filename ?? parsed.filename, "filename"),
    type: checkedString(metadata.type ?? "", "file type"), size,
  });
}
/** Metadata inspection (sidebar refresh, preload) must never extend a share. */
export async function getFileShares(ids: string[]): Promise<(FileShare | null)[]> {
  const records = await redis.mget(...ids.map(id => recordKey("file", id)));
  return records.map(raw => raw === null ? null : JSON.parse(raw) as FileShare);
}
export function getShare(id: string) { return read<FileShare>("file", id, false); }
export function accessShare(id: string, expectedToken?: string) { return read<FileShare>("file", id, true, expectedToken); }
export function createTextShare(content = "# Welcome to Text Editor\n\nStart typing...", options: { draft?: boolean; title?: string; language?: TextLanguage } = {}) {
  checkedString(content, "text content", TEXT_MAX_SIZE);
  const title = checkedTextTitle(options.title);
  if (options.language !== undefined && !isTextLanguage(options.language)) throw new ShareValidationError("Invalid text format");
  return publish<TextShare>("text", { id: randomUUID(), content,
    ...(title ? { title } : {}), ...(options.language ? { language: options.language } : {}),
    ...(options.draft ? { draft: true as const } : {}) });
}
function checkedTextTitle(title?: string) {
  if (title === undefined) return;
  title = checkedString(title, "text title").trim();
  if (title.length > 80 || /[\r\n]/u.test(title)) throw new ShareValidationError("Invalid text title");
  return title;
}
export async function missingTextShares(ids: string[]) {
  const checks = redis.pipeline();
  for (const id of ids) checks.exists(recordKey("text", id));
  const results = await checks.exec();
  if (!results || results.length !== ids.length || results.some(([error]) => error)) {
    throw new Error("Could not check text shares");
  }
  return ids.filter((_, index) => results[index][1] === 0);
}
export function getTextShare(id: string) { return read<TextShare>("text", id, false); }
export function accessTextShare(id: string) { return read<TextShare>("text", id, true); }
export async function touchTextShare(id: string): Promise<boolean> {
  return textIdPattern.test(id) && await access("text", id, "touch") === 1;
}
export async function editTextShare(id: string, content: string | undefined, title?: string, language?: TextLanguage, expectedContentVersion?: string): Promise<TextShare | null> {
  if (!textIdPattern.test(id)) return null;
  if (content !== undefined) checkedString(content, "text content", TEXT_MAX_SIZE);
  title = checkedTextTitle(title);
  if (language !== undefined && !isTextLanguage(language)) throw new ShareValidationError("Invalid text format");
  const patch = { content, title, language, expectedVersion: expectedContentVersion, nextVersion: randomUUID() };
  const raw = await access("text", id, "edit", "", JSON.stringify(patch));
  if (raw === -1) throw new ShareConflictError("This text has changed since it was opened");
  return typeof raw === "string" ? JSON.parse(raw) as TextShare : null;
}
/** Cancelling a fresh editor can never delete a text saved by another tab. */
export async function cancelTextDraft(id: string): Promise<boolean> {
  if (!/^[a-f\d-]{36}$/i.test(id)) return false;
  return await redis.eval(cancelTextDraftLua, 1, recordKey("text", id), PREFIX, id) === 1;
}
type TokenResult<T> = { type: "file"; share: FileShare } | { type: "text"; share: T } | null;
export function resolveToken(token: string, touch?: boolean): Promise<TokenResult<TextShare>>;
export function resolveToken(token: string, touch: boolean, referenceOnly: true): Promise<TokenResult<Pick<TextShare, "id">>>;
export async function resolveToken(token: string, touch = false, referenceOnly = false): Promise<TokenResult<Pick<TextShare, "id">>> {
  if (!/^\d{1,6}$/.test(token)) return null;
  const raw = await redis.get(`${PREFIX}token:${token}`);
  if (!raw) return null;
  const mapping = JSON.parse(raw) as { kind: ShareKind; id: string };
  if (mapping.kind === "file") {
    const share = await read<FileShare>("file", mapping.id, touch, token);
    return share?.token === token ? { type: "file", share } : null;
  }
  if (mapping.kind === "text") {
    if (referenceOnly) {
      const found = await access("text", mapping.id, touch ? "touch" : "inspect", token);
      return found === 1 ? { type: "text", share: { id: mapping.id } } : null;
    }
    const share = await read<TextShare>("text", mapping.id, touch, token);
    return share?.token === token ? { type: "text", share } : null;
  }
  return null;
}

export async function checkShareStorage() { await redis.ping(); }
