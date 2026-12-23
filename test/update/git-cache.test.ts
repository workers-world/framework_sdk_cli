import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readGitHead } from '../../src/update/git-cache.js';

const tmps: string[] = [];

function tmp(): string {
    const d = mkdtempSync(join(tmpdir(), 'sdk-git-head-'));
    tmps.push(d);
    return d;
}

afterEach(() => {
    for (const d of tmps.splice(0)) {
        rmSync(d, { recursive: true, force: true });
    }
});

function sh(cwd: string, ...args: string[]): string {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) {
        throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    }
    return r.stdout.trim();
}

function initRepo(dir: string, extraInit: string[] = []): void {
    mkdirSync(dir, { recursive: true });
    sh(dir, 'init', '-q', '-b', 'dev_00_01_00', ...extraInit);
    sh(dir, 'config', 'user.email', 't@example.com');
    sh(dir, 'config', 'user.name', 't');
    sh(dir, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'a.txt'), '1\n');
    sh(dir, 'add', '.');
    sh(dir, 'commit', '-q', '-m', 'init');
}

function canInit(flag: string): boolean {
    const d = mkdtempSync(join(tmpdir(), 'sdk-git-probe-'));
    const r = spawnSync('git', ['init', '-q', flag, d], { encoding: 'utf8' });
    rmSync(d, { recursive: true, force: true });
    return r.status === 0;
}

describe('readGitHead', () => {
    it('matches git rev-parse (loose + packed refs)', () => {
        const repo = join(tmp(), 'r');
        initRepo(repo);
        const sha = sh(repo, 'rev-parse', 'HEAD');
        expect(readGitHead(repo)).toEqual({ sha, branch: 'dev_00_01_00' });
        sh(repo, 'pack-refs', '--all');
        expect(readGitHead(repo)).toEqual({ sha, branch: 'dev_00_01_00' });
        expect(readGitHead(join(repo, 'nope'))).toBeNull();
    });

    it.skipIf(!canInit('--ref-format=reftable'))(
        'matches git rev-parse on reftable (HEAD stub refs/heads/.invalid)',
        () => {
            const repo = join(tmp(), 'rt');
            initRepo(repo, ['--ref-format=reftable']);
            const sha = sh(repo, 'rev-parse', 'HEAD');
            expect(readGitHead(repo)).toEqual({ sha, branch: 'dev_00_01_00' });
            sh(repo, 'checkout', '-q', '--detach', 'HEAD');
            expect(readGitHead(repo)).toEqual({ sha, branch: null });
        },
    );

    it.skipIf(!canInit('--object-format=sha256'))(
        'matches git rev-parse on sha256 object format',
        () => {
            const repo = join(tmp(), 's256');
            initRepo(repo, ['--object-format=sha256']);
            const sha = sh(repo, 'rev-parse', 'HEAD');
            expect(sha).toHaveLength(64);
            expect(readGitHead(repo)).toEqual({ sha, branch: 'dev_00_01_00' });
        },
    );
});
