# files

A dependency-free Node CLI for authenticated file transfers through a **separately
deployed files service**. It does not deploy a server, install services, open
ports, launch a browser, or authenticate as a side effect of installation.

Requires **Node.js >=22.12**, macOS or Linux, a reachable service, and an account
authorized by that service. The CLI uses Node built-ins only at runtime.

## Install and updates

GitHub Actions bundles the CLI into one file and publishes it to the rolling
[`files-cli` release](https://github.com/lordbagel42/agent-tools/releases/tag/files-cli)
on every change to `main`. Install it into `~/.local/bin` (or `FILES_INSTALL_DIR`):

```sh
curl -fsSL https://github.com/lordbagel42/agent-tools/releases/download/files-cli/install.sh | sh
```

The installer keeps the bundle at `~/.local/share/agent-tools/files/files.mjs`
(or under `XDG_DATA_HOME`) and links `files` to it. It refuses to replace any
other `files`, such as a `tools install files` link. **Release builds update themselves:** while a
command runs, the CLI checks the release's `manifest.json` (at most every five
minutes) and, when a new build exists, downloads it, verifies its SHA-256
against the manifest, and renames it over the installed bundle. The command's
output is unchanged; the new build runs from the next command, and a note goes
to stderr. An unreachable GitHub is silent and never fails a command. A build
that cannot be installed, for example because the directory is read-only, is
reported as `auto-update skipped`.

- `files update` checks and installs now; `files --version` prints the build.
- `FILES_NO_UPDATE=1` turns automatic updates off.
- The update check keeps a timestamp in `~/.cache/agent-tools/files` (macOS:
  `~/Library/Caches/agent-tools/files`).
- Updating trusts this repository's GitHub releases, the same as `tools update`
  trusts its source. The checksum detects corruption, not a compromised release.
- Source checkouts and `tools install files` copies never update themselves;
  use Git or `tools update`.

## Build and run

From the repository root:

```sh
npm ci --ignore-scripts
npm run build --workspace @agent-tools/files
node packages/files/dist/cli.js --help
```

The package exposes the `files` npm executable. In a source checkout you can also
run `node packages/files/src/cli.js`. Build output stays in the package's ignored
`dist/`; no global installation or deployment is performed by these commands.

```sh
files login                     # https://files.raygen.dev
files login --server https://files.example.com   # your own deployment
# Open the printed URL yourself and approve the displayed code.
files status
files upload ./report.pdf --expires 24h
files list
files list --cursor 'cursor-from-previous-response'
files download 1b5b1b96-9572-4fb4-af3a-b08fae1c81c7   # saves ./report.pdf
files download 1b5b1b96-9572-4fb4-af3a-b08fae1c81c7 --output ./received.pdf
files upload ./report.pdf --private  # no public link
files share 1b5b1b96-9572-4fb4-af3a-b08fae1c81c7
files unshare 1b5b1b96-9572-4fb4-af3a-b08fae1c81c7
files delete 1b5b1b96-9572-4fb4-af3a-b08fae1c81c7
files logout
```

- On a terminal, commands print a readable summary: the file ID, its public link
  when there is one, sizes in KiB/MiB/GiB, and expiry as relative and local time.
  When stdout is not a terminal, or with `--json`, each successful command emits
  one JSON object instead, described below; scripts and agents should rely on it.
  `NO_COLOR` turns off colors. Help is plain text. Login instructions and errors
  go to stderr. Tokens and device secrets are not output.
- `status` emits `{ "authenticated": false }` without saved or environment
  credentials, otherwise queries the service. It never prints the raw session response.
- Upload/download emit `{ "file": { ...metadata } }`; download also includes the
  absolute `output` path. File timestamps are epoch milliseconds. Metadata carries
  the uploaded file's original basename as `name`, and `public` (on servers
  supporting links) says whether any public link is active.
- List returns one page as `{ "files": [...], "nextCursor": "..." | null }`.
  It does not automatically fetch subsequent pages.
