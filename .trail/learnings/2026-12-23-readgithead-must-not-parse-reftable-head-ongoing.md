---
title: readGitHead must not parse reftable HEAD as a real branch
author: Ongoing-z
date: 2026-12-23
branch: dev_00_02_00
id: l-182b818a
scope: repo
status: active
src: agent
touches:
  - src/update/git-cache.ts
---

## Decided
- Keep the files-backend fast path in `readGitHead` (direct `.git/HEAD` / loose refs / `packed-refs` reads) because update self-check runs on every `ww` start.
- When HEAD is the reftable stub `ref: refs/heads/.invalid`, or loose+packed both miss, fall back to `git rev-parse HEAD` and `git symbolic-ref --quiet --short HEAD`. Reftable stores the real HEAD in `.git/reftable/`; detached reftable HEAD is still the stub, so the files-backend detached-SHA path never applies.
- Keep the duplicate `readGitHead` in `ww/src/update/state.mjs` in sync. `ww update` must still run when the SDK is broken, so it cannot import `framework_sdk_cli`.

## Tried and ruled out
- Teaching `readGitHead` to parse the reftable binary format: unnecessary; plumbing (`rev-parse` / `symbolic-ref`) already works on both backends.
- Changing `ww wt` pull/push/here-push porcelain commands for Git 2.98: 2.98 is a feature release; those commands are unchanged. The real gap is on-disk ref reads.

## Watch out
- Git 2.98 renamed `--ref-format` to `--ref-storage-format`, but `--ref-format=reftable` is still accepted as an alias.
- Do not treat a null `readGitHead` on a reftable repo as "not a git repo"; that silently skipped the behind-origin self-check.

In the code: `framework_sdk_cli/src/update/git-cache.ts`, `ww/src/update/state.mjs`.
