import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const LIST_TIMEOUT_MS = 60_000;
const APPLY_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 32 * 1024 * 1024;

export interface MigrateTarget {
    tool: 'wrangler' | 'cf';
    database: string;
    extraArgs: string[];
}

export interface MigrateRemoteResult {
    skipped: boolean;
    reason?: string;
    listed: boolean;
    pending: string[];
    applied: boolean;
    ok: boolean;
    output: string;
    error?: string;
}

export function readMigrateRemoteScript(repoRoot: string): string | null {
    const pkgPath = path.join(repoRoot, 'package.json');
    if (!existsSync(pkgPath)) {
        return null;
    }
    try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
            scripts?: Record<string, string>;
        };
        const script = pkg.scripts?.['db:migrate:remote'];
        return typeof script === 'string' && script.trim() ? script : null;
    } catch {
        return null;
    }
}

export function parseMigrateTarget(script: string): MigrateTarget | null {
    const wrangler = script.match(/\bwrangler\s+d1\s+migrations\s+apply\s+(\S+)/);
    const cf = script.match(/(?:^|&&\s*|\s)cf\s+d1\s+migrations\s+apply\s+(\S+)/);
    const hit = wrangler ?? cf;
    if (!hit) {
        return null;
    }
    const extraArgs: string[] = [];
    const config = script.match(/--config(?:=|\s+)(\S+)/);
    if (config) {
        extraArgs.push('--config', config[1]);
    }
    const dir = script.match(/--dir(?:=|\s+)(\S+)/);
    if (dir) {
        extraArgs.push('--dir', dir[1]);
    }
    return {
        tool: wrangler ? 'wrangler' : 'cf',
        database: hit[1],
        extraArgs,
    };
}

export function parsePendingMigrationNames(output: string): string[] {
    const names: string[] = [];
    for (const line of output.split('\n')) {
        const m = line.match(/│\s*([^│\s]+\.sql)\s*│/);
        if (m && !names.includes(m[1])) {
            names.push(m[1]);
        }
    }
    return names;
}

export function listOutputMeansNonePending(output: string): boolean {
    if (parsePendingMigrationNames(output).length > 0) {
        return false;
    }
    return /No migrations to apply/i.test(output) || /No migrations\b/i.test(output);
}

function migrateEnv(): NodeJS.ProcessEnv {
    return { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' };
}

function spawnCaptured(
    repoRoot: string,
    command: string,
    args: string[],
    timeout: number,
): { ok: boolean; status: number | null; output: string; timedOut: boolean } {
    const r = spawnSync(command, args, {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: migrateEnv(),
        timeout,
        maxBuffer: MAX_BUFFER,
    });
    const stdout = typeof r.stdout === 'string' ? r.stdout : '';
    const stderr = typeof r.stderr === 'string' ? r.stderr : '';
    const output = [stdout, stderr]
        .filter((s) => s.trim())
        .join('\n')
        .trim();
    const timedOut = Boolean(r.error && 'code' in r.error && r.error.code === 'ETIMEDOUT');
    return {
        ok: r.status === 0 && !timedOut,
        status: r.status,
        output,
        timedOut,
    };
}

function listArgs(target: MigrateTarget): string[] {
    if (target.tool === 'wrangler') {
        return [
            'wrangler',
            'd1',
            'migrations',
            'list',
            target.database,
            '--remote',
            ...target.extraArgs,
        ];
    }
    return ['cf', 'd1', 'migrations', 'list', target.database, ...target.extraArgs];
}

export function migrateRemoteAfterPush(
    repoRoot: string,
    opts: { noMigrate?: boolean } = {},
): MigrateRemoteResult {
    const script = readMigrateRemoteScript(repoRoot);
    if (!script) {
        return {
            skipped: true,
            reason: 'no db:migrate:remote script',
            listed: false,
            pending: [],
            applied: false,
            ok: true,
            output: '',
        };
    }
    if (opts.noMigrate) {
        return {
            skipped: true,
            reason: '--no-migrate',
            listed: false,
            pending: [],
            applied: false,
            ok: true,
            output: '',
        };
    }

    const chunks: string[] = [];
    let listed = false;
    let pending: string[] = [];
    const target = parseMigrateTarget(script);
    if (target) {
        const listedRun = spawnCaptured(repoRoot, 'npx', listArgs(target), LIST_TIMEOUT_MS);
        if (listedRun.output) {
            chunks.push(listedRun.output);
        }
        if (listedRun.ok) {
            listed = true;
            pending = parsePendingMigrationNames(listedRun.output);
            if (pending.length === 0 && listOutputMeansNonePending(listedRun.output)) {
                return {
                    skipped: false,
                    listed: true,
                    pending: [],
                    applied: false,
                    ok: true,
                    output: chunks.join('\n'),
                };
            }
            if (pending.length === 0) {
                // 列表成功但格式不认识：仍走 apply，避免漏装
                listed = true;
            }
        }
    }

    const applied = spawnCaptured(repoRoot, 'npm', ['run', 'db:migrate:remote'], APPLY_TIMEOUT_MS);
    if (applied.output) {
        chunks.push(applied.output);
    }
    if (applied.timedOut) {
        return {
            skipped: false,
            listed,
            pending,
            applied: false,
            ok: false,
            output: chunks.join('\n'),
            error: 'db:migrate:remote timeout (120s)',
        };
    }
    if (!applied.ok) {
        return {
            skipped: false,
            listed,
            pending,
            applied: false,
            ok: false,
            output: chunks.join('\n'),
            error: `db:migrate:remote failed (exit ${applied.status ?? 'null'})`,
        };
    }
    return {
        skipped: false,
        listed,
        pending,
        applied: true,
        ok: true,
        output: chunks.join('\n'),
    };
}
