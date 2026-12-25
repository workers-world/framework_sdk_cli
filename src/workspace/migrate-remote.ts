import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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

export function resolveMigrationsDir(script: string | null): string {
    if (script) {
        const dir = script.match(/--dir(?:=|\s+)(\S+)/);
        if (dir) {
            return dir[1].replace(/^\.\//, '');
        }
    }
    return 'migrations';
}

export function listLocalMigrationSql(repoRoot: string, script: string | null = null): string[] {
    const abs = path.resolve(repoRoot, resolveMigrationsDir(script));
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
        return [];
    }
    const names: string[] = [];
    const walk = (dir: string, prefix: string): void => {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
            if (ent.name.startsWith('.')) {
                continue;
            }
            const next = path.join(dir, ent.name);
            const relName = prefix ? `${prefix}/${ent.name}` : ent.name;
            if (ent.isDirectory()) {
                walk(next, relName);
            } else if (ent.isFile() && ent.name.endsWith('.sql')) {
                names.push(relName);
            }
        }
    };
    walk(abs, '');
    return names.sort();
}

export function hasLocalMigrationSql(repoRoot: string, script: string | null = null): boolean {
    return listLocalMigrationSql(repoRoot, script).length > 0;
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
    if (/No migrations to apply/i.test(output) || /No migrations\b/i.test(output)) {
        return true;
    }
    // cf d1 migrations list 无待应用时返回 []
    return /(^|\n)\[\](\n|$)/.test(output.trim());
}

export function pickMigrateDiagnosticLines(output: string): string {
    const kept = output
        .split('\n')
        .filter((line) =>
            /(?:ERROR|FAIL|✘|could not be found|Expected a D1|code:\s*\d+|ETIMEDOUT|timed out|Unauthorized|\b403\b|\b401\b|\b7404\b)/i.test(
                line,
            ),
        );
    if (kept.length > 0) {
        return kept.join('\n').trim();
    }
    return output.trim();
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

function skippedResult(reason: string): MigrateRemoteResult {
    return {
        skipped: true,
        reason,
        listed: false,
        pending: [],
        applied: false,
        ok: true,
        output: '',
    };
}

export function migrateRemoteAfterPush(
    repoRoot: string,
    opts: { noMigrate?: boolean } = {},
): MigrateRemoteResult {
    const script = readMigrateRemoteScript(repoRoot);
    if (!script) {
        return skippedResult('no db:migrate:remote script');
    }
    if (!hasLocalMigrationSql(repoRoot, script)) {
        return skippedResult('no local migration sql');
    }
    if (opts.noMigrate) {
        return skippedResult('--no-migrate');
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
                    output: '',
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
            output: pickMigrateDiagnosticLines(chunks.join('\n')),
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
            output: pickMigrateDiagnosticLines(chunks.join('\n')),
            error: `db:migrate:remote failed (exit ${applied.status ?? 'null'})`,
        };
    }
    return {
        skipped: false,
        listed,
        pending,
        applied: true,
        ok: true,
        output: '',
    };
}
