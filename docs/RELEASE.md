# W2W release and rollback

Set `DEPLOY_SERVER` explicitly to the SSH target, for example
`zheyuan_wei2003@w2w.space`. There is no built-in IP address. When the domain's
A record changes, SSH follows DNS; keep that record pointed at the real origin
server rather than an HTTP-only proxy. Coordinate manual server mutations with
the task owner; the configured Actions workflow authorizes releases on `main`.
The server Compose directory has been confirmed as
`/home/zheyuan_wei2003/CSCC09-24F-Project/remix`; scripts still require an explicit
`DEPLOY_DIR` so operators can check the selected installation. The public health
URL must be confirmed before release.
Ordinary application releases do not change SSH authentication, QQ-bot services, certificates,
proxy images or trust policy, Redis versions, or the production data schema.
The release controller temporarily installs an owned nginx maintenance hook.

## Independent www redirect

The coordinated main push from `1873b14234fda7c15bed43a31f995907f5efd47d`
requests a one-time `--install-www` step in the existing verified bundle.
The runner gates it on this repository, push event, matching revisions, main
ref and exact production health URL. A manual dispatch or subsequent push
does not install it. The app commits first. The www operation reacquires
the same release lock and rechecks the public version before changing routing.
A www error fails the job separately and leaves the committed app in place.
Inspect both results before taking any action. Do not blindly rerun this push.

The independent `w2w-www-redirect` container uses the existing pinned proxy
image as an unprivileged nginx process on the current network. It has no
published ports, Docker socket, application data or certificate mounts.
The existing ACME companion handles issuance and renewal for just
`www.w2w.space`. The www-specific location override sends HTTP and HTTPS
directly to the fixed HTTPS apex with a 308, retaining the original URI.
The dedicated HTTP-01 path stays available. The redirect location disables
access logs and sends no-store and no-referrer. Existing apex logging is unchanged.
Keep this container and the www override when rotating application images.
Coordinate recreation before replacing the Compose network.

For verification, use ordinary TLS validation on both hostnames. Check the
first Location on HTTP and HTTPS for `www.w2w.space/` and a synthetic path
with encoded and repeated parameters. Confirm the apex health revision
and a single homepage canonical. Never publish active share URLs in logs.
The isolated proxy rehearsal uses synthetic certificates and tests HTTP-01
routing. Only production verification proves live issuance.

An unsuccessful verification removes only the exact newly created container,
regenerates and tests the proxy, then removes the unchanged www override
once unreferenced. If interrupted, inspect the service identity and proxy
configuration before recovery. For an intentional rollback under the release
lock, confirm the exact container ID, image and `space.w2w.www-redirect=v1`
label, then remove that ID. Wait for docker-gen to remove the www server and
its include, verify `nginx -t` and the public apex, and remove only the
unchanged `vhost/www.w2w.space_location_override` matching `LOCATION` in
`www_redirect.py`. Leave all certificate and ACME state to the companion.

## GitHub Actions automation

`.github/workflows/deploy.yml` runs on pushes to `main`, or through **Actions →
Deploy W2W → Run workflow** with `main` selected. After acquiring the production
queue slot, the build job checks whether its commit is still the head of `main`.
A superseded run skips the build, smoke test, publication and deployment. For the
current commit, the job validates the code, builds the image, checks it with
disposable Redis and publishes its commit tag.
A fresh runner checks out the same commit and checks the verified revision and
registry digest from the successful build job. It then uses the deployment key to
release that digest through the automatic maintenance window, backup and health
checks. Immediately before sending the release, Actions rechecks the head of
`main` and skips deployment if it advanced. A failed lookup stops the run.
The production concurrency group covers both jobs and retains up to 100 pending
runs. A retry using this workflow joins the queue behind pending releases. Merging into `main`
authorizes an automatic production release.
Pull requests targeting `main` also build the final image. The build job runs
its HTTP smoke checks with disposable Redis, covering versioned health, text
and file routes, Monaco workers, and the bundled WebTorrent and font assets.
Its log reports the image size and the five largest uncompressed layers in
bytes. Registry login, publication and SSH deployment require a `main` release.
PR verification and the production build run the controller/transport unit suite
on Python 3.8.18, matching the production Python minor version.
`W2W_TEST_PYTHON` selects that test interpreter without changing npm's build
toolchain or the server runtime.

