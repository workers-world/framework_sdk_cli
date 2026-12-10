import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname } from 'node:path';
import { listQueued, loadReviewInbox } from './inbox.js';
import { daemonMetaPath, daemonPidPath, daemonSocketPath, workbenchCacheDir } from './paths.js';
import { runReviewScan } from './scan.js';

export interface DaemonMeta {
    pid: number;
    workspaceRoot: string;
    startedAt: string;
    intervalMs: number;
    lastScanAt?: string;
    lastQueuedCount?: number;
    port?: number;
}

export interface DaemonOptions {
    workspaceRoot: string;
    home?: string;
    intervalMs?: number;
    /** Prefer TCP loopback when unix socket unavailable (Windows). */
    preferTcp?: boolean;
    onLog?: (line: string) => void;
}

const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;

export function readDaemonMeta(home?: string): DaemonMeta | null {
    const path = daemonMetaPath(home);
    if (!existsSync(path)) {
        return null;
    }
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as DaemonMeta;
    } catch {
        return null;
    }
}

export function isDaemonAlive(home?: string): boolean {
    const meta = readDaemonMeta(home);
    if (!meta?.pid) {
        return false;
    }
    try {
        process.kill(meta.pid, 0);
        return true;
    } catch {
        return false;
    }
}

function writeMeta(meta: DaemonMeta, home?: string): void {
    const path = daemonMetaPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    writeFileSync(daemonPidPath(home), `${meta.pid}\n`, 'utf8');
}

function clearMeta(home?: string): void {
    for (const p of [daemonMetaPath(home), daemonPidPath(home), daemonSocketPath(home)]) {
        try {
            unlinkSync(p);
        } catch {
            /* ignore */
        }
    }
}

function scanOnce(
    workspaceRoot: string,
    home: string | undefined,
    log: (s: string) => void,
): number {
    const result = runReviewScan({ workspaceRoot, home });
    const queued = listQueued(loadReviewInbox(home)).length;
    log(
        `scan: repos=${result.scannedRepos} considered=${result.considered} newQueued=${result.queued} skipped=${result.skipped} inboxQueued=${queued}`,
    );
    return result.newQueuedIds.length;
}

/**
 * Run the headless workbench daemon (blocks). Single-instance via pid file.
 * Serves `GET /inbox` and `POST /scan` on unix socket or TCP for TUI attach.
 */
export async function runWorkbenchDaemon(opts: DaemonOptions): Promise<void> {
    const home = opts.home;
    const log = opts.onLog ?? ((s) => process.stderr.write(`${s}\n`));
    const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;

    mkdirSync(workbenchCacheDir(home), { recursive: true });

    if (isDaemonAlive(home)) {
        const existing = readDaemonMeta(home);
        throw new Error(`daemon already running (pid ${existing?.pid ?? '?'})`);
    }
    clearMeta(home);

    let lastQueued = listQueued(loadReviewInbox(home)).length;
    const meta: DaemonMeta = {
        pid: process.pid,
        workspaceRoot: opts.workspaceRoot,
        startedAt: new Date().toISOString(),
        intervalMs,
    };

    const server: Server = createServer((req, res) => {
        const url = req.url ?? '/';
        if (req.method === 'GET' && (url === '/health' || url === '/')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ...meta, lastQueuedCount: lastQueued }));
            return;
        }
        if (req.method === 'GET' && url.startsWith('/inbox')) {
            const store = loadReviewInbox(home);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
                JSON.stringify({
                    updatedAt: store.updatedAt,
                    queued: listQueued(store),
                    items: store.items,
                }),
            );
            return;
        }
        if (req.method === 'POST' && url === '/scan') {
            const added = scanOnce(opts.workspaceRoot, home, log);
            meta.lastScanAt = new Date().toISOString();
            lastQueued = listQueued(loadReviewInbox(home)).length;
            meta.lastQueuedCount = lastQueued;
            writeMeta(meta, home);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, newQueued: added, queued: lastQueued }));
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });

    const useTcp = opts.preferTcp === true || process.platform === 'win32';
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        if (useTcp) {
            server.listen(0, '127.0.0.1', () => {
                const addr = server.address();
                if (addr && typeof addr === 'object') {
                    meta.port = addr.port;
                }
                resolve();
            });
        } else {
            const sock = daemonSocketPath(home);
            try {
                unlinkSync(sock);
            } catch {
                /* ignore */
            }
            server.listen(sock, () => resolve());
        }
    });

    writeMeta(meta, home);
    log(`daemon listening pid=${meta.pid} port=${meta.port ?? 'unix'} intervalMs=${intervalMs}`);

    const tick = () => {
        try {
            const prev = lastQueued;
            scanOnce(opts.workspaceRoot, home, log);
            meta.lastScanAt = new Date().toISOString();
            lastQueued = listQueued(loadReviewInbox(home)).length;
            meta.lastQueuedCount = lastQueued;
            writeMeta(meta, home);
            if (prev === 0 && lastQueued > 0) {
                log(`notify: queued ${lastQueued} (0→N)`);
            }
        } catch (err) {
            log(`scan error: ${err instanceof Error ? err.message : String(err)}`);
        }
    };

    // Initial scan then interval
    tick();
    const timer = setInterval(tick, intervalMs);

    const shutdown = () => {
        clearInterval(timer);
        server.close();
        clearMeta(home);
        log('daemon stopped');
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    await new Promise(() => {
        /* run forever */
    });
}

/** Optional OS supervisor snippets (adapters; not required for core). */
export function launchdPlist(opts: {
    label?: string;
    wwBin: string;
    workspaceRoot: string;
    home?: string;
}): string {
    const label = opts.label ?? 'uk.mailworld.ww-wb-daemon';
    const home = opts.home ?? process.env.HOME ?? '';
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${opts.wwBin}</string>
    <string>wb</string>
    <string>daemon</string>
    <string>--workspace</string>
    <string>${opts.workspaceRoot}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>WorkingDirectory</key><string>${opts.workspaceRoot}</string>
  <key>StandardOutPath</key><string>${home}/.cache/ww/workbench/daemon.out.log</string>
  <key>StandardErrorPath</key><string>${home}/.cache/ww/workbench/daemon.err.log</string>
</dict>
</plist>
`;
}

export function systemdUserUnit(opts: { wwBin: string; workspaceRoot: string }): string {
    return `[Unit]
Description=ww workbench review daemon
After=default.target

[Service]
Type=simple
WorkingDirectory=${opts.workspaceRoot}
ExecStart="${opts.wwBin}" wb daemon --workspace "${opts.workspaceRoot}"
Restart=on-failure

[Install]
WantedBy=default.target
`;
}
