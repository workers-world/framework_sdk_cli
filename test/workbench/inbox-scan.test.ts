import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    itemId,
    listQueued,
    loadReviewInbox,
    markApproved,
    saveReviewInbox,
} from '../../src/workbench/inbox.js';
import { buildReviewPacket } from '../../src/workbench/review-packet.js';
import { pruneSyncedQueued, runReviewScan } from '../../src/workbench/scan.js';
import type { ReviewInboxItem } from '../../src/workbench/types.js';

const homes: string[] = [];

function tempHome(): string {
    const h = mkdtempSync(join(tmpdir(), 'ww-wb-home-'));
    homes.push(h);
    return h;
}

function git(dir: string, args: string[]): string {
    return execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
}

function gitInitWithCommit(dir: string, message: string, files: Record<string, string>): string {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'config', 'user.email', 't@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    for (const [rel, body] of Object.entries(files)) {
        const p = join(dir, rel);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, body);
    }
    execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', message], { stdio: 'ignore' });
    return git(dir, ['rev-parse', 'HEAD']);
}

/** Local repo with bare origin + upstream; returns dirs after initial push. */
function gitRepoWithUpstream(
    root: string,
    name: string,
    message: string,
    files: Record<string, string>,
): { dir: string; bare: string; pushedSha: string } {
    const dir = join(root, name);
    const bare = join(root, `${name}.git`);
    const pushedSha = gitInitWithCommit(dir, message, files);
    execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
    git(dir, ['remote', 'add', 'origin', bare]);
    git(dir, ['push', '-u', 'origin', 'main']);
    return { dir, bare, pushedSha };
}

function commitMore(dir: string, message: string, files: Record<string, string>): string {
    for (const [rel, body] of Object.entries(files)) {
        const p = join(dir, rel);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, body);
    }
    execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'commit', '-m', message], { stdio: 'ignore' });
    return git(dir, ['rev-parse', 'HEAD']);
}

afterEach(() => {
    // leave tmp dirs; OS cleans
});

describe('workbench inbox', () => {
    it('persists and lists queued', () => {
        const home = tempHome();
        const store = loadReviewInbox(home);
        const item: ReviewInboxItem = {
            id: 'demo:abc',
            repoLabel: 'demo',
            repoDir: '/tmp/demo',
            sha: 'abc',
            shortSha: 'abc',
            subject: 'feat: x',
            author: 'a',
            committedAt: new Date().toISOString(),
            status: 'queued',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        store.items.push(item);
        saveReviewInbox(store, home);
        const again = loadReviewInbox(home);
        expect(listQueued(again)).toHaveLength(1);
        markApproved(again, ['demo:abc']);
        expect(again.items[0]?.status).toBe('approved');
    });

    it('buildReviewPacket groups by repo', () => {
        const packet = buildReviewPacket(
            [
                {
                    id: 'a:1',
                    repoLabel: 'a',
                    repoDir: '/repos/a',
                    sha: '1111111',
                    shortSha: '1111111',
                    subject: 'feat: one',
                    author: 'u',
                    committedAt: '',
                    status: 'queued',
                    createdAt: '',
                    updatedAt: '',
                    additions: 1,
                    deletions: 0,
                    filesChanged: 1,
                },
            ],
            '/ws',
        );
        expect(packet).toContain('/review');
        expect(packet).toContain('1111111');
        expect(packet).toContain('/repos/a');
    });
});

describe('workbench scan', () => {
    it('ignores repos with no upstream (fully local / no remote tracking)', () => {
        const home = tempHome();
        const root = mkdtempSync(join(tmpdir(), 'ww-wb-ws-'));
        gitInitWithCommit(join(root, 'app'), 'feat: local only', {
            'src/index.ts': 'console.log(1)\n',
        });
        const result = runReviewScan({
            workspaceRoot: root,
            home,
            applySkipFile: false,
            capPerRepo: 5,
        });
        expect(result.considered).toBe(0);
        expect(result.queued).toBe(0);
        expect(listQueued(loadReviewInbox(home))).toHaveLength(0);
    });

    it('queues only unpushed commits; skips lock-only; prunes after push', () => {
        const home = tempHome();
        const root = mkdtempSync(join(tmpdir(), 'ww-wb-ws-'));
        const src = gitRepoWithUpstream(root, 'app', 'feat: baseline', {
            'src/index.ts': 'console.log(0)\n',
        });
        const lock = gitRepoWithUpstream(root, 'locky', 'chore: baseline lock', {
            'package.json': '{"name":"locky","version":"1.0.0"}\n',
            'package-lock.json': '{"lockfileVersion":2}\n',
        });

        // fully synced → nothing to queue
        const synced = runReviewScan({
            workspaceRoot: root,
            home,
            applySkipFile: false,
            capPerRepo: 5,
        });
        expect(synced.queued).toBe(0);
        expect(synced.considered).toBe(0);

        const unpushedSha = commitMore(src.dir, 'feat: add code', {
            'src/index.ts': 'console.log(1)\n',
        });
        commitMore(lock.dir, 'chore(deps): bump x', {
            'package.json': '{"name":"locky","version":"1.0.1"}\n',
            'package-lock.json': '{"lockfileVersion":2,"x":1}\n',
        });

        const result = runReviewScan({
            workspaceRoot: root,
            home,
            applySkipFile: false,
            capPerRepo: 5,
        });
        expect(result.scannedRepos).toBeGreaterThanOrEqual(2);
        const store = loadReviewInbox(home);
        const srcItem = store.items.find((i) => i.repoLabel === 'app' && i.sha === unpushedSha);
        const lockItem = store.items.find((i) => i.repoLabel === 'locky' && i.status !== 'done');
        expect(srcItem?.status).toBe('queued');
        expect(lockItem?.status).toBe('skipped');
        expect(lockItem?.skipReason?.startsWith('admission_rule:')).toBe(true);
        expect(itemId('app', srcItem?.sha ?? '')).toBe(srcItem?.id);

        // idempotent second scan
        const again = runReviewScan({
            workspaceRoot: root,
            home,
            applySkipFile: false,
            capPerRepo: 5,
        });
        expect(again.alreadyKnown).toBeGreaterThan(0);
        expect(again.queued).toBe(0);

        // push → prune synced queued
        git(src.dir, ['push', 'origin', 'main']);
        const afterPush = loadReviewInbox(home);
        expect(listQueued(afterPush).some((i) => i.sha === unpushedSha)).toBe(true);
        const pruned = pruneSyncedQueued(afterPush);
        expect(pruned).toBeGreaterThanOrEqual(1);
        expect(listQueued(afterPush).some((i) => i.sha === unpushedSha)).toBe(false);
        saveReviewInbox(afterPush, home);

        const scanAfterPush = runReviewScan({
            workspaceRoot: root,
            home,
            applySkipFile: false,
            capPerRepo: 5,
        });
        expect(scanAfterPush.queued).toBe(0);
        expect(listQueued(loadReviewInbox(home)).every((i) => i.sha !== unpushedSha)).toBe(true);
    });
});
