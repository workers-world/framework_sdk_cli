# src/workspace/git-bump.ts

- GitRunResult · interface · L4-L10 — interface GitRunResult
- git · function · L12-L29 — function git(args: string[], cwd: string): GitRunResult
- gitIsRepo · function · L31-L33 — function gitIsRepo(dir: string): boolean
- gitWorktreeClean · function · L35-L38 — function gitWorktreeClean(dir: string): boolean
- gitHeadSubject · function · L40-L46 — function gitHeadSubject(dir: string): string | null
- gitUpstreamRef · function · L48-L54 — function gitUpstreamRef(dir: string): string | null
- UpstreamAncestry · type · L57-L57 — type UpstreamAncestry = 'on-upstream' | 'not-on-upstream' | 'unverifiable';
- gitCommitIsOnUpstream · function · L64-L79 — function gitCommitIsOnUpstream(dir: string, commit: string): UpstreamAncestry
- gitAheadCount · function · L81-L92 — function gitAheadCount(dir: string): number
- gitIsMergeCommit · function · L94-L97 — function gitIsMergeCommit(dir: string, commit: string): boolean
- BumpCommitInfo · interface · L99-L102 — interface BumpCommitInfo
- collectUnpushedBumpChainFromHead · function · L105-L161 — function collectUnpushedBumpChainFromHead(dir: string): { commits: BumpCommitInfo[]; stopReason?: string; }
- headIsUnpushedBumpTip · function · L163-L173 — function headIsUnpushedBumpTip(dir: string): boolean
- SquashPlan · interface · L175-L179 — interface SquashPlan
- planSquashForRepo · function · L181-L205 — function planSquashForRepo( dir: string, repoLabel: string, ): { plan: SquashPlan | null; skipReason?: string }
- applySquashPlan · function · L207-L221 — function applySquashPlan(dir: string, plan: SquashPlan): GitRunResult
