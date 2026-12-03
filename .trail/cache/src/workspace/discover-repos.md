# src/workspace/discover-repos.ts

- isExcluded · function · L7-L9 — function isExcluded(name: string, extra: Set<string>): boolean
- isStandaloneGitRepo · function · L11-L21 — function isStandaloneGitRepo(dir: string): boolean
- WorkspaceRepo · interface · L23-L27 — interface WorkspaceRepo
- discoverWorkspaceRepos · function · L30-L75 — function discoverWorkspaceRepos( workspaceRoot: string, excludeNames: string[] = [], ): WorkspaceRepo[]
- discoverWorkerPackageRepos · function · L78-L100 — function discoverWorkerPackageRepos(workspaceRoot: string): string[]
