# Anonymous shares

Files use one global Share per normalized BitTorrent v1 infoHash. Hex and base32
hashes normalize to lowercase hex; tracker parameters and magnet query order do
not create another Share. A Share stores the magnet and original file metadata,
a token of 1–6 digits, and `lastAccessedAt`. It has no owner, uploader, account ID, or
reverse reference to personal files. Publishing the same torrent reuses its
Share and token; it never replaces the original metadata. New tokens start with
one random one-digit candidate. If it is occupied, allocation tries one random
two-digit candidate, then three digits, up to six. Each collision increases the
length immediately, even if other codes of the same length are still free. If
all six candidates collide, allocation removes the live Share with the earliest
`lastAccessedAt` across both files and texts and reuses its token. This selection
is global, not limited to the six colliding candidates. The old Share and its
alias are replaced atomically; an intervening access causes selection to retry.
New random candidates do not add leading zeroes; `0` is a valid one-digit code.
Reused tokens retain their exact spelling, including older codes with leading
zeroes. Other existing Shares keep their tokens unchanged.

Pasting a token starts receiving immediately. Typed tokens of one to five digits
wait for Enter; a complete six-digit token starts after a short pause. This keeps
a short token from being received while the user is still typing a longer one.

A personal File lives in browser local storage (`w2w.files.v1`): its local ID,
`shareId`, display name, notes and favorite are private to that browser. A cached
public Share and local seed/receive direction support display without creating
ownership. Removing a File never changes its public Share. There is no login or cross-device sync.
Clearing site storage removes this browser's personal records and backups.

Before hashing finishes, a random local draft ID provides `/files/:id/edit`.
There is no server draft or provisional token. Publishing a valid magnet binds
the local File to its canonical infoHash and changes the page URL to
`/files/:infoHash`. This URL works in another browser. The short token is an
atomically allocated alias of that same Share, not a second file identity.

Text uses a single TextShare: random stable ID, content, optional custom title, optional editor language, token and
`lastAccessedAt`. Anyone with its link can read or edit. Equal content does not
merge documents. Newly created empty texts additionally have `draft: true` until
the first successful Save, which removes that flag atomically. Explicit Cancel
deletes an unsaved draft and its matching token alias. Cancel cannot delete an
already saved text, including one saved by another tab in the meantime. Existing
texts without the flag are treated as saved. Delete on a saved text removes this browser’s history and local backup. It leaves
the shared document and token available to others.

The text filename can be edited above the document and saved with the Save button or
the editor shortcut. The custom title is separate from the body and does not alter
the share URL or token. Older texts without a custom title use the first nonblank
line; clearing the custom title returns to that default. Save also persists any
changed editor language, and opening the same link in another browser restores
that language. Older shares default to Markdown.

Saving or opening a published text records a summary in this browser's local storage
(`w2w.texts.v1`) and displays it in the sidebar. Repeated saves update the same
entry; cancelled drafts and failed saves do not add history. Summaries contain
only the ID, token, displayed title and timestamps, never the text
body. History checks annotate text IDs that Redis confirms no longer exist,
and never renew their lifetime. Unavailable checks leave the history unchanged.
An expired item stays visible and opens the shared Content Expired screen. The
history creates no server-side user collection or ownership.

Both kinds expire after 30 days without effective access. Publishing, explicit
receiving/viewing and saving text renew the Share and token together. Sidebar
refreshes, GET metadata, router preload/revalidation and peer heartbeats do not.
Redis Lua operations make existence checks, updates and expiry atomic; a late
read or save cannot resurrect an expired Share. Personal Files remain visible
as expired after the resource disappears. Short tokens can be reused after
expiry or collision-driven eviction. Eviction also removes the old Share's
canonical URL; it does not remove browser-local Files or stop an ongoing peer
transfer. A token is a convenience code, not authentication or an encryption
secret.

