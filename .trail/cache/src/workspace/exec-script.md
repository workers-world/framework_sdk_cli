# src/workspace/exec-script.ts

- RunToolResult · interface · L8-L19 — interface RunToolResult
- createTail · function · L24-L40 — function createTail(): { push: (chunk: string) => void; readonly value: string | undefined; }
- push · method · L30-L35 — push(chunk: string)
- value · method · L36-L38 — get value(): string | undefined
- createLineWriter · function · L42-L85 — function createLineWriter( stream: NodeJS.WritableStream, color: boolean, flushPartials: boolean, ): { write: (chunk: string) => void; flush: () => void; }
- write · method · L52-L77 — write(chunk: string)
- flush · method · L78-L83 — flush()
- runWorkspaceTool · function · L87-L198 — async function runWorkspaceTool( tool: WorkspaceTool, args: string[], workspaceRoot: string, opts: { json: boolean; io?: { stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream }; }, ): Promise<RunToolResult>
