# Changelog

## 0.1.0 - 2026-11-28

### Added

- Five typed `remote_*` tools for host discovery, Bash execution, file reads, complete writes, and exact edits over SSH/SFTP.
- Per-call SSH alias selection from an allowlist-only configuration, with home-directory and per-call working-directory support.
- Lazy persistent connections, explicit disconnects, session cleanup, timeout/cancellation handling, and unknown-outcome reporting after disconnects.
- Strict existing `known_hosts` verification and noninteractive agent/private-key authentication without password or passphrase prompts.
- Pi-native command/read results and edit diff details, with no remote software installation and no forced remote write queue.
