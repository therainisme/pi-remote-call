# Changelog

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
