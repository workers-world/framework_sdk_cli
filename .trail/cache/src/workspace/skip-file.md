# src/workspace/skip-file.ts

- WorkspaceSkipData · interface · L8-L10 — interface WorkspaceSkipData
- skipFilePath · function · L12-L14 — function skipFilePath(workspaceRoot: string): string
- normalizeRepoName · function · L16-L26 — function normalizeRepoName(raw: string): string
- uniqueRepos · function · L28-L40 — function uniqueRepos(names: string[]): string[]
- loadSkipFile · function · L42-L62 — function loadSkipFile(workspaceRoot: string): WorkspaceSkipData
- SkipFileParseError · class · L64-L72 — class SkipFileParseError extends Error
- constructor · method · L65-L71 — constructor( readonly filePath: string, detail: string, )
- saveSkipFile · function · L74-L81 — function saveSkipFile(workspaceRoot: string, data: WorkspaceSkipData): void
- skipsFor · function · L83-L85 — function skipsFor(workspaceRoot: string, id: string): string[]
