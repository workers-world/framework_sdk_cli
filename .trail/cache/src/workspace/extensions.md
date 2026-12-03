# src/workspace/extensions.ts

- WtPortalExtension · interface · L7-L13 — interface WtPortalExtension
- assertValidWtPortalExtensions · function · L20-L39 — function assertValidWtPortalExtensions(extensions: WtPortalExtension[]): void
- setWtPortalExtensions · function · L41-L44 — function setWtPortalExtensions(ext: WtPortalExtension[]): void
- withPortalJson · function · L46-L48 — function withPortalJson(ctx: PortalContext, portalJson: boolean): PortalContext
- invokeWtExtension · function · L51-L60 — function invokeWtExtension( ext: WtPortalExtension, argv: string[], ctx: PortalContext, ): Promise<ProcessEnvelope> | ProcessEnvelope
- wtPortalExtensions · function · L62-L64 — function wtPortalExtensions(): WtPortalExtension[]
- findWtExtension · function · L66-L68 — function findWtExtension(id: string): WtPortalExtension | undefined
- wtExtensionIds · function · L70-L72 — function wtExtensionIds(): string[]
