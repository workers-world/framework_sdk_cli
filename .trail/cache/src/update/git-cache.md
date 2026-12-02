# src/update/git-cache.ts

- RepoCache · interface · L12-L18 — interface RepoCache
- UpdateCache · interface · L20-L23 — interface UpdateCache
- readCache · function · L25-L35 — function readCache(file: string): UpdateCache
- updateCache · function · L37-L47 — function updateCache(file: string, patch: Record<string, Partial<RepoCache>>): UpdateCache
- readText · function · L49-L55 — function readText(p: string): string | null
- gitDirs · function · L57-L76 — function gitDirs(repo: string): { gitDir: string; commonDir: string } | null
- readGitHead · function · L78-L112 — function readGitHead(repo: string): { sha: string; branch: string | null } | null
- git · function · L114-L134 — function git( repo: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv; raw?: boolean } = {}, ): { ok: boolean; stdout: string; stderr: string }
- refreshRepos · function · L136-L174 — function refreshRepos(options: { repos: string[]; file?: string; fetch: 'auto' | 'always' | 'never'; markFetched?: boolean; now?: number; env?: NodeJS.ProcessEnv; }): UpdateCache
