# src/update/portal-update.ts

- RunSelfUpdateStep · interface · L11-L14 — interface RunSelfUpdateStep
- RunSelfUpdateOptions · interface · L16-L21 — interface RunSelfUpdateOptions
- runSelfUpdateSourceMode · function · L23-L40 — function runSelfUpdateSourceMode(options: RunSelfUpdateOptions): { steps: RunSelfUpdateStep[]; exitCode: ExitCode; }
- envelopeFromSelfUpdate · function · L42-L56 — function envelopeFromSelfUpdate( portal: string, steps: RunSelfUpdateStep[], exitCode: ExitCode, ): ProcessEnvelope
- runPortalUpdateJson · function · L58-L83 — function runPortalUpdateJson( portal: string, argv: string[], _ctx: PortalContext, run: (argv: string[]) => Promise<{ steps: RunSelfUpdateStep[]; exitCode: ExitCode }>, ): Promise<ProcessEnvelope>
