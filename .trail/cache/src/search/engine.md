# src/search/engine.ts

- tokenize · function · L6-L12 — function tokenize(q: string): string[]
- scoreText · function · L14-L27 — function scoreText(hay: string, tokens: string[]): number
- intentBoost · function · L30-L51 — function intentBoost(query: string, cmdName: string, mutating?: boolean): number
- searchTools · function · L57-L103 — function searchTools( query: string, tools: ToolRegistration[], limit = DEFAULT_SEARCH_LIMIT, portal = 'ww', ): SearchMatch[]
