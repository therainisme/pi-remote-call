# Changelog

## 0.8.0 - 2026-12-13

- Add literal search, anchor offsets, live grouped diff context, optional exact-edit feedback and guarded single-step undo. Bind references to verified SSH identity and evict by page.
- Add incremental log cursors, optional unchanged-output summaries, compact host listings, head/tail Bash output and error guidance. Keep six tools.
- Use framed stdin for large scripts and helper requests, bound helper responses, protect writes, support createOnly, and reload only affected aliases.
- Add confirmed binary push/pull slash commands, latency simulation, CI benchmark summaries, weekly vendor comparison and randomized lifecycle/anchor tests.
## 0.7.0 - 2026-12-13

- Return fresh anchors from confirmed replacements and support atomic same-file edits[] batches without adding tools.
- Compact tool schemas, add per-host terminal headers, and automatically page large Python reads. Use fast:false to require exact line counts.
- Bound per-host concurrency, include connection and queue time in Bash deadlines, adapt idle eviction and probe idle connections before reuse. Never replay dispatched operations.
- Add /remote-call reload, macOS SSH targets with Python metadata preservation, and a real loopback SSH benchmark.

## 0.6.0 - 2026-12-13

- Add opt-in Hashline reads and `remote_replace`. Keep remote_edit compatible. Vendor selected MIT components from pi-hashline-edit-pro 7.2.0.
- Add reverse tails, bounded long-line scans, per-hop SSH compression and small Python requests over stdin.
- Recover orphaned Python advisory locks, defer uncertain-outcome marking until dispatch, isolate Bash job-control diagnostics and prune verified older helper cache entries.
- Gate tag releases on the full CI matrix, use npm Trusted Publishing and verify published bytes and installation before generating GitHub releases. Maintainers must configure npm OIDC before tagging.
## 0.5.1 - 2026-12-13

- Publish to npm only on new stable version tags matching the package and lockfile. Run checks and a packaged Pi smoke test first.
- Report token rotation timing and troubleshooting guidance if npm publishing fails.

## 0.5.0 - 2026-12-12

- Reject invalid UTF-8 and edit inputs over 8 MiB. SFTP checks for symlinks, metadata and content changes before replacement. Both modes use per-target locks.
- File tools have a 120-second default deadline. Timeout, offset and limit now require positive integers. Python text reads accept optional fast pagination.
- Live diagnostics always run on a new connection. Shared setup supports individual cancellation and idle sessions expire after five minutes.
- Split SSH execution, Python requests and cache management. Pin direct dependencies and propose updates with Dependabot.
- Test the packed extension on Pi 1.7.0 and latest; expand CI to Node 22/24 and Python 3.8/3.12.

See README for limits, interrupted-write recovery and stale lock handling.
## 0.3.4 - 2026-11-29

### Added

- `remote_hosts diagnose` now returns per-hop, per-stage reports for SSH config, security policy, known-hosts loading, transport, host-key verification, authentication, SFTP, and Bash. Failures return `ok: false` with sanitized error details instead of discarding completed stages.
- Interrupted Python and SFTP writes/edits now use `E_REMOTE_FILE_UNKNOWN` with `outcome: "unknown"` when the target state cannot be proven. The error explicitly requires inspecting the target before retrying; no operation is replayed.

### Fixed

- Cancellation before a write starts remains an ordinary abort, while cancellation after a confirmed successful write no longer hides that success. Explicit helper validation and conflict errors retain their original meanings.

### Tests

- Add real OpenSSH fault injection immediately before and after atomic rename. Both SSH loss and cancellation verify the actual old/new target content while reporting an unknown outcome.

## 0.3.3 - 2026-11-29

### Security

- Apply the effective OpenSSH `HostKeyAlgorithms` allowlist to every SSH hop. Configuration with no supported host-key algorithm fails closed instead of silently widening policy.
- Refuse non-`none` `RevokedHostKeys`/KRL configuration before DNS, known-hosts lookup, authentication, or proxy setup; full KRL evaluation remains unsupported. Existing `@revoked` known-hosts entries are still enforced.

