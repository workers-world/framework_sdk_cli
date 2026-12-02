# src/http/map-worker-io.ts

- hostIsCloudflareAccess · function · L10-L13 — function hostIsCloudflareAccess(hostname: string): boolean
- isAuthorityDelimiter · function · L15-L25 — function isAuthorityDelimiter(ch: string): boolean
- readAuthority · function · L27-L33 — function readAuthority(text: string, start: number): string
- hostnameFromAuthority · function · L35-L44 — function hostnameFromAuthority(authority: string): string | null
- sampleReferencesCloudflareAccessHost · function · L47-L79 — function sampleReferencesCloudflareAccessHost(text: string): boolean
- looksLikeHtml · function · L81-L96 — function looksLikeHtml(text: string): boolean
- safeMessageFromRaw · function · L98-L103 — function safeMessageFromRaw(rawText: string | undefined, status: number): string
- mapHttpStatusToExit · function · L105-L116 — function mapHttpStatusToExit(status: number): ExitCode
- mapWorkerIoToProcess · function · L122-L171 — function mapWorkerIoToProcess( command: string, result: FetchBearerResult, opts?: { /** 若 HTTP 400 且 type 匹配，当作 NEED_CONFIRM（exit 2） */ previewType?: string; forceExit?: ExitCode; }, ): ProcessEnvelope
