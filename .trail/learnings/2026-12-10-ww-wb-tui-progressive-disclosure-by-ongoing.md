---
title: ww wb tui progressive disclosure by repo then commit multi-select
author: Ongoing-z
date: 2026-12-10
branch: dev_00_02_00
id: l-6357da57
scope: repo
status: active
src: agent
touches:
  - package.json
  - src/workbench/index.ts
  - src/workbench/tui.ts
---

## Decided

ww wb TUI is progressive disclosure: first level shows only repo rows with queued counts (+/- totals). Enter expands/collapses commits under a repo. Space multi-selects at repo (all-or-none) or commit grain; r/d act on selection, else cursor fallback (whole repo or one commit). Clear selection with c.

## Tried and ruled out

Flat commit list as the default first screen — too noisy across many repos. Menubar/notification-centric surface — kept daemon + detachable TUI instead.

## Watch out

Selection is by inbox item id; refresh drops ids that left queued. Closing TUI must not kill the daemon.

In the code:
- framework_sdk_cli/src/workbench/tui-model.ts
- framework_sdk_cli/src/workbench/tui.ts
