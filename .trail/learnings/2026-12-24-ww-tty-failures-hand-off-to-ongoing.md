---
title: ww TTY failures hand off to an agent by default
author: Ongoing-z
date: 2026-12-24
branch: dev_00_02_00
id: l-545d65d6
scope: repo
status: active
src: agent
touches:
  - src/portal/agent-packet.ts
  - src/portal/run.ts
  - src/portal/index.ts
  - test/portal/agent-packet.test.ts
---

## Decided
- Interactive TTY `promptAndHandoff` no longer asks Y/n. It writes the packet and opens the agent (Cursor deeplink carries only the packet path). Asking first made people copy `.ww-agent-packets/ww-*.md` by hand.
- `WW_NO_AGENT_HANDOFF=1` (or `true`) skips handoff. `--json` / non-TTY still never call the hook.
- A single detected agent hands off without stdin. Multiple agents still use the arrow picker.

## Tried and ruled out
- Defaulting to clipboard-only: that left the packet path as a human copy step.
- Auto-handoff on `--json` or CI: those callers are not sitting at a TTY.

## Watch out
- Packet handling rules still forbid push when the packet says 不要 push.
- Multi-agent picker still needs a live TTY; dead stdin skips rather than guessing.

In the code: `src/portal/agent-packet.ts` (`promptAndHandoff`, `isAgentHandoffDisabled`), `src/portal/run.ts`.
