# src/check/run.ts

- runChecks · function · L5-L38 — async function runChecks( checks: SelfCheck[], ctx: CheckContext, options?: { ids?: string[]; timeoutMs?: number }, ): Promise<CheckRunItem[]>
- withTimeout · function · L40-L52 — async function withTimeout<T>(p: Promise<T> | T, ms: number): Promise<T>
- checksHaveFailure · function · L54-L56 — function checksHaveFailure(items: CheckRunItem[]): boolean
