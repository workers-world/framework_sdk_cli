# src/workspace/wt-envelope.ts

- wtCommand · function · L12-L14 — function wtCommand(ctx: PortalContext, sub: string): string
- wtOk · function · L16-L25 — function wtOk<T>( ctx: PortalContext, sub: string, data: T, exitCode = EXIT.OK, ): ProcessEnvelope<T>
- wtErr · function · L27-L42 — function wtErr( ctx: PortalContext, sub: string, exitCode: number, error: { code: string; message: string }, data?: unknown, sideEffects?: SideEffects, ): ProcessEnvelope
- runJsonData · function · L44-L59 — function runJsonData( id: string, exitCode: number, argv: string[], skip: string[], extra?: { signal?: string; error?: string; outputTail?: string; errorTail?: string }, ): Record<string, unknown>
