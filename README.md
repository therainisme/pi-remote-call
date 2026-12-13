# pi-remote-call

A local Pi extension that exposes six typed tools for operating SSH-accessible Linux and macOS hosts. It uses local SSH exec channels and SFTP. **Nothing is installed on the remote machines**: no remote Pi, Node.js, npm package, MCP server, agent, or daemon.

The extension adds `remote_*` tools. It never replaces Pi's local `bash`, `read`, `write`, or `edit` tools.

## Requirements

Local machine:

- Pi 1.7.0 or a compatible newer release
- Node.js 22.19+
- OpenSSH-compatible `ssh` and `ssh-keygen` commands on `PATH`
- Existing noninteractive SSH authentication and a verified `known_hosts` entry

Remote machine:

- `sshd`, Bash, and SFTP already enabled
- Optional but recommended: `python3` 3.8+ for remote-side text reads and edits. No pip packages are needed.
- Without Python, text tools use SFTP.
- Standard `hostname`, `id`, `uname`, `kill`, `sleep`, and `rm` commands

## Install

### npm

```sh
pi install npm:pi-remote-call@0.8.0
```

### GitHub

```sh
pi install git:github.com/therainisme/pi-remote-call@v0.8.0
```

### Local directory

```sh
pi install /absolute/path/to/pi-remote-call
```

Create `~/.pi/agent/pi-remote-call.json`:

```json
{
  "version": 1,
  "hosts": ["server-a", "server-b"]
}
```

Only aliases in `hosts[]` can be used. User, hostname, port, identity files, agent, `HostKeyAlias`, `HostKeyAlgorithms`, and known-hosts paths come from the existing OpenSSH configuration via `ssh -G <alias>`; secrets and connection fields are not duplicated into this file.

Set `PI_REMOTE_CALL_CONFIG` to use a different local config path.

Run `/remote-call reload` after changing the config. Invalid config leaves the current pool in place. Reload keeps unchanged established connections and anchors. Removed aliases, pending connections and changes in resolved SSH options retire the corresponding pools and queued calls. Disconnect explicitly after changing jump hosts or trust files. Finish running writes before reloading.

Optional version 1 settings: `maxConcurrentPerHost` (1–64, default 6) and `idleTimeoutSeconds` (1–86400, overrides adaptive idle time). Each alias has its own FIFO queue, including live diagnostics. Timeouts include queueing and SSH setup. Connections are opened lazily and are not opened by `remote_hosts({action:"list"})`.

To prefer delayed SSH compression on a slow link, set OpenSSH's `Compression yes` for that alias. Each hop negotiates independently and can fall back to no compression. Leave it off for already compressed data.

## File execution modes

Each new connection probes for Python 3 and reports `fileMode` in host status and diagnostics:

- `python`: a bundled, standard-library-only helper runs once per text operation. Reads return only the requested range plus pagination metadata; edits return diff details without transferring the whole file to the local machine. Writes and edits use temporary files, metadata checks, and atomic replacement.
- `sftp`: Pi's native read streams through SFTP, while edits are computed locally and written back through SFTP.

Python is never installed by this extension. The helper runs without a daemon, remote Pi, Node.js, or MCP server. Its source is cached at `~/.pi/agent/cache/pi-remote-call/helper-v1-<sha256>.py`; the directory is mode `0700` and the helper is `0600`. Each connection verifies the regular file, size, and SHA-256 before its first cached operation, and concurrent callers share that initialization. Cache installation uses a temporary file, `fsync`, and atomic rename. On first cached use per connection the helper checks up to 128 entries. It removes only user-owned, single-link regular helper files older than 30 days whose SHA-256 matches their filename, never the executing version. Requests use byte-counted stdin frames, including large JSON payloads. Bash buffers a complete frame before dispatch (requires head -c); large scripts use a separate descriptor. Helper stdout and stderr are limited to 16 MiB and 64 KiB respectively.

If the cache cannot be prepared, the helper source is sent inline instead. Fallback is selected before an operation starts: a Python operation that fails is never replayed through SFTP. Host status reports `helperCache` as `installed`, `hit`, or `inline` after initialization. Inline fallback also exposes a sanitized `helperCacheError` with the failed stage and reason.

## Tools

Every execution tool requires `host`. The terminal header uses a stable host color and shows the operation, target, status and elapsed time. There is no global current host, so calls to different hosts can be made independently in the same turn.

### `remote_hosts`

```json
{"action":"list"}
{"action":"status","host":"server-a"}
{"action":"diagnose","host":"server-a"}
```

- `list`: list configured aliases and cached connection state.
- `status`: inspect cached state without opening a connection.
- `diagnose`: open a separate, short-lived connection (never a cached session) and return per-hop stages for SSH config, security policy, known-hosts loading, transport, host-key verification, authentication, SFTP, and Bash. Failures return `ok: false`, preserve completed stages, and include a sanitized error without a stack or raw cause chain.

