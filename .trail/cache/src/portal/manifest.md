# src/portal/manifest.ts

- ManifestSideEffects · type · L19-L19 — type ManifestSideEffects = 'none' | 'local' | 'remote';
- ManifestConfirmFlag · type · L20-L20 — type ManifestConfirmFlag = '--confirm' | '--apply';
- ManifestCommand · interface · L22-L35 — interface ManifestCommand
- ToolManifest · interface · L37-L52 — interface ToolManifest
- ManifestValidationIssue · interface · L54-L57 — interface ManifestValidationIssue
- validateManifest · function · L61-L137 — function validateManifest(raw: unknown): { ok: boolean; manifest?: ToolManifest; issues: ManifestValidationIssue[]; }
- sdkRangeSatisfied · function · L140-L165 — function sdkRangeSatisfied(range: string, version: string): boolean
- SemVer · interface · L167-L171 — interface SemVer
- parseSemver · function · L173-L179 — function parseSemver(s: string): SemVer | null
- compareSemver · function · L181-L189 — function compareSemver(a: SemVer, b: SemVer): number
- readSdkVersionFromPackage · function · L199-L228 — function readSdkVersionFromPackage(): string
- manifestCommandMutating · function · L230-L232 — function manifestCommandMutating(cmd: ManifestCommand): boolean
