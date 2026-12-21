---
title: ww agent picker uses arrow keys on TTY
author: Ongoing-z
date: 2026-12-21
branch: dev_00_02_00
id: l-d0668a37
scope: repo
status: active
src: agent
touches:
  - src/portal/agent-packet.ts
  - test/portal/agent-packet.test.ts
---

## Decided
- Multi-agent handoff on a real TTY is an arrow-key menu (`↑↓` move, Enter confirm, Esc/Ctrl+C cancel). `default_agent` starts highlighted. Numbered `选择 [N]:` stays only as fallback when stdin has no `setRawMode` (tests / non-TTY streams).
- `/dev/tty` fallback must open `tty.ReadStream`, not `fs.createReadStream`. The fs stream has no `isTTY`/`setRawMode`, so arrows would silently fall back to typing numbers after a child process closed stdin.

## Tried and ruled out
- Keeping `选择 [N]:` as the TTY prompt: the user asked to select with arrows instead of typing an index.

## Watch out
- Close the line reader before raw-mode select, or its `data` listener swallows keypresses.
- Restore cooked mode after the picker so a spawned agent CLI still inherits a normal stdin.

In the code: `framework_sdk_cli/src/portal/tty-select.ts`, `src/portal/agent-packet.ts` (`pickAgentIndex`, `openDevTty`, `createLineReader`).