- Expiry accepts integer seconds or the suffixes `s`, `m`, `h`, `d`: for example
  `60`, `90s`, `30m`, `24h`, `7d`. The range is 60 seconds to 30 days inclusive;
  default is 24 hours. The CLI has **no file size limit** of its own; see
  [limits](#transfer-integrity-and-limits) for the service's.
- File identifiers must be UUIDs, not URLs. Without `--output`, download saves
  into the current directory under the remote name made safe: path separators
  become `_`, control and bidirectional characters are removed, leading dots
  and dashes become `_` (so `.git`, `..` or `-rf` cannot appear), and names are capped at 255
  bytes. An empty result becomes `file-<id>`. Existing files are never
  overwritten in either mode; the command fails instead.
- `upload` and `share ID` emit a public link (`{ "url": ... }`) that
  anyone can download without credentials in a browser, or with `curl -fOJ <url>`
  (curl saves an ASCII-safe form of the name; browsers keep the full name).
  Links are 256-bit capabilities: treat them like passwords. They stop working
  when the file expires or is deleted, or after `unshare ID`, which revokes every
  link for that file. Each `share` creates an additional link; the service stores
  only link hashes, so a lost link cannot be shown again, only replaced.
  Uploads are public by default; `upload --private` creates no link (`--public`
  is still accepted). Against a service without links, a default upload stores
  the file and then fails with its ID; use `--private` there.
- Exit codes: 0 for success, 1 for errors, 130 for SIGINT, 143 for SIGTERM.
  Commands report errors without printing remote error bodies or native exception
  messages containing user paths. JSON escapes terminal controls.

For an explicitly chosen local development server only:

```sh
files login --server http://127.0.0.1:8787 --allow-http
```

HTTPS is otherwise mandatory. `--allow-http` allows literal `127.x.x.x` or `::1`
addresses, not `localhost`, integer/octal IPv4 forms, or other hosts. The chosen
origin and this development allowance are saved with the login. Service origins
cannot include credentials, paths, queries, or fragments. Verification links must
use exactly the chosen origin; all HTTP redirects are rejected.

## Unattended agents and Orbs

An operator can provision a revocable machine token using the
[server instructions](../files-server/README.md#machine-access). Inject it as
`FILES_TOKEN` through your secret manager, with `FILES_SERVER` set to the exact
HTTPS service origin. In Amp, use a **personal secret** for `FILES_TOKEN` and a
personal environment variable for `FILES_SERVER` so new Orbs receive both.
Existing Orbs need their environment refreshed before they see new values.

With both present, `files status`, upload, download, list and delete use the
environment credentials without browser approval or reading/writing local login
state. They override saved credentials, including an expired saved login. A
partial, empty or invalid pair fails instead of falling back to another login.
HTTPS is mandatory even for loopback environment authentication. Never pass
tokens in command arguments, shell literals, chat, logs or committed config.

`files status` verifies the token with `GET /api/status`; it reports no token or
user information, and `expiresAt: null` means no local expiry is available.
Machine tokens have no automatic expiry and grant all owner file operations.
They cannot manage browser sessions or approve device logins. `login` and
`logout` refuse to run while either environment variable is set: unset both to
manage a saved device login. Revoke a machine token on the server, not with
`files logout` or by merely removing the local variable/Amp secret.

## Local state and permissions

- Linux: `$XDG_CONFIG_HOME/agent-tools/files`, falling back to
  `~/.config/agent-tools/files`.
- macOS: `~/Library/Application Support/agent-tools/files`.
- `FILES_STATE_DIR` overrides the complete directory. Use an absolute path for
  isolated agents/tests or separate accounts. It is ignored with environment
  authentication. The CLI never accepts tokens via flags.

The state directory is created as `0700`, and `credentials.json` as `0600`.
Credentials contain the service origin, bearer token, and expiry in **plaintext**;
protect this directory and its backups. Existing unsafe modes, owners, symlinks,
and multiply linked credential files are refused, not silently repaired.
Directory components must not be symlinks or writable by other users (trusted
sticky directories such as a canonical system temporary directory are allowed).
Use real paths when your usual configuration or download directories are
symlinked. Parent directories created for state are also owner-only.

Login writes a private exclusive temporary file, syncs it, and atomically replaces
credentials only after successful approval. Failed or cancelled login retains the
prior credentials. Login/logout serialize using an exclusive `.auth.lock`; other
concurrent attempts fail rather than revoke or overwrite one another. Reads see
the old or new complete credentials. SIGINT/SIGTERM clean up owned temporary files
and the lock. SIGKILL or a crash can leave these files behind: after confirming no
login/logout process is running, inspect and remove only the stale `.auth.lock`
(its JSON contains the creating PID). Never clear another running caller's lock.

Logout requests remote revocation before deleting credentials. Network failures,
HTTP errors, or an unconfirmed revocation leave the saved login intact and produce
a nonzero exit. An expired login can still be used for an explicit logout attempt.
Login replacement does not revoke an older session automatically.

## Transfer integrity and limits

Uploads read a regular, non-symlink source file twice using bounded buffers: first
to hash it, then to send it. Files up to 50 MiB go in one request with their
actual `Content-Length`, percent-encoded basename, SHA-256, and retention; that
second pass is also hashed and the service verifies the checksum before storing
the file. Larger files go through the service's multipart upload: four parts at
a time, each retried up to five times with backoff, then one completion request.
On a terminal, progress goes to stderr. The service checks each part's length but
not the assembled file's checksum, so the final file is checked against the
source's size, inode and timestamps; downloads verify the SHA-256. Size, inode
and timestamp changes cause failure. Do not edit source files during transfer.
An interrupted multipart upload cannot be resumed; run the upload again.

The deployed service, not the CLI, sets the largest file. The bundled server
accepts files up to about 927 GiB: R2 allows 10,000 parts per upload, and
Cloudflare limits each request to 100 MB. A multipart upload must finish within
six days.

Downloads first obtain authenticated metadata, then stream content into a random,
exclusive `0600` temporary file in the destination parent. They verify content
headers, actual byte count, and SHA-256 against the **metadata**, not merely the
download's checksum header. Only verified, synced bytes are committed using
atomic `link` then `unlink`. Existing files, directories, dangling symlinks, and
concurrent winners are never overwritten. Failure cleanup checks file identity
and never removes the requested output. The destination filesystem must support
hard links; there is no unsafe overwrite fallback. Parent directories must exist.

API requests time out after 30 seconds. Transfers and upload parts time out after
two minutes without progress, so large transfers run as long as bytes move.
Device login waits at least the server's polling interval, adds five seconds after
`slow_down`, and backs off on connection/time-out failures. The complete login is
bounded by device expiry and a 15-minute cap. Single-request uploads and deletes
are not retried automatically: a lost response or cancellation can leave a completed
server-side operation. Check `files list` before repeating an upload or deletion.

**This is not end-to-end encryption.** TLS protects transport; the service and its
storage operator can read file contents and metadata. SHA-256 detects corruption,
not a malicious service that replaces both bytes and metadata. Retention/deletion
and account authorization are server responsibilities, not secure erasure promises.

Local permissions do not protect against root or another process running as your
user. Node has no portable descriptor-relative `openat`/`linkat` API: directory
identity checks reduce races, but hostile same-user directory renames are outside
this boundary and can leave temporary files to inspect manually. Filesystems with
non-POSIX permissions or hostile ACLs are not supported security boundaries.

## Service integration

The CLI uses client ID `agent-tools-files` with the device authorization grant:

- `POST /api/auth/device/code` and `POST /api/auth/device/token` use JSON bodies.
  OAuth polling errors are top-level `{ "error": "authorization_pending" }`,
  `slow_down`, `access_denied`, or `expired_token`.
- `GET /api/auth/get-session` returns `{ "session": {...}, "user": {...} }` for an
  authenticated session, `null`/an absent session, or HTTP 401/403 otherwise.
- Environment credentials use `GET /api/status`, which returns
  `{ "authenticated": true }` or HTTP 401/403. This requires a server version
  supporting machine access; saved device logins retain their older contract.
- `POST /api/auth/sign-out` confirms revocation with HTTP 200
  `{ "success": true }`, or HTTP 204.
- File routes are `POST /api/files` (raw upload, HTTP 201), `GET /api/files`,
  `GET /api/files/:id`, `GET /api/files/:id/content`, and `DELETE /api/files/:id`.
  `POST /api/files/:id/share` (HTTP 201, `{ "url", "expiresAt" }`) and
  `DELETE /api/files/:id/share` (`{ "unshared": true }`) manage public links;
  upload accepts `x-file-public: 1` and then also returns `url`. The CLI accepts
  only links on the service origin of the form `/d/<43-char token>/<name>`.
  Content responses need `Content-Length` and `x-file-sha256`; compressed response
  bodies are rejected. Metadata includes `id`, `name`, `size`, `sha256`,
  `createdAt`, and `expiresAt`.

Every request sends `Origin` for the chosen service. Authenticated requests send
Bearer authorization only to locally constructed routes on that origin. Public
links are printed, never requested, by the CLI; there are no third-party URLs. JSON response bodies are capped at
1 MiB; lists are explicitly paginated.

## Verification

```sh
npm run format --workspace @agent-tools/files
npm run check --workspace @agent-tools/files
npm test --workspace @agent-tools/files
npm run build --workspace @agent-tools/files
```

Tests spawn the public CLI with a minimal environment, disposable private state,
synthetic credentials, and loopback HTTP/HTTPS fixtures. HTTPS tests explicitly
trust a public synthetic certificate without disabling TLS verification. They do not use live accounts
or inherited credentials. Coverage includes authentication polling/cancellation,
revocation failures, redirect rejection, streaming integrity, output races,
permissions, symlinks, malformed responses, and cleanup ownership.

The matching Worker and operator setup are documented in
[files-server](../files-server/README.md). Both computers use the same service;
when using device login, approve a separate CLI session on each. Unattended agents
can instead use the machine credential described above. Pass the uploaded file's
ID, not a credential-bearing link, to the receiving agent. Once this version is published,
the collection's `tools install files` command can install the CLI; it never
deploys or provisions the Worker.

Verified on Linux with Node 24.21.0. macOS and the minimum Node 22.12 release have
not yet been tested. Local emulated integration is not a live Cloudflare test.
