# src/portal/discover.ts

- DiscoverIssue · interface · L13-L17 — interface DiscoverIssue
- LoadToolsResult · interface · L19-L23 — interface LoadToolsResult
- ToolModuleShape · interface · L25-L34 — interface ToolModuleShape
- readPortalTools · function · L36-L44 — function readPortalTools(portalRoot: string): string[]
- resolveToolSpecifier · function · L46-L53 — function resolveToolSpecifier(portalRoot: string, spec: string): string
- clearDiscoverState · function · L57-L59 — function clearDiscoverState(): void
- loadTools · function · L61-L147 — async function loadTools(options: { portalRoot: string; registerOpts?: Record<string, unknown>; }): Promise<LoadToolsResult>
- applyManifestToRegistration · function · L150-L174 — function applyManifestToRegistration( tool: ToolRegistration, manifest: ToolManifest, ): ToolRegistration