Configure these repository **Actions variables** under **Settings → Secrets and
variables → Actions → Variables**:

| Variable | Value |
| --- | --- |
| `DEPLOY_SERVER` | SSH target, e.g. `zheyuan_wei2003@w2w.space` |
| `DEPLOY_DIR` | `/home/zheyuan_wei2003/CSCC09-24F-Project/remix` after confirming the installation |
| `RELEASE_HEALTH_URL` | `https://w2w.space/health` after confirming public routing |
| `DEPLOY_KNOWN_HOSTS` | Trusted OpenSSH `known_hosts` line(s) matching the hostname in `DEPLOY_SERVER` |
| `W2W_IMAGE_REPOSITORY` | Optional; defaults to `zheyuanwei/w2w` |

Configure these repository **Actions secrets**:

| Secret | Value |
| --- | --- |
| `DEPLOY_SSH_KEY` | Private deployment key already authorized for the server account; unencrypted for noninteractive CI |
| `DOCKERHUB_USERNAME` | Docker Hub account with push access to the image repository |
| `DOCKERHUB_TOKEN` | Docker Hub access token with the required push access |

Verify the SSH host fingerprint through an existing trusted connection or the
server console before saving `DEPLOY_KNOWN_HOSTS`; an unverified `ssh-keyscan`
result alone does not establish trust. Store the private deployment key only in
Secrets, never in a variable, source file or log. Only the final release step
receives this key. If SSH configuration is missing, the image can be published
but deployment fails before the server is changed. A DNS/IP change on the same
host normally keeps the same host key; a replacement host requires independently
verifying its new key and updating the pinned record.

The server still needs the reviewed Compose file and runtime `.env` in place;
the workflow deploys the application image and does not synchronize those files.
For manual commands, export the same `DEPLOY_SERVER`, `DEPLOY_DIR` and
`RELEASE_HEALTH_URL` values in your shell. Local validation/build/publish do not
require `DEPLOY_SERVER`.

### Compose settings to review separately

The repository template binds host port 3000 to loopback by default. The
reverse proxy still reaches the app on the Compose network. Review existing
host routing and monitoring before adopting this template on an existing
installation. A published port alone does not establish Internet reachability.
An application image rollout leaves the host Compose file unchanged.

For a coordinated infrastructure change, record approved immutable image
references in `W2W_REDIS_IMAGE` and `W2W_ACME_IMAGE` using
`repository@sha256:<digest>`. Their fallback names preserve prior behavior and
can move. Verify the running versions, Redis persistence compatibility, and
certificate renewal before replacing either service. The disposable Redis
image in CI does not establish which version is running on the host.

## Compatibility and release boundary

- Use the pinned Node 24.22.1 runtime and committed npm lockfile. The image
  target is `linux/amd64`; confirm that matches the deployment host.
- The application image must carry `org.opencontainers.image.revision` and
  `APP_REVISION` equal to its full Git commit. `/health` must return HTTP 200 with
  `{"status":"ok","version":"<full commit>"}` only when Redis is available.
- Review the server's Compose configuration before rollout. The `remix` image
  must use `W2W_IMAGE`. Keep its existing Compose project identity, network,
  volume and proxy routing. Supply `SESSION_SECRET` securely, at least 32
  characters; keep its value out of commands, logs and images.
- The default `.env` in that Compose directory must be a protected, writable
  regular file, without symbolic/hard links or group/other write permission.
  Keep one simple unquoted `W2W_IMAGE` assignment (or omit it so release can add
  it). Other values may use single-line dotenv quoting; multiline values and
  alternate `COMPOSE_FILE`, `COMPOSE_ENV_FILES` or `COMPOSE_DISABLE_ENV_FILE`
  assignments in the shell or `.env` are unsupported and stop before rollout.
