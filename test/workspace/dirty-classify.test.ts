import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    classifyDirtyPath,
    healUntrackedJunk,
    healWorkspaceJunk,
    inspectRepoDirty,
    isJunkPath,
    parsePorcelainLine,
    stripHealFlags,
} from '../../src/workspace/dirty-classify.js';

const dirs: string[] = [];

const GIT_FAST_ENV: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.fsmonitor',
    GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: 'core.untrackedCache',
    GIT_CONFIG_VALUE_2: 'false',
};

function tmp(): string {
    const d = mkdtempSync(join(tmpdir(), 'ww-dirty-'));
    dirs.push(d);
    return d;
}

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_FAST_ENV }).trim();
}

function initRepo(): string {
    const work = tmp();
    git(work, 'init', '-b', 'dev_00_01_00');
    git(work, 'config', 'user.email', 't@example.com');
    git(work, 'config', 'user.name', 't');
    git(work, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(work, 'README.md'), 'ok\n');
    git(work, 'add', 'README.md');
    git(work, 'commit', '-m', 'init');
    return work;
}

describe('dirty-classify', () => {
    afterEach(() => {
        for (const d of dirs.splice(0)) {
            rmSync(d, { recursive: true, force: true });
        }
    });

    it('parsePorcelainLine 处理 untracked / rename / 引号路径', () => {
        expect(parsePorcelainLine('?? templates/github/__pycache__/')).toEqual({
            status: '??',
            path: 'templates/github/__pycache__/',
            untracked: true,
        });
        expect(parsePorcelainLine('R  old.ts -> src/new.ts')?.path).toBe('src/new.ts');
        expect(parsePorcelainLine('?? "foo bar.pyc"')?.path).toBe('foo bar.pyc');
    });

    it('isJunkPath 命中缓存与 IDE，不误伤源码', () => {
        expect(isJunkPath('templates/github/__pycache__/x.pyc')).toBe(true);
        expect(isJunkPath('node_modules/.vitest-cache/foo')).toBe(true);
        expect(isJunkPath('.idea/')).toBe(true);
        expect(isJunkPath('.wrangler/state')).toBe(true);
        expect(isJunkPath('coverage/lcov.info')).toBe(true);
        expect(isJunkPath('docs/a.drawio.bkp')).toBe(true);
        expect(isJunkPath('.DS_Store')).toBe(true);
        expect(isJunkPath('src/index.ts')).toBe(false);
        expect(isJunkPath('.cursor/plans/x.plan.md')).toBe(false);
        expect(isJunkPath('package.json')).toBe(false);
    });

    it('classify 分桶 generated / localDev / realWork', () => {
        const repo = initRepo();
        writeFileSync(
            join(repo, 'package.json'),
            JSON.stringify({
                dependencies: { framework_sdk_worker: 'file:../framework_sdk_worker' },
            }),
        );
        expect(
            classifyDirtyPath(
                {
                    status: '??',
                    path: '.github/workflows/ci-transient-rematch.yml',
                    untracked: true,
                },
                repo,
            ),
        ).toBe('generated');
        expect(
            classifyDirtyPath({ status: ' M', path: 'package-lock.json', untracked: false }, repo),
        ).toBe('localDev');
        expect(
            classifyDirtyPath({ status: ' M', path: 'package.json', untracked: false }, repo),
        ).toBe('localDev');
        expect(
            classifyDirtyPath({ status: ' M', path: 'src/index.ts', untracked: false }, repo),
        ).toBe('realWork');
        expect(
            classifyDirtyPath(
                { status: '??', path: '.cursor/plans/a.plan.md', untracked: true },
                repo,
            ),
        ).toBe('realWork');
    });

    it('healUntrackedJunk 只删 untracked junk，不动 plans / src', () => {
        const repo = initRepo();
        mkdirSync(join(repo, 'templates', 'github', '__pycache__'), { recursive: true });
        writeFileSync(join(repo, 'templates', 'github', '__pycache__', 'x.pyc'), 'pyc');
        mkdirSync(join(repo, '.idea'), { recursive: true });
        writeFileSync(join(repo, '.idea', 'workspace.xml'), '<x/>');
        mkdirSync(join(repo, '.cursor', 'plans'), { recursive: true });
        writeFileSync(join(repo, '.cursor', 'plans', 'keep.plan.md'), 'plan\n');
        mkdirSync(join(repo, 'src'), { recursive: true });
        writeFileSync(join(repo, 'src', 'index.ts'), 'export {}\n');

        const dry = healUntrackedJunk(repo, { dryRun: true });
        expect(dry.removed.some((p) => p.includes('__pycache__') || p.includes('.idea'))).toBe(
            true,
        );
        expect(existsSync(join(repo, 'templates', 'github', '__pycache__', 'x.pyc'))).toBe(true);

        const healed = healUntrackedJunk(repo);
        expect(healed.removed.length).toBeGreaterThan(0);
        expect(existsSync(join(repo, 'templates', 'github', '__pycache__'))).toBe(false);
        expect(existsSync(join(repo, '.idea'))).toBe(false);
        expect(existsSync(join(repo, '.cursor', 'plans', 'keep.plan.md'))).toBe(true);
        expect(existsSync(join(repo, 'src', 'index.ts'))).toBe(true);

        const inspect = inspectRepoDirty(repo);
        expect(inspect.dirty).toBe(true);
        expect(inspect.detail).toMatch(/realWork=/);
        expect(inspect.entries.some((e) => e.path.includes('keep.plan.md'))).toBe(true);
    });

    it('仅 junk 时 inspect 视为干净', () => {
        const repo = initRepo();
        mkdirSync(join(repo, '__pycache__'), { recursive: true });
        writeFileSync(join(repo, '__pycache__', 'a.pyc'), 'x');
        healUntrackedJunk(repo);
        const inspect = inspectRepoDirty(repo);
        expect(inspect.dirty).toBe(false);
        expect(inspect.entries).toEqual([]);
    });

    it('healWorkspaceJunk 扫工作区并按 dry-run 只报告', () => {
        const root = tmp();
        const repo = join(root, 'svc');
        mkdirSync(repo, { recursive: true });
        git(repo, 'init', '-b', 'dev_00_01_00');
        git(repo, 'config', 'user.email', 't@example.com');
        git(repo, 'config', 'user.name', 't');
        writeFileSync(join(repo, 'README.md'), 'ok\n');
        git(repo, 'add', 'README.md');
        git(repo, 'commit', '-m', 'init');
        mkdirSync(join(repo, '__pycache__'), { recursive: true });
        writeFileSync(join(repo, '__pycache__', 'a.pyc'), 'x');

        const lines: string[] = [];
        const dry = healWorkspaceJunk(root, { dryRun: true, write: (l) => lines.push(l) });
        expect(dry).toHaveLength(1);
        expect(lines[0]).toMatch(/^WOULD_HEAL: svc /);
        expect(existsSync(join(repo, '__pycache__'))).toBe(true);

        const live: string[] = [];
        healWorkspaceJunk(root, { write: (l) => live.push(l) });
        expect(live[0]).toMatch(/^heal junk: svc /);
        expect(existsSync(join(repo, '__pycache__'))).toBe(false);
    });

    it('stripHealFlags 吃掉 --no-heal', () => {
        expect(stripHealFlags(['--jobs', '4', '--no-heal', '--dry-run'])).toEqual({
            rest: ['--jobs', '4', '--dry-run'],
            noHeal: true,
        });
    });
});
