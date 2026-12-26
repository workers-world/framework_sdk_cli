---
title: TTY update handoff packets must keep FAIL step text
author: Ongoing-z
date: 2026-12-26
branch: dev_00_03_00
id: l-92d0aa02
scope: repo
status: active
src: agent
touches:
  - src/check/format-doctor.ts
  - src/portal/agent-packet.ts
  - src/portal/run.ts
  - src/update/portal-update.ts
  - test/portal/agent-packet.test.ts
  - test/portal/handler-crash.test.ts
---

## Decided
- `ww update` on a TTY used to return `UPDATE_FAILED` / `update exited with errors` with no `data.steps`. Agent packets are built only from the envelope, so the handoff file lost the real FAIL line.
- TTY and `--json` update now both go through `envelopeFromSelfUpdate`, which puts FAIL step text in `error.message` and `details`.
- `renderAgentPacket` adds a `### 详细报错` section from `error.details`, update steps, and doctor fail/warn checks. Generic messages such as `exit 1` or `update exited with errors` are not treated as enough evidence.

## Tried and ruled out
- Only pasting stderr tails into the packet: TTY update already printed FAIL to the terminal, but handoff never captured those lines into the envelope.

## Watch out
- PATH `ww` is the R2 artifact install. Packet/update code changes land in the installed CLI only after SDK+ww publish and `ww update`.

In the code: `framework_sdk_cli/src/portal/agent-packet.ts` (`collectPacketFailureDetails`, `renderAgentPacket`); `framework_sdk_cli/src/update/portal-update.ts` (`envelopeFromSelfUpdate`); `ww/src/update/sdk-update.mjs`.
