# src/check/passive.ts

- truthyEnv · function · L15-L17 — function truthyEnv(v: string | undefined): boolean
- shouldRunPassiveNotify · function · L19-L42 — function shouldRunPassiveNotify(options: { argv: string[]; env: NodeJS.ProcessEnv; stdout: { isTTY?: boolean }; stderr: { isTTY?: boolean }; }): boolean
- PassiveNotifyResult · interface · L44-L47 — interface PassiveNotifyResult
- passiveNotify · function · L49-L105 — async function passiveNotify(options: { argv: string[]; checks: SelfCheck[]; ctx: CheckContext; stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream; env?: NodeJS.ProcessEnv; budgetMs?: number; }): Promise<PassiveNotifyResult>