### `remote_bash`

```json
{
  "host": "server-a",
  "command": "pwd && uname -a",
  "cwd": "~/work",
  "timeout": 30
}
```

`cwd` defaults to the remote user's home directory. `timeout` is in whole seconds (1–86400). When specified it covers the entire call, including connection setup. Output streaming, tail truncation, exit status, and result details use Pi's native bash implementation.

### `remote_read`

```json
{
  "host": "server-a",
  "path": "notes/todo.md",
  "offset": 1,
  "limit": 200
}
```

The example reads `~/notes/todo.md`. An optional `cwd` changes the base for relative paths. Absolute paths and `~/...` ignore `cwd`.

File tools accept an optional integer `timeout` (1–86400 seconds, default 120), including time spent waiting for SSH. `offset` and `limit` are positive integers up to 2147483647. Set `fast: true` on Python text reads to stop at the page boundary (at most 2000 lines / 50 KiB of output). The continuation offset replaces the exact remaining count. SFTP and image reads reject fast mode.

Python automatically stops at the page boundary for files over 16 MiB, or at least 1 MiB with an explicit limit. Use `fast: false` to force exact line counts. This policy does not apply to tail, anchors, images or SFTP. In Python mode, the remote helper scans the file and returns only the selected range and pagination metadata. In SFTP mode, native read streams the file to the local machine as in 0.1.1. Supported images are always read over SFTP and returned as native Pi image content.

### Fast log tails (Python text only)

- `remote_read({host, path, tail: 100})` scans backwards in 64 KiB blocks. Use 1–2000 lines, without offset, limit, fast or anchors. Long lines are scanned in bounded chunks. For tails exceeding the output budget, request fewer lines.

### Hashline edits

Read with `anchors: true` to get five-letter references. Ordinary reads and exact-text `remote_edit` are unchanged. Example (substitute the actual anchors returned):

~~~json
{"host":"server-a","path":"config.ts","anchors":true,"offset":1,"limit":40}
~~~

| Tool | Example arguments |
| --- | --- |
| remote_replace | `{"host":"server-a","remove_from":"abcde","remove_to":"abcde","text":"const enabled = true;"}` |

Alternatively supply 1–64 disjoint ranges in one call. All edits use the same original revision and file. One lock and one atomic replacement cover the batch; a failed validation does not partially apply it.

~~~json
{"host":"server-a","edits":[{"remove_from":"abcde","remove_to":"abcde","text":"first"},{"remove_from":"fghij","remove_to":"fghij","text":"last"}]}
~~~

After confirmed writes, reuse the returned anchors directly. Diff sections use updated line numbers. Only + and context rows have live references. Preview returns up to 24 new rows / 4 KiB plus bounded removed text and up to two cached context lines on each side. References are invalidated on verified host identity changes. Eviction is page-based. Re-read omitted lines with anchors enabled.

References belong to one session, host, absolute path and file revision. All lines of a range must have been served. Empty replacement text deletes the range. Other served rows can survive a confirmed anchored edit. External changes invalidate the entire revision; no fuzzy matching or automatic write retry. A stale edit may include a fresh page.

Anchored reads support UTF-8 text up to 8 MiB, 2000 complete rows or 32 KiB per page. Use plain reads for oversized lines. Python computes the full revision remotely and sends just the page; SFTP downloads the file. Anchors live in memory (16,000 rows / 8 MiB of row text) and expire on eviction or shutdown. They do not share state with the local Hashline extension. See src/vendor for the MIT-licensed source attribution.

### `remote_write`

```json
{
  "host": "server-a",
  "path": "notes/todo.md",
  "content": "new complete contents\n"
}
```

Creates parent directories and completely replaces the target. Python mode preserves ordinary permission bits, owner/group, and available xattrs, resolves symbolic links, and rejects unsafe hard-link or special-mode replacements. SFTP mode refuses symlink targets and special files. It checks metadata and SHA-256 before renaming a private, exclusively created temporary file. This tool is for new files or complete rewrites.

### `remote_edit`

```json
{
  "host": "server-a",
  "path": "notes/todo.md",
  "edits": [
    {"oldText":"before","newText":"after"}
  ]
}
```

Both modes refuse non-UTF-8 input (`E_REMOTE_ENCODING`) and edit inputs over 8 MiB (`E_REMOTE_SIZE`). All replacements must exactly and uniquely match disjoint regions of the same original file. Empty, missing, duplicate, overlapping, and no-op edits fail before writing. BOM and existing LF/CRLF line endings are preserved. Results contain Pi-native `diff`, `patch`, and `firstChangedLine` details. Python mode performs the edit remotely and checks the file hash and metadata again immediately before replacement; a changed file is left untouched and returns `E_REMOTE_FILE_CHANGED`.

