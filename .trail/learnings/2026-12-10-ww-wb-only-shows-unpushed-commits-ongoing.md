---
title: ww wb only shows unpushed commits with TUI column headers
author: Ongoing-z
date: 2026-12-10
branch: dev_00_02_00
id: l-9b592225
scope: repo
status: active
replaces: l-6357da57
src: agent
touches:
  - package.json
  - src/workbench/index.ts
  - src/workbench/scan.ts
  - src/workbench/tui.ts
  - src/workbench/types.ts
  - test/workbench/inbox-scan.test.ts
---

## Decided

Workbench inbox only surfaces commits not yet on the tracking remote (`@{upstream}..HEAD`), because the user only wants unpushed work for review — already-synced history is noise. Fully synced repos and repos with no upstream produce an empty scan for the same reason. Queued items that later land on upstream are pruned to done on scan/inbox/tui refresh, otherwise a push would leave stale rows. TUI shows column headers so SEL/REPO/N/+/- and expanded SHA/AUTHOR/WHEN/+/-/SUBJECT are readable without guessing.

## Tried and ruled out

Scanning `cursor..HEAD` or bare `HEAD` history, because that re-listed already-pushed commits after sync. Dumping local-only repos with no upstream as review candidates, because there is no remote to be "unpushed" against.

## Watch out

No upstream ⇒ nothing to show (by design). Prune uses `gitCommitIsOnUpstream`; unverifiable ancestry is left queued so we do not drop candidates on shallow clones.

In the code:
- framework_sdk_cli/src/workbench/scan.ts resolveScanRange + pruneSyncedQueued
- framework_sdk_cli/src/workbench/tui.ts headers