- The production Compose template pins the nginx-proxy digest checked by the
  maintenance controller and sets `TRUST_DOWNSTREAM_PROXY=false`. Configure
  `TRUSTED_PROXY_CIDRS` with the running proxy's verified IPv4 address and a
  `/32` prefix, as required by maintenance preflight. The application defaults to trusting no forwarding headers; aliases,
  wildcards and all-address ranges are rejected. Verify nginx overwrites
  `X-Forwarded-Proto` and `X-Forwarded-Host`. Recheck this configuration if proxy
  addresses change. Do not use a broad private range as a convenience exception.
- React Router 7 preserves sharing URLs, resource JSON APIs and Redis records.
  Same-secret signed cookies remain compatible. Its browser data protocol has
  changed: existing Remix 2 tabs must reload once after rollout. Do not keep old
  and new application instances serving incompatible browser data protocols
  interchangeably. No Redis schema migration is needed.
- Sharing is anonymous. The site no longer offers Google sign-in or reads
  legacy login cookies.
- Use the existing Redis image and volume. Do not combine application deployment
  with Redis/proxy upgrades, volume replacement, data migration or image pruning.
- The normal release swaps only `remix`, so a brief application restart is
  expected. Proxy and Redis remain running. This is not a zero-downtime rollout.

The independent [maintenance page](../deploy/maintenance/README.md) is enabled
automatically by `release` after building and publishing have finished. It
returns HTTP 503, including on `/health`, until the new app passes internal
verification. Restoring normal routing must then pass public HTTPS health with
the exact commit before the server marks the release complete. The HTML is the
approved responsive version; the automation does not change it.

## Read-only discovery and prerequisites

Before approving mutations, establish the real absolute Compose directory,
Compose project name, running app/Redis containers, image IDs/digests, host
architecture, available disk/memory, HTTPS hostname and current behavior.
Preserve the existing project identity and automatically loaded Compose override
file. The release script edits only the fixed default `.env`; installations
requiring alternate Compose/environment-file selectors need a separately reviewed
workflow. Stop if the scripts cannot select exactly the existing services.
Do not print full `docker inspect`,
`docker compose config`, `.env` or process environments: they can expose
credentials. Query only specific non-secret fields.

Use an authorized operator's existing SSH credentials on their trusted machine.
Do not copy private keys into the cloud or change SSH authentication as a
release workaround. Verify account isolation and protection of runtime files
with the server owner before deployment; retain host-specific security findings
in the private operational review. This application release does not change
users, groups, sudo policy or file permissions.

The deployment host needs Bash, Docker with Compose v2, Python 3, `flock` and
`sha256sum`. Local publishing needs Docker Buildx and existing registry access.
SSH uses existing credentials, batch mode and strict host-key checking; resolve
missing access/host trust instead of weakening checks. The scripts do not
provision a new server or synchronize its checkout. Put the reviewed Compose file
and secure runtime configuration in place before rollout. Preserve the previous
configuration separately if it changes.

## Prepare and publish the exact release

Finish and commit the reviewed code first. `verify` refuses tracked/untracked
changes, runs frozen installation, typecheck, lint, build and tests, and records
the validated commit in local Git metadata. `build` runs that validation and
builds/loads an image tagged by the full commit; it does not push or deploy.

```bash
./deploy-auto.sh build
```

Before publishing, run the built image against an isolated Redis instance and
exercise anonymous sessions, text create/save/read/share, file-token resolution,
deletion/undo and relevant authorization failures. Verify `/health` returns the
built revision. Separately test browser/WebRTC and OAuth if those are release
acceptance criteria. Record passed, failed and not-run checks; a build alone is
insufficient. After artifact validation and publication authorization:

```bash
./deploy-auto.sh publish
```

This publishes the commit tag and prints the matching immutable reference to
standard output. The default repository is `zheyuanwei/w2w`. Set
`W2W_IMAGE_REPOSITORY` to select another approved repository.
Existing proxy and CA trust are preserved during builds; TLS verification stays
enabled.

