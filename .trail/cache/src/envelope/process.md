# src/envelope/process.ts

- ProcessErrorFix · interface · L13-L19 — interface ProcessErrorFix
- ProcessError · interface · L21-L26 — interface ProcessError
- ProcessEnvelope · interface · L29-L42 — interface ProcessEnvelope<TData = unknown>
- okEnvelope · function · L44-L62 — function okEnvelope<TData>( command: string, data: TData, extras?: { warnings?: string[]; meta?: Record<string, unknown> }, ): ProcessEnvelope<TData>
- errorEnvelope · function · L64-L83 — function errorEnvelope( command: string, code: ExitCode, error: ProcessError, opts?: { data?: unknown; warnings?: string[]; meta?: Record<string, unknown> }, ): ProcessEnvelope
- needConfirmEnvelope · function · L86-L106 — function needConfirmEnvelope( command: string, data: unknown, message = 'confirm required; re-run with --confirm after user approval', opts?: { rerun?: string }, ): ProcessEnvelope
- writeDrained · function · L109-L114 — async function writeDrained(stream: NodeJS.WritableStream, chunk: string): Promise<void>
- writeEnvelope · function · L116-L146 — async function writeEnvelope( env: ProcessEnvelope, opts: { json: boolean; stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream }, ): Promise<void>
