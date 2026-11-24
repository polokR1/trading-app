# Daily Goal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Add an optional, persisted rolling 24-hour net-profit goal to Auto Paper and clarify when legacy Paper automatic entries are disabled.

**Architecture:** Global settings store the target percentage and action, disabled by default. Auto Paper maintains a strict persisted session ledger and computes progress from complete fresh liquidation equity. Renderer snapshots carry progress to the bilingual UI. Exchange adapters remain unchanged.

**Tech Stack:** Node 22+, Electron, SQLite, plain JavaScript, Windows NSIS.

**Spec:** [Daily goal specification](../../DAILY-GOAL.md)

## Global Constraints

- Keep brand PoloqP and work on existing feature/demo-risk-dashboard.
- No Live order submission, secret in renderer, automatic exchange Demo order, relaxed entry threshold or increased risk.
- Preserve validated 0.7.3 balances, positions, history and settings through explicit migrations.
- Target defaults to disabled; supported actions are pause and observe; period is rolling 24 hours.

## Review Focus

- Incomplete/stale prices must not produce a false target hit or reset the baseline.
- Restart and repeated Start must preserve an existing goal pause.
- Changed goal configuration must not erase existing risk limits.
- Estimated closing fees and actual local closing fees must agree without double charging.
- Language changes and unrelated snapshots must preserve unsaved goal drafts.

## Tasks

- [x] Core ledger: backend/auto-paper.js, backend/auto-portfolio.js, tests/daily-goal.test.js. Red-green threshold, fee, rollover, restart, missing-price, migration and risk-precedence tests passed.
- [x] Settings bridge: backend/app-settings.js, backend/app-operations.js, backend/service.js, tests/daily-settings.test.js. Defaults, limits, exact legacy migration and paused-only changes passed.
- [x] UI: desktop/ui.js, desktop/index.html, desktop/i18n.js, desktop/desktop.css, tests/daily-goal-ui.test.js. Draft retention, edit locks, null values, progress and translations tested. Renderer emits poloqp-auto and clearly labels legacy auto-entry state.
- [x] Local integration: product smoke, 166 tests, 50-file syntax check and independent review passed. Current Windows/Linux CI results are linked in PR #1 after pushing.
- [x] Delivery: NSIS and payload verified, seven databases backed up, 0.8.0 installed and financial/configuration preservation compared after migration. Native installed-window inspection could not activate/capture the panel; user confirmation remains separate. No exchange orders submitted.