Only the six-collision fallback scans Share records, in batches outside Lua to
avoid blocking Redis for a full-database scan. The final Lua operation rechecks
the requested Share, candidate availability, the victim's last access time and
its alias before replacing anything. No new age field or Redis index is needed.

## Browser copies and recovery

IndexedDB stores the latest saved/opened text contents, title and editor format,
and files that were seeded or fully received in this browser. The scope is that
browser profile and site, not other browsers or devices. Text drafts and
partial transfers do not count as recoverable copies. Browser storage limits,
site data removal or private browsing can prevent retention; there is no
synchronized backup. A historically expired item with no local bytes cannot be
recovered.

On a live share, removing a personal record leaves the public share available.
A later visit or a pending backup of the latest saved text may add that text to
history again. Older revisions cannot replace a newer saved version. Receiving
a file again or uploading it again is a new action.

On an expired item, **Delete Permanently** removes history and the IndexedDB
copy. For a file it also stops matching transfers in updated tabs of this
browser profile, releases download links and clears matching browser file
pieces. Close any tabs still running an earlier build. If cleanup fails, close
other W2W tabs and retry. Independently saved downloads and copies on other
devices remain. Small revision and removal markers prevent delayed operations
from putting deleted content back.

A failed save leaves unsent edits in the open editor. Keep the tab open and
retry after reconnecting. Reloading or closing the tab can lose those edits.
If a newer text backup arrives while an older copy is being restored, both the
newer local copy and the newly published link are kept.

Restore and share explicitly publishes a new text link, or seeds the saved
file bytes from this browser and registers the file share again. The same file
can retain its content-based URL, but the prior short token is not guaranteed.
Other peers still need an online seed, and file bytes are not uploaded to the
central server. An unsuccessful restore leaves the existing local copy in place.

New file backups include the original torrent metadata. Reseeding checks the
local bytes against its piece hashes offline, then serves the original directory
layout and infoHash, including for magnets created by other BitTorrent clients.
Older backups contain only names, paths and bytes. Restoring those backups
rebuilds a torrent, which can have a different infoHash if the original used
custom piece sizes or other metadata.

## API examples

No session cookie is needed. Replace the example infoHash with a real torrent's
hash and metadata. These commands target a local development server.

```bash
curl -X POST http://127.0.0.1:5173/api/new/token \
  --data-urlencode 'intent=acquireToken' \
  --data-urlencode 'magnet=magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' \
  --data-urlencode 'filename=example.txt' --data 'filesize=12&filetype=text/plain'
curl 'http://127.0.0.1:5173/api/files?shareId=0123456789abcdef0123456789abcdef01234567'
curl -X POST http://127.0.0.1:5173/api/files \
  --data 'intent=access&shareId=0123456789abcdef0123456789abcdef01234567'
curl -i -X POST http://127.0.0.1:5173/api/new/text
```

`acquireToken` returns `{share, shareId, fileId, token, magnet, type, intent}`;
`fileId` is a compatibility alias of the canonical `shareId`. `acquireMagnet`
accepts a token of 1–6 digits and returns the same file fields or `{type:"text",
textId}`. `GET /api/files` and POST `intent=access` return `{share}`; an expired
or missing ID returns 404. Personal edits and deletion have no server mutation.

## Deployment and old data

This version starts a new Redis namespace: `w2w:v2:share:file:*`,
`w2w:v2:share:text:*`, and `w2w:v2:token:*`. Previous user histories and old token
links are intentionally not migrated. No deployment-time flush or full-database
scan is required. Existing `user:*`, `unifiedTokenMap`, and undo keys may remain
in Redis, but the application neither reads nor updates them. Old login
challenge keys are no longer used.

If a complete database reset is desired, stop application writes, verify the
Redis instance/database belongs exclusively to W2W, and reset that database with
`redis-cli -h <verified-host> -p <verified-port> -n <verified-db> FLUSHDB`, then
restart the application. This destroys legacy data and current Shares; it is
not a migration step and must not target a shared Redis database. Browser local
Files are independent and are not removed by a server reset.
