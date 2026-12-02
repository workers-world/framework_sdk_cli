# src/workspace/bump-messages.ts

- BumpMessageKind · type · L8-L8 — type BumpMessageKind = 'deps' | 'ci-actions' | 'lock-refresh';
- bumpMessageKind · function · L10-L22 — function bumpMessageKind(subject: string): BumpMessageKind | null
- isBumpCommitSubject · function · L24-L26 — function isBumpCommitSubject(subject: string): boolean
- parseDepsBumpSubject · function · L29-L35 — function parseDepsBumpSubject(subject: string): { sdk: string; version: string } | null
- parseActionsBumpSubject · function · L37-L43 — function parseActionsBumpSubject(subject: string): { tag: string } | null
- composeSquashCommitMessage · function · L45-L89 — function composeSquashCommitMessage(subjects: string[]): string
- composeMultiDepsBumpMessage · function · L92-L111 — function composeMultiDepsBumpMessage( entries: Array<{ sdk: string; version: string }>, ): string
