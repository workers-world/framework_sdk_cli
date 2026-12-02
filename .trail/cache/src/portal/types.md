# src/portal/types.ts

- CommandHandler · type · L3-L6 — type CommandHandler = ( argv: string[], ctx: PortalContext, ) => Promise<ProcessEnvelope> | ProcessEnvelope;
- PortalContext · interface · L8-L17 — interface PortalContext
- CommandFlagSpec · interface · L19-L24 — interface CommandFlagSpec
- CommandSideEffects · type · L26-L26 — type CommandSideEffects = 'none' | 'local' | 'remote';
- ToolCommand · interface · L28-L41 — interface ToolCommand
- ToolRegistration · interface · L43-L62 — interface ToolRegistration
- SearchMatch · interface · L64-L73 — interface SearchMatch