### Fixed

- Preserve network, timeout, proxy, and authentication error categories instead of reporting every failed connection as `E_AUTH`.
- Absorb repeated SSH errors while a failed handshake is being cleaned up, and retain the active ProxyJump/ProxyCommand context in diagnostics.
- Treat numeric exit status 1 from `ssh-keygen -F` as no known-hosts match on all supported platforms.
- Report a sanitized `helperCacheError` stage and reason when cache initialization falls back to the inline helper.

### Tests

- Add real OpenSSH coverage for session loss without exit status, cancellation and remote process-group cleanup, corrupted helper caches, inline-cache fallback diagnostics, and injected `fsync` failure without target modification.

## 0.3.2 - 2026-11-28

### Added

- ProxyJump and ProxyCommand transports with per-hop noninteractive authentication and strict known_hosts verification.
- Real OpenSSH CI coverage using temporary direct and jump servers, generated credentials, random ports, file operations, and proxy paths.

### Changed

- Watchdog commands emit a random completion marker so a missing SSH exit-status no longer hides the real command exit code. Ordinary stderr remains streamed without protocol bytes.
- A complete helper success response can establish the outcome when both SSH exit-status and the marker are absent; incomplete output remains an unknown outcome and writes are never replayed.
- CA-only `@cert-authority` trust now fails explicitly because `ssh2` cannot verify certificate host-key handshakes; this release does not claim CA support.

## 0.3.1 - 2026-11-28

### Changed

- Python helper requests now use exclusive direct writes (`wx`, mode `0600`), removing redundant request-file stat and rename round trips.
- Successful helper commands clean up their request file in the same remote command while preserving the helper exit status. Interrupted setup or execution retains best-effort SFTP cleanup.

### Performance

- Real SSH benchmarks measured 25–34% lower small-file cached-read p50 latency and 28–38% lower large-file ranged-read p50 latency.

## 0.3.0 - 2026-11-28

### Added

- Versioned remote helper caching keyed by the protocol and complete source SHA-256, with per-connection verification, shared initialization, secure modes, `fsync`, and atomic installation.
- `helperCache` host state reporting for `installed`, `hit`, and pre-operation `inline` fallback.

### Changed

- Helper JSON is parsed exclusively from stdout. Stderr is retained for diagnostics, while stdout contamination remains an explicit protocol error.

### Fixed

- Windows Git Bash/MSYS and Cygwin SSH paths such as `/c/...` now resolve as local files; Windows OpenSSH `__PROGRAMDATA__` known-hosts paths are expanded correctly.

## 0.2.0 - 2026-11-28

### Added

- Optional Python 3 fast path for remote-side text pagination, complete writes, and exact edits with native result formatting.
- Per-connection `fileMode` reporting and explicit Python/SFTP routing tests.
- Remote edit conflict detection, symbolic-link handling, ordinary metadata preservation, and safe rejection of unsupported replacements.

### Changed

- Hosts without Python retain the 0.1.1 SFTP implementation. Python failures after an operation starts are never replayed through SFTP.
- CI now provisions Python so helper contract tests run on Ubuntu, Windows, and macOS.

## 0.1.1 - 2026-11-28

### Changed

- Clarified namespace, tool, and parameter instructions, including non-interactive Bash and exact multi-edit semantics.
- Clarified local Windows support and narrowed the documented path limitation to literal backslashes in remote file names read by `remote_read`.

## 0.1.0 - 2026-11-28

### Added

- Five typed `remote_*` tools for host discovery, Bash execution, file reads, complete writes, and exact edits over SSH/SFTP.
- Per-call SSH alias selection from an allowlist-only configuration, with home-directory and per-call working-directory support.
- Lazy persistent connections, explicit disconnects, session cleanup, timeout/cancellation handling, and unknown-outcome reporting after disconnects.
- Strict existing `known_hosts` verification and noninteractive agent/private-key authentication without password or passphrase prompts.
- Pi-native command/read results and edit diff details, with no remote software installation and no forced remote write queue.
