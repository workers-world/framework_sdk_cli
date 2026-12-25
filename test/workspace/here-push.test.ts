import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT } from '../../src/envelope/index.js';
import { clearRegisteredTools, runPortal } from '../../src/portal/index.js';
import { registerWorkspaceTools } from '../../src/workspace/index.js';
import { isolatedWorkspaceFixture } from '../fixtures/isolated-workspace.js';

function nullIo() {
    return { write: () => true } as unknown as NodeJS.WritableStream;
}

function captureIo() {
    const chunks: string[] = [];
    const stream = {
        write: (chunk: string | Uint8Array) => {
            chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
            return true;
        },
    } as unknown as NodeJS.WritableStream;
    return { stream, text: () => chunks.join('') };
}

function initBareRepo(): { root: string; cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), 'ww-here-push-'));
    execFileSync('git', ['init', '-b', 'dev_00_01_00'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: root });
    // 本机全局 commit.gpgsign=true 会让 git commit 走 gpg 签名（慢、易超时），测试内关闭
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: root });
    writeFileSync(join(root, 'README.md'), 'hello\n');
    writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({
            name: 'here-push-fixture',
            scripts: { check: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
        }),
    );
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root });
    return {
        root,
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
}

describe('ww wt here-push', () => {
    let workspace: ReturnType<typeof isolatedWorkspaceFixture>;
    let repo: ReturnType<typeof initBareRepo>;
    let prevCwd: string;

    beforeEach(() => {
        workspace = isolatedWorkspaceFixture();
        repo = initBareRepo();
        prevCwd = process.cwd();
        vi.stubEnv('WW_WORKSPACE_ROOT', workspace.root);
        registerWorkspaceTools();
        process.chdir(repo.root);
    });

    afterEach(() => {
        process.chdir(prevCwd);
        clearRegisteredTools();
        vi.unstubAllEnvs();
        repo.cleanup();
        workspace.cleanup();
    });

    it('help 说明含当前分支与 check/test', async () => {
        const out = captureIo();
        const result = await runPortal({
            argv: ['wt', 'here-push', '--help'],
            noExit: true,
            stdout: out.stream,
            stderr: nullIo(),
        });
        expect(result.ok).toBe(true);
        expect(out.text()).toContain('git push -u origin HEAD');
        expect(out.text()).toContain('--no-test');
        expect(out.text()).toContain('--no-migrate');
        expect(out.text()).toContain('db:migrate:remote');
    });

    it('dry-run 自动用当前分支且不 push', async () => {
        const result = await runPortal({
            argv: ['wt', 'here-push', '--dry-run', '--json'],
            noExit: true,
            stdout: nullIo(),
            stderr: nullIo(),
        });
        expect(result.ok).toBe(true);
        const data = result.data as {
            dryRun: boolean;
            branch: string;
            runCheck: boolean;
            runTest: boolean;
            refspec: string;
        };
        expect(data.dryRun).toBe(true);
        expect(data.branch).toBe('dev_00_01_00');
        expect(data.refspec).toBe('HEAD');
        expect(data.runCheck).toBe(true);
        expect(data.runTest).toBe(true);
        expect((data as { runMigrate?: boolean }).runMigrate).toBe(false);
    });

    it('--no-test dry-run 跳过脚本', async () => {
        const result = await runPortal({
            argv: ['wt', 'here-push', '--dry-run', '--no-test', '--json'],
            noExit: true,
            stdout: nullIo(),
            stderr: nullIo(),
        });
        expect(result.ok).toBe(true);
        const data = result.data as { runCheck: boolean; runTest: boolean; skippedTests: boolean };
        expect(data.runCheck).toBe(false);
        expect(data.runTest).toBe(false);
        expect(data.skippedTests).toBe(true);
    });

    it('非 git 目录返回 USAGE', async () => {
        const empty = mkdtempSync(join(tmpdir(), 'ww-here-push-nongit-'));
        process.chdir(empty);
        try {
            const result = await runPortal({
                argv: ['wt', 'here-push', '--dry-run', '--json'],
                noExit: true,
                stdout: nullIo(),
                stderr: nullIo(),
            });
            expect(result.ok).toBe(false);
            expect(result.meta?.exit_code).toBe(EXIT.USAGE);
            expect((result.error as { code?: string })?.code).toBe('NOT_A_GIT_REPO');
        } finally {
            process.chdir(repo.root);
            rmSync(empty, { recursive: true, force: true });
        }
    });

    it('本地落后远端时先 merge 再 push', async () => {
        const extras: string[] = [];
        const originRoot = mkdtempSync(join(tmpdir(), 'ww-here-push-origin-'));
        extras.push(originRoot);
        try {
            execFileSync('git', ['init', '--bare', '-b', 'dev_00_01_00'], { cwd: originRoot });
            execFileSync('git', ['remote', 'add', 'origin', originRoot], { cwd: repo.root });
            execFileSync('git', ['push', '-u', 'origin', 'dev_00_01_00'], { cwd: repo.root });

            const peer = mkdtempSync(join(tmpdir(), 'ww-here-push-peer-'));
            extras.push(peer);
            execFileSync('git', ['clone', originRoot, peer], { cwd: tmpdir() });
            execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: peer });
            execFileSync('git', ['config', 'user.name', 'test'], { cwd: peer });
            execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: peer });
            writeFileSync(join(peer, 'remote.txt'), 'from-remote\n');
            execFileSync('git', ['add', '.'], { cwd: peer });
            execFileSync('git', ['commit', '-m', 'remote change'], { cwd: peer });
            execFileSync('git', ['push'], { cwd: peer });

            writeFileSync(join(repo.root, 'local.txt'), 'local\n');
            execFileSync('git', ['add', '.'], { cwd: repo.root });
            execFileSync('git', ['commit', '-m', 'local change'], { cwd: repo.root });

            const result = await runPortal({
                argv: ['wt', 'here-push', '--json', '--no-test'],
                noExit: true,
                stdout: nullIo(),
                stderr: nullIo(),
            });
            expect(result.ok).toBe(true);
            const data = result.data as { behind: number; merged: string | null; pushed: boolean };
            expect(data.behind).toBe(1);
            expect(data.merged).toBe('origin/dev_00_01_00');
            expect(data.pushed).toBe(true);
            expect((data as { migrate?: { skipped?: boolean } }).migrate?.skipped).toBe(true);
            // 远端 tip 同时含远端新提交与本地提交（merge 后推上去了）
            expect(
                execFileSync('git', ['show', 'origin/dev_00_01_00:remote.txt'], {
                    cwd: repo.root,
                }).toString(),
            ).toContain('from-remote');
            expect(
                execFileSync('git', ['show', 'origin/dev_00_01_00:local.txt'], {
                    cwd: repo.root,
                }).toString(),
            ).toContain('local');
        } finally {
            process.chdir(repo.root);
            for (const p of extras) {
                rmSync(p, { recursive: true, force: true });
            }
        }
    });

    it('push 成功后跑 db:migrate:remote 并展示', async () => {
        const extras: string[] = [];
        const originRoot = mkdtempSync(join(tmpdir(), 'ww-here-push-mig-origin-'));
        extras.push(originRoot);
        try {
            writeFileSync(
                join(repo.root, 'package.json'),
                JSON.stringify({
                    name: 'here-push-fixture',
                    scripts: {
                        check: 'node -e "process.exit(0)"',
                        test: 'node -e "process.exit(0)"',
                        'db:migrate:remote':
                            "node -e \"require('fs').writeFileSync('migrated.flag','ok'); console.log('applied fixture.sql')\"",
                    },
                }),
            );
            mkdirSync(join(repo.root, 'migrations'));
            writeFileSync(join(repo.root, 'migrations', '0001_init.sql'), 'select 1;\n');
            execFileSync('git', ['add', 'package.json', 'migrations'], { cwd: repo.root });
            execFileSync('git', ['commit', '-m', 'add migrate script'], { cwd: repo.root });
            execFileSync('git', ['init', '--bare', '-b', 'dev_00_01_00'], { cwd: originRoot });
            execFileSync('git', ['remote', 'add', 'origin', originRoot], { cwd: repo.root });

            const dry = await runPortal({
                argv: ['wt', 'here-push', '--dry-run', '--json', '--no-test'],
                noExit: true,
                stdout: nullIo(),
                stderr: nullIo(),
            });
            expect(dry.ok).toBe(true);
            expect((dry.data as { runMigrate?: boolean }).runMigrate).toBe(true);

            const result = await runPortal({
                argv: ['wt', 'here-push', '--json', '--no-test'],
                noExit: true,
                stdout: nullIo(),
                stderr: nullIo(),
            });
            expect(result.ok).toBe(true);
            const data = result.data as {
                pushed: boolean;
                migrate?: { applied?: boolean; skipped?: boolean; output?: string };
            };
            expect(data.pushed).toBe(true);
            expect(data.migrate?.skipped).toBe(false);
            expect(data.migrate?.applied).toBe(true);
            expect(existsSync(join(repo.root, 'migrated.flag'))).toBe(true);
            expect(data.migrate?.output ?? '').not.toContain('wrangler');
        } finally {
            process.chdir(repo.root);
            for (const p of extras) {
                rmSync(p, { recursive: true, force: true });
            }
        }
    });
});
