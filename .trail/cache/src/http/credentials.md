# src/http/credentials.ts

- WwCredentialsFile · type · L5-L14 — type WwCredentialsFile = { credential_id: string; token: string; prefix: string; principal: string; scopes: string[]; issued_at: string; expires_at: string | null; key1_base: string; };
- resolveWwConfigDir · function · L16-L26 — function resolveWwConfigDir(env: NodeJS.ProcessEnv = process.env): string
- credentialsPath · function · L28-L30 — function credentialsPath(env: NodeJS.ProcessEnv = process.env): string
- readCredentials · function · L32-L44 — function readCredentials(env: NodeJS.ProcessEnv = process.env): WwCredentialsFile | null
- writeCredentials · function · L46-L59 — function writeCredentials( file: WwCredentialsFile, env: NodeJS.ProcessEnv = process.env, ): string
- deleteCredentials · function · L61-L69 — function deleteCredentials(env: NodeJS.ProcessEnv = process.env): boolean
