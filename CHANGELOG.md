# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.7] - 2026-12-29

### Performance
- Replaced shell-spawned disk-space checks with native `fs.promises.statfs` (`~0.66ms`) and batched process/handle monitor queries to cut polling overhead (#48)

### Accessibility & Site
- Upgraded `site/` to `@mcptoolshop/site-theme` `^2.4.2` with WCAG 2.2 AA mobile navigation, contrast, and focus-ring overrides (#47)

## [1.2.6] - 2026-12-29

### Security
- Hardened `guardian_doctor` output paths (`validateBundleOutputPath`) with lexical + `realpath` containment strictly inside the guardian data directory, `.zip` enforcement, symlink/junction segment rejection via `lstat`, and exclusive `open(zipPath, 'wx')` creation to prevent overwrites and TOCTOU symlink escapes (#45)

### Performance
- Added bounded-concurrency `createFsLimiter` (`DEFAULT_FS_CONCURRENCY = 24`) and single-pass `collectLogSnapshot()` reused across `scanLogs`, `fixLogs`, `checkActivitySignals`, `watch-daemon`, `cli`, `doctor`, and MCP status/nudge/recovery tools (#45)
- Replaced whole-file memory loads in `tailFile`, `trimFileToLines`, `readJournal`, `readIncidentLog`, and `doctor` bundling with raw-`Buffer` reverse-chunk reads (`64 KB`), streaming pipeline trim + atomic rename, and `archive.file()` streaming (#45)

### Accessibility & Site
- Upgraded `site/` to `@mcptoolshop/site-theme` `^2.4.1` with clean audit overrides (`0` vulnerabilities) and remediated all 5 WCAG 2.2 AA landing/Starlight insights (`#71717a` interactive borders, `>= 24px` nav/footer targets, `320px` reflow, `Search.astro` label-in-name, keyboard-scrollable code blocks & tables, and scoped dark/light emerald contrast tokens) (#44)

## [1.2.5] - 2026-12-08

- chore(security): add OpenSSF Scorecard workflow and harden CI/release workflows with least-privilege permissions, `persist-credentials: false`, Node 24 OIDC publishing, and immutable draft-then-publish GitHub Releases (#39, #40)
- test(fuzz): add `fast-check` property-based fuzz suite and input hardening across budget, doctor, fs-utils, process-monitor, and project-classify (#40)
- docs(security): add `CONTRIBUTING.md`, update `SECURITY.md`, and add OpenSSF Best Practices Passing badge (#40, #41)

## [1.2.4] - 2026-12-06

- fix(mcp): declare behavior-accurate 4-hint ToolAnnotations across all 10 tools (#37)
- docs: add M8ven Live Score badge to README (#36)
- fix(deps): patch minimatch (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4) and Pin Atlas 1.28.0 (#33, #35)

## [1.2.3] - 2026-12-01

- fix(watchdog): prevent overlapping hang recoveries and intentional-kill crash reports (#24) (#28)
- fix(deps): resolve 2 critical and 12 high advisories via npm audit fix (#29)
- fix(deps): resolve all 8 npm audit vulnerabilities in site/ (lockfile-only) (#30)

## [1.2.2] - 2026-10-15

### Fixed

- Stopping the watchdog and hang recovery now end the supervised command's whole process tree on Windows (`taskkill /T /F`). The watchdog starts the command under `cmd.exe` (`shell: true`) and `kill()` ended only that shell, so a hung command stayed alive and recovery started a second copy beside it, and `stop()` left the command running after the watchdog had stopped. On other platforms the signal is unchanged (SIGTERM, so the supervised program can still clean up), and a child that has already exited is never signalled, since its pid may have been reused.

### Tests

- `tests/watchdog-kill-tree.test.ts`: `stop()` and hang recovery end a grandchild that shares the command's stdio (Windows), hang recovery restarts the command, and `killTree` sends the signal it is given and leaves an exited child alone.
- `tests/kill-tree.test.ts`: every branch of `killTree` with the platform and `taskkill` faked, so the Windows branch is tested on any machine.

## [1.2.1] - 2026-03-25

### Fixed

- CLI version now reads from package.json instead of hardcoded string
- SECURITY.md updated supported versions to include 1.2.x

## [1.2.0] - 2026-03-19

### Added
- `guardian_preview_ready` MCP tool — polls a localhost port until the dev server responds, preventing `chrome-error://` race conditions
- `guardian_preview_recover` MCP tool — diagnoses stuck preview sessions, classifies project type (web vs desktop vs CLI), and returns step-by-step recovery guidance
- TCP/HTTP port readiness probe (`src/port-probe.ts`) — zero-dependency polling with configurable interval, timeout, and optional HTTP health check
- Project type classifier (`src/project-classify.ts`) — detects web-node, web-python, web-static, desktop (Tauri/MAUI/Electron/WPF), and CLI projects from marker files
- Preview readiness step in recovery plan — guides agents to use `guardian_preview_ready` after `preview_start`
- Error codes `PORT_PROBE_FAILED` and `PROJECT_CLASSIFY_FAILED`
- 29 new tests (203 total, up from 174): 6 port probe, 19 project classify, 3 MCP integration, 1 recovery plan

### Changed
- MCP server version bumped to 1.2.0
- Tool count 8 → 10

## [1.1.4] - 2026-03-19

### Added
- Async mutex locks (`withStateLock`, `withBudgetLock`) to serialize concurrent state/budget file I/O
- `pollInProgress` overlap guard in watch daemon to prevent poll stacking
- Clock skew protection with `Math.max(0, ...)` on all time delta calculations
- Reverse-seek `tailFile` for large files (>1MB) — reads 64KB chunks from EOF instead of loading entire file
- Corruption recovery journaling — corrupt `state.json`/`budget.json` files log a `corruption-recovery` event to the action journal
- Process enumeration error tracking — `findClaudeProcesses()` returns `{ processes, enumerationError }` and propagates to `ActivitySignals.lastEnumerationError`
- Daemon uptime and poll count tracking in `GuardianState` (`daemonStartedAt`, `pollCount`)
- Lease expiration journal entries with lease ID, slot count, and reason
- `listFilesWithStats()` single-traversal utility replacing separate `listFilesRecursive` + per-file `stat()` calls
- 7 new tests for enhancements (174 total, up from 167)

### Changed
- `findClaudeProcesses()` returns `FindProcessesResult` object instead of bare array (all 7 call sites updated)
- `expireLeases()` returns `BudgetLease[]` instead of `number` for journal logging
- `IncidentTracker.update()` is now async to properly await incident log writes
- Budget lease IDs use full UUIDs instead of truncated 8-char hex
- Process matching uses `pgrep -x 'claude'` (exact match) instead of `-f` (pattern match)
- Status banner shows daemon uptime and poll count

### Fixed
- TOCTOU race in budget acquire/release between daemon and MCP tools
- Potential unhandled promise rejection in incident log writes
- Redundant file traversals in log scanning and activity signal checking
- UNC path handling in `getDiskFreeGB()` (returns -1 instead of executing with garbage args)
- JSONL readers (`readJournal`, `readIncidentLog`) now skip corrupt lines instead of failing entirely

## [1.1.2] - 2026-02-27

### Added
- Dependency audit job in CI workflow
- Standard SHIP_GATE.md (Shipcheck template with all gates filled)
- SCORECARD.md with pre/post remediation assessment

### Changed
- Scorecard 49/50 → 50/50 (added dep-audit closes D. Shipping Hygiene gap)

## [1.1.1] - 2026-02-27

### Added
- CI workflow with build, test, and code coverage
- Codecov badge and coverage upload
- npm version badge in README
- Quality scorecard in README and landing page (49/50)

### Changed
- Landing page footer standardized to MCP Tool Shop link
- Landing page npm URL corrected to scoped package name
- Updated translations (7 languages)

## [1.1.0] - 2026-02-27

### Added
- Stale session cleanup: `preflight --fix` and `guardian_preflight_fix` now detect and remove
  old UUID-named session transcripts (.jsonl, .jsonl.gz) and session directories
- Configurable retention: sessions older than 3 days are cleaned (1.5 days in aggressive mode)
- Protected entries: `memory/` and `sessions-index.json` are never touched
- Scan-time warning: `preflight` reports stale session count and size before fix
- 6 new tests for session cleanup

## [1.0.0] - 2026-02-27

First public release.

### Added
- `preflight` command — scan and fix Claude log bloat (rotate, gzip, trim)
- `doctor` command — diagnostics bundle (zip) with system info, log tails, journal
- `run` command — watchdog with hang/crash detection, optional auto-restart
- `watch` daemon — continuous 2-second polling, incident tracking, budget enforcement
- `status` command with `--banner` flag for one-line health summaries
- `budget` CLI command (show/acquire/release) for concurrency management
- Composite hang detection (log mtime + CPU activity + grace window)
- Incident state machine (ok → warn → critical lifecycle)
- Bundle deduplication (one per incident)
- Concurrency budget system (cap transitions: ok=4, warn=2, critical=1)
- Lease-based concurrency control with TTL auto-expiry and 60s hysteresis
- Handle count signal (Windows/Linux/macOS)
- Attention channel: synthesized top-level signal (none/info/warn/critical)
- 8 MCP tools: `guardian_status`, `guardian_preflight_fix`, `guardian_doctor`, `guardian_nudge`, `guardian_budget_get`, `guardian_budget_acquire`, `guardian_budget_release`, `guardian_recovery_plan`
- `GuardianError` structured error type with code, hint, and cause
- MCP tools return structured errors (code + hint), never stack traces
- State/budget file corruption recovery: auto-backup + graceful reset
- CLI `--debug` flag for full stack traces
- Consistent CLI exit codes: 0 ok, 1 user error, 2 runtime error
- `npm run verify` script (test + build + pack)
- SECURITY.md, HANDBOOK.md, SHIP_GATE.md
- Landing page via @mcptoolshop/site-theme
- README translations: ja, zh, es, fr, hi, it, pt-BR
