# src/http/load-dotenv.ts

- LoadDotEnvOptions · type · L5-L12 — type LoadDotEnvOptions = { /** 搜索起点；默认 process.cwd() */ cwd?: string; /** 显式文件路径（优先于 cwd 搜索）；也可设 env WW_ENV_FILE / DOTENV_PATH */ path?: string; /** 向上查找层数上限（含 cwd）；默认 8 */ maxDepth?: number; };
- LoadDotEnvResult · type · L14-L17 — type LoadDotEnvResult = { path: string | null; keys: string[]; };
- resetDotEnvLoadedForTests · function · L22-L24 — function resetDotEnvLoadedForTests(): void
- parseDotEnv · function · L27-L36 — function parseDotEnv(text: string): Record<string, string>
- resolveEnvFilePath · function · L38-L59 — function resolveEnvFilePath(opts: LoadDotEnvOptions = {}): string | null
- loadDotEnv · function · L65-L80 — function loadDotEnv(opts: LoadDotEnvOptions = {}): LoadDotEnvResult
- ensureDotEnvLoaded · function · L83-L89 — function ensureDotEnvLoaded(): void
