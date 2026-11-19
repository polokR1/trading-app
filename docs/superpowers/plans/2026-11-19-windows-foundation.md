# Windows Foundation Implementation Plan

> **For agentic workers:** Use test-first implementation and an independent whole-branch review. Work on the existing feature branch; preserve the original prototype.

**Goal:** runnable Windows shell with durable, isolated Paper/Bybit Demo/Live environments and no exchange execution.

**Architecture:** Electron main brokers a narrow preload API to a utilityProcess owning the existing engine and SQLite. The renderer only displays snapshots and sends validated commands.

**Tech Stack:** JavaScript/CommonJS, pinned Electron, Node >=22.13, built-in SQLite, node:test.

**Spec:** ../specs/2026-11-19-windows-foundation-design.md

## Global Constraints
- No real exchange orders, network adapter or API credentials.
- Preserve root browser prototype and seven engine tests.
- Explicit environment/market routing; no automatic restart of automation.
- Fail closed on invalid configuration, storage failure or schema mismatch.

## Review Focus
- Cross-environment or arbitrary URL/key injection: reject unknown fields and enum values.
- Restart with open positions: retain accounts and risk halt, stop timers.
- Database write failure: rollback data/event and prevent further automated mutations.
- Two writers: reject stale revision rather than overwrite.
- Window close: retain service, provide tray reopen/exit; failed service remains blocked.

## Tasks
### 1. Persistence and schema
- [x] Add failing integration tests for `Store(root, environment)`, `load()`, `save(snapshot, expectedRevision, event)`, `close()`.
- [x] Implement environment-specific SQLite path/identity/version, atomic event+snapshot updates and revision checks.
- [x] Verify restart, isolation, rollback, bad identity/version/corruption.

### 2. Service and adapters
- [x] Add failing tests for `TradingService(root)`, `dispatch(command)`, `tick()`, `close()`.
- [x] Add strict configuration/command schema and locked exchange adapters; delegate Paper operations to engine.js.
- [x] Persist every mutation before replacing in-memory state; startup stopped, emergency stop durable.
- [x] Test independent configurations, PnL recovery, rejected payloads and background ticks.

### 3. Windows shell
- [x] Add Electron main/preload/service worker and a desktop dashboard reusing existing styles.
- [x] Restrict IPC sender, commands, navigation, windows, permissions and renderer networking.
- [x] Add tray close/reopen/exit behavior, explicit environment tabs and engine status.
- [x] Probe actual Electron SQLite/utility process, then smoke-test renderer and lifecycle.

### 4. Delivery
- [x] Add reproducible scripts, lockfile, Windows CI and operating/architecture documentation.
- [x] Run full tests, syntax checks, dependency audit and Windows app smoke.
- [x] Independent review; fix material findings with regression tests.
- [x] Commit/push existing feature branch; update and verify draft PR #1.

## Delivery record
Implementation commit `3e96989` pushed to `feature/demo-risk-dashboard`; draft PR #1 updated and verified on GitHub. Local final suite: 35/35, Windows Electron smoke PASS. Remote CI has its own status in the PR and is not inferred from local results.
