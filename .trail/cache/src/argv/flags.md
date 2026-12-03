# src/argv/flags.ts

- hasConfirmFlag · function · L4-L6 — function hasConfirmFlag(argv: string[]): boolean
- hasWriteConfirmFlag · function · L9-L11 — function hasWriteConfirmFlag(argv: string[]): boolean
- mapConfirmToApplyArgv · function · L14-L22 — function mapConfirmToApplyArgv(argv: string[]): string[]
- hasJsonFlag · function · L24-L26 — function hasJsonFlag(argv: string[]): boolean
- stripFlags · function · L28-L31 — function stripFlags(argv: string[], flags: string[] = ['--confirm', '--json']): string[]
- parseNamedArgs · function · L33-L73 — function parseNamedArgs(argv: string[]): { flags: Set<string>; named: Record<string, string>; positional: string[]; }
