# src/portal/run.ts

- agentNotice · function · L35-L37 — function agentNotice(): string
- discoveryBanner · function · L39-L41 — function discoveryBanner(): string
- helpText · function · L43-L87 — function helpText(toolId?: string): string
- nearestToolIds · function · L89-L107 — function nearestToolIds(input: string, limit = 5): string[]
- RunPortalOptions · interface · L109-L116 — interface RunPortalOptions
- finish · function · L118-L146 — async function finish( result: ProcessEnvelope, opts: RunPortalOptions, json: boolean, ): Promise<ProcessEnvelope>
- safeHandler · function · L150-L163 — async function safeHandler( command: string, run: () => Promise<ProcessEnvelope> | ProcessEnvelope, ): Promise<ProcessEnvelope>
- firstPositionalIndex · function · L169-L193 — function firstPositionalIndex(argv: string[]): number
- commandSideEffects · function · L199-L204 — function commandSideEffects(c: { mutating?: boolean; sideEffects?: string }): string
- allDoctorChecks · function · L206-L208 — function allDoctorChecks(): import('../check/types.js').SelfCheck[]
- runPortal · function · L210-L553 — async function runPortal(opts: RunPortalOptions = {}): Promise<ProcessEnvelope>
- finishGenericToolHelp · function · L460-L471 — finishGenericToolHelp = async (): Promise<ProcessEnvelope>
