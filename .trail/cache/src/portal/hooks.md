# src/portal/hooks.ts

- PortalHooks · interface · L5-L9 — interface PortalHooks
- registerPortalHooks · function · L14-L16 — function registerPortalHooks(next: PortalHooks): void
- clearPortalHooks · function · L18-L20 — function clearPortalHooks(): void
- getPortalHooks · function · L22-L24 — function getPortalHooks(): PortalHooks
- registerExtraChecks · function · L26-L28 — function registerExtraChecks(checks: SelfCheck[]): void
- clearExtraChecks · function · L30-L32 — function clearExtraChecks(): void
- getExtraChecks · function · L34-L36 — function getExtraChecks(): SelfCheck[]
- UpdateHandler · type · L38-L41 — type UpdateHandler = ( argv: string[], ctx: PortalContext, ) => Promise<ProcessEnvelope> | ProcessEnvelope;
- registerPortalUpdate · function · L45-L47 — function registerPortalUpdate(handler: UpdateHandler): void
- clearPortalUpdate · function · L49-L51 — function clearPortalUpdate(): void
- getPortalUpdateHandler · function · L53-L55 — function getPortalUpdateHandler(): UpdateHandler | null