Pull requests build the full runtime, smoke test it with Redis and exercise the
OCI layer checker with synthetic images. On current `main`, successful commit
verification precedes Docker Hub login so the builder can read the private
production donor. Actions enables `W2W_REUSE_DEPLOYED_RUNTIME=1` for this
authenticated build. For the
reviewed Dockerfile, npm manifests, Docker ignore file and exact upstream Node
image, it reuses the immutable image deployed at `1918021`. The build replaces
the application directories and server modules in one layer. Each eligible
release starts from that same image. A changed input selects a full build.
Custom image repositories also use the full build with their own credentials.
Keep the recorded input fingerprint tied to that reviewed release. Renew it
only after verifying the runtime recipe and dependencies against a new
independently built and deployed donor.

Before the main release's Redis smoke test, the runner verifies the complete deployed layer
prefix, prints the new blob digests and measures the compressed download plus
unpacked tar bytes. The limit for this reuse path is 16 MiB. Publication
preserves the OCI manifest and checks its digest at the registry. Local builds
use the full Dockerfile by default. Reproducing the Actions reuse path also
requires Skopeo and a Buildx builder with an OCI exporter.

## Coordinated rollout

Export `DEPLOY_DIR` as the confirmed **absolute** Compose directory and
`RELEASE_HEALTH_URL` as the confirmed public HTTPS `/health` URL. Do not use
placeholder values for a real deployment. Export `RELEASE_IMAGE` as the published
digest reference, then run only after coordination:

```bash
W2W_RELEASE_APPROVED=1 ./deploy-auto.sh release
```

The script checks the clean, locally verified commit and packages a fixed list
of seven public Git blobs including the release, maintenance and www controllers, HTML,
two nginx snippets, and `remix/update.sh`. A bounded plain USTAR archive and its
manifest have separately pinned SHA-256 checksums. The receiver rejects extra,
duplicate, linked or ambiguous paths before staging source in an exclusive
private directory. It never transfers `.env`, credentials or runtime data and
does not alter the server checkout. The server requires Python 3.8 or newer.

The server controller holds the shared release lock through maintenance enable,
the update and any recovery, and public verification. It refuses an existing
manual maintenance window or an unfinished foreign transaction. Its updater
inherits the same verified lock descriptor; it cannot release the outer lock.
The server script verifies image selection/revision, records the previous app image ID and
available registry digests, and keeps a rollback tag. Release records default to
`$HOME/.local/state/w2w-releases` with restrictive permissions.
`W2W_RELEASE_STATE_DIR` can select another protected location when invoking
`update.sh` directly on the server.

Before replacing the app, it snapshots Redis to an RDB, records its checksum,
checks the format, and rehearses loading it with the **existing Redis image** in
a disposable container with networking disabled and a read-only backup mount.
The production volume is never mounted into that rehearsal. Redis authentication
must already be available securely to `redis-cli`; never put a password in
command arguments. Backup/restore failure stops the rollout. Ensure there is
enough disk/memory for the backup and temporary Redis before approving it.

After backup verification, the script atomically updates only `W2W_IMAGE` in the
default `.env`, preserving its other bytes, line endings, owner, group, mode and
extended attributes. A temporary file in the same directory is flushed and
renamed over `.env`; no full environment backup is retained in release records
or printed. The script checks Compose with `W2W_IMAGE` unset and allows only the
`remix.image` field to change; proxy, trust, Redis and other settings must match.

The replacement uses `compose up -d --no-deps --pull never --no-build remix`
without a shell image override. The script verifies the running image ID,
`/health` revision and the default image selection. Failed persistence,
replacement or internal health triggers app-only rollback and a failing exit
status. Recovery uses the actual pre-release container image, even if the old
default `.env` selected a different stale image. If persistence or Docker is also
unavailable during rollback, the script reports incomplete recovery and retains
the record; it does not claim success.