## Optional modes in 0.8.0

~~~json
{"host":"server-a","path":"app.ts","match":"port","context":2,"anchors":true}
{"host":"server-a","path":"app.ts","offset":"abcde","limit":10}
{"host":"server-a","path":"app.ts","ifUnchanged":"summary"}
{"host":"server-a","path":"app.log","cursor":"previous","tail":100}
{"host":"server-a","command":"npm test","output":"both"}
~~~

- Search is literal, single-file UTF-8 up to 8 MiB. Limit counts result windows (default 20, max 100); context is 0–10. Overlapping hits already inside a window are not repeated. Use the continuation offset for more. A string offset requires a live anchor for this session, host, path and revision, and implies anchored mode.
- Summary compares the requested text output, not the entire file. Omit it to force a full response. Python log cursor starts at the last 100 lines (or initial tail), then reads up to 50 KiB of appended UTF-8 per call. Replaced or truncated files restart at the beginning; same-inode rewrites are detected by a 256-byte checkpoint, not a complete hash. Cursor and summary caches hold 128 entries each.
- Bash output both buffers a bounded head and tail, returning the first 20 and last 80 lines when truncated (20 KiB each). Default output still streams. Host list is compact; use status for details.
- remote_edit accepts returnContext (0–10), returning fresh anchors around the first change where possible or candidate windows on a failed exact match. remote_write accepts createOnly:true. Existing content is checked again before replacement; external writers still have a small race before rename.

## Command

```text
/remote-call
/remote-call list
/remote-call reload
/remote-call status server-a
/remote-call disconnect server-a
/remote-call undo server-a
/remote-call push server-a ./local.bin ~/upload.bin
/remote-call pull server-a ~/result.bin ./download.bin
```

Undo and transfers require an interactive confirmation. Undo checks session, verified identity and post-edit hash. It stores only the most recent supported edit per host (8 hosts, 2 MiB serialized inverse per host; Python exact edits additionally limit the saved original span to 256 KiB). No persistent history, write undo or redo. Transfers stream regular files or a new directory tree including hidden files, verify staged bytes using SHA-256 and refuse existing destinations. Parent directories must exist. Quote paths with spaces; no shell expansion beyond ~/ for home. Trees refuse links, unsafe child names, more than 10,000 entries or depth over 64. Files are individually verified; completed files may remain on interruption. No file content is sent to the model.

By default connections close after 5 idle minutes, increasing by a minute per reuse within 60 seconds up to 15 minutes. A later reuse resets that window. After 30 seconds idle, callers share a read-only SFTP health check before dispatch. Failed checks retire the connection; commands and writes are never replayed. Connections close on session shutdown. Active calls keep the connection open. Cancelling the last waiting caller cancels setup, without disturbing other waiters. A later call reconnects on demand.

## Failure behavior

- Unknown or changed host keys fail. The extension never disables host-key checks or automatically trusts a new key.
- Effective `HostKeyAlgorithms` are enforced on every hop. If no configured algorithm is supported by the transport, the connection fails closed. Non-`none` `RevokedHostKeys`/KRL configuration is also refused before connection setup because full KRL evaluation is not implemented; `@revoked` known-hosts entries remain supported.
- Passwords, private-key passphrases, interactive 2FA, and keyboard-interactive authentication are not requested. Fix `ssh <alias>` so it works noninteractively first.
- A failed command or write is not automatically replayed after reconnecting.
- Bash commands use a random stderr completion marker to recover the real exit code if SSH omits `exit-status`. If both are absent, the outcome remains unknown. A Python helper success is accepted without either status only when its complete JSON envelope contains `result`; writes are never replayed.
- Once a write or edit has started, cancellation, timeout, transport loss, or an untrustworthy helper response returns `E_REMOTE_FILE_UNKNOWN` with `outcome: "unknown"`. Inspect the target before retrying. Pre-start cancellation and explicit helper validation errors keep their original meanings; a confirmed successful write remains successful if cancellation arrives afterward.
- Python is probed when a connection opens. There is no mid-operation fallback: once a helper starts, its failure is returned and the operation is not replayed through SFTP.
- Overlapping writes/edits to the same target fail with `E_REMOTE_FILE_CHANGED` rather than queuing. Both modes use a temporary `.pi-remote-call-<sha256 of basename>.lock` next to the file. On POSIX, a Python writer can reclaim a marked orphan only after acquiring its kernel lock. SFTP, legacy and unrecognized locks are never automatically stolen. Inspect the file and confirm no writer is active before manually removing a stale lock. Locks do not protect against unrelated external writers or later complete rewrites.

## Limitations

