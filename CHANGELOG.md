# Changelog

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