When internal verification succeeds, the controller removes its maintenance
hook and anchor, regenerates/tests/reloads nginx, and checks public HTTPS health
and the exact version while still holding the lock. This is the server's commit
point. An error after public restoration that only concerns deleting an already
unused owned asset is a cleanup warning, not a failed deployment.

On an update failure, the controller first checks whether the updater recovered
the exact previous runtime and default image. Otherwise it requests rollback
using only this transaction's recorded release directory. Maintenance closes
only after that recovered revision passes internal and public checks; the
release still exits unsuccessfully and reports recovery. Failed recovery keeps
the maintenance response and a failing result. A new-version public failure
first reinstates and verifies maintenance before attempting rollback. Existing
Redis data is never rolled back. Deployment acceptance also requires the normal
bounded user-flow smoke test.

SSH disconnection, timeout or a killed process can leave the outcome unknown.
The client never automatically resends a release. Inspect the exact transaction,
maintenance record, running image and persisted default before recovery. An
unfinished transaction blocks automatic takeover even when a process lock is
available: Docker may still be completing an already submitted operation.
SIGKILL, a host outage and disk failure cannot be made atomic by a shell trap.
Do not delete the state, lock, hook or anchor to bypass this protection. Retain
the staged source bundle with its recovery records until the incident is closed.

Keep the printed release record, published digest, previous image ID, validation
results and release time. No image or backup pruning occurs. After a successful
release, ordinary Compose configuration/recreation selects the verified digest
from `.env`; `current-image` records the same reference. An explicit
`W2W_IMAGE=... docker compose ...` remains available for a separately coordinated
override and does not alter the persisted default.

The record's `status` distinguishes pending release/rollback from verified
completion. Updating a file and replacing a container cannot be one atomic
operation: a killed process or host outage can interrupt between them. Before
recovery, inspect that record, the actual running image and the default Compose
image with the shell override unset; do not infer success from a pending record.
Use the coordinated rollback below to restore the recorded previous runtime and
its persisted default, then verify public health.

## Application rollback

Export `RELEASE_RECORD` as the exact absolute record directory printed before
rollout, and retain the same confirmed `DEPLOY_DIR`. After coordinating rollback:

```bash
W2W_RELEASE_APPROVED=1 ./deploy-auto.sh rollback
```

Rollback persists the previous runtime's immutable registry reference when it
still resolves to the recorded **image ID**, or uses that local image ID as the
fallback (also supporting older release records). It recreates only `remix` and
verifies that exact image, app health and the default Compose selection without
a shell override. For a legacy image without a valid revision
label, it verifies the exact image ID and rendered homepage, explicitly
reporting that endpoint-based version verification is unavailable. Verify public
HTTPS and expected user behavior manually before closing rollback. Keep
Redis/proxy unchanged and preserve new user data; rollback never restores an
older database automatically.

Both release and manual rollback use the SSH host's local Docker socket.
A stopped or missing app can be recreated from the release record. If that
attempt fails, the failed record and selected image are available for inspection.
When an app was running before rollback, the script also attempts to restore its
actual image and default if the rollback fails after changes have begun.
It still exits unsuccessfully and records `rollback-failed-restored` only when
that recovery verifies. If recovery also fails, retain the record and inspect
both selections before another coordinated operation.

## Backup recovery boundary

The record contains `redis.rdb`, its SHA-256 checksum, the original Redis image ID
and prior application references. RDB files contain user data. Restrict access
to the release operator and record the backup owner, retention period, disposal
procedure and last recovery check. Share expiry after 30 idle days does not
expire these files. The isolated restore rehearsal verifies loadability before
rollout. An application release never prunes historical backups.

Production data restoration is a separate, coordinated recovery operation.
Retain the current volume and quiesce all writers; inspect actual Redis `dir`,
`dbfilename` and AOF settings without exposing credentials. Rehearse recovery with
the recorded Redis version and a separate volume. An RDB copy alone does not
replace enabled AOF safely. Do not delete/overwrite production volumes or AOF
files through this release script. Confirm the specific recovery plan, expected
data loss window and rollback volume before switching to recovered data.