- `ProxyJump` (including comma-separated hops) and `ProxyCommand` are supported. Every SSH hop requires noninteractive authentication and its own verified `known_hosts` entry. ProxyCommand supports `%h`, `%p`, `%r`, `%n`, and `%%` expansion.
- Standard `known_hosts` public keys are supported. CA-based `@cert-authority` trust fails explicitly: the current `ssh2` transport cannot verify certificate host-key handshakes. It must not be bypassed with a plain-key assumption.
- Remote targets are Linux and macOS with Bash, not Windows shells. On macOS the Python helper uses system copyfile(3) for ACLs and extended attributes and refuses replacements with BSD flags. SFTP does not offer these metadata guarantees.
- Remote paths use POSIX `/`. Local Windows is supported. However, when Pi runs on Windows, `remote_read` cannot address a remote POSIX file name containing a literal backslash (`\`), because Pi's native read parser treats it as a path separator. Normal `/` paths and the other remote tools are unaffected.
- No interactive terminal, port forwarding, remote Pi worker, or separate search tool. Use `remote_bash` with existing remote tools such as `rg` for search.
- SFTP streams reads and downloads the original for edits. Race checks require additional full-content reads. Use Python mode for large remote text files.
- Python edit loads file content into remote memory. Exact-count reads retain only the requested lines but scan to EOF for `totalFileLines`. Atomic rename reduces partial-file writes but cannot eliminate the small check/rename race or make a disconnected operation's outcome certain.
- Python mode refuses hard-linked files, special mode bits, and metadata it cannot preserve. SFTP cannot reliably preserve owner, group, hard links or extended attributes; use Python mode for those files.

## Releasing

Before the first release with OIDC, in npm package settings add a GitHub Actions trusted publisher: owner **therainisme**, repository **pi-remote-call**, workflow **publish.yml**, no environment. There is no token fallback. Revoke the old npm token and remove the unused Actions secret after migration.

Only a new stable version tag on main history starts publication. The reusable CI matrix must pass for that exact commit. npm publication is followed by registry version, latest tag, SHA-512, clean installation and Pi loader checks, then a GitHub release with generated notes. Reruns skip publishing an existing version and still require identical integrity.

## Development

```sh
npm ci
npm run check
npm run smoke
npm run bench  # Python 3; latency, Python allocations and JSON sizes, not SSH latency
PI_BENCH_RTT=150 PI_BENCH_QUICK=1 npm run bench:ssh  # 3 samples, simulated RTT 0–500 ms
npm run bench:ssh  # Linux/macOS loopback sshd; 20 samples per case, p50/p95 and mean SSH wire bytes
```

`npm run smoke` packs and installs the tarball in a temporary project and loads all six tools through the real Pi loader. CI tests Pi 1.7.0 and latest, Node 22/24 and Python 3.8/3.12. Dependabot proposes weekly npm and Actions upgrades for review after CI.

`npm run check` typechecks, builds, and runs unit/integration tests. It does not open SSH connections unless `PI_REMOTE_CALL_E2E=1` is explicitly set on Linux or macOS. The SSH benchmark uses generated loopback keys and a temporary fixture, not the configured hosts.

Helper integration tests run when `python3` is available. Set `PI_REMOTE_CALL_PYTHON` to select a specific local interpreter; CI provisions Python explicitly. Ordinary local tests do not open SSH connections. Ubuntu CI installs OpenSSH server; Ubuntu and macOS CI set `PI_REMOTE_CALL_E2E=1` to run direct, ProxyJump, ProxyCommand, file-operation, host-key diagnostics, session loss, cancellation, disconnects immediately before/after atomic rename (Linux only), xattr preservation (macOS only), cache corruption/fallback, and injected `fsync` failure against temporary local `sshd` instances with generated keys and random ports.

Package layout:

```text
src/index.ts          extension entry and /remote-call command
src/tools.ts          six typed tool registrations
src/host-manager.ts   per-alias lazy connection reuse
src/transport.ts      SSH connection, authentication and host-key verification
src/command.ts        Bash channels and watchdog
src/python-runner.ts  one-shot helper execution
src/helper-cache.ts   helper cache installation and verification
src/deadline.ts       file and command deadlines
src/sftp.ts           SFTP streams, directories, atomic writes
src/file-tools.ts     remote POSIX paths, exact edits, native result details
src/config.ts         allowlist and connection limits
src/python-files.ts    Python result validation and native read formatting
src/remote_helper.py   one-shot remote text read/write/edit helper
src/remote-helper.ts   helper source identity and versioned cache path
src/python-protocol.ts helper stdout/stderr and JSON response handling
src/exit-marker.ts   streaming watchdog completion-marker recovery
src/proxy.ts         ProxyJump destinations and ProxyCommand streams
```

MIT
