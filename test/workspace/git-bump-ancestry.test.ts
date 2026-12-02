import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    collectUnpushedBumpChainFromHead,
    gitCommitIsOnUpstream,
    planSquashForRepo,
} from '../../src/workspace/git-bump.js';

const dirs: string[] = [];

/**
 * 关闭全局 commit.gpgsign / fsmonitor / untrackedCache，避免 CI 或开发机拖慢甚至卡住 git 子进程。
 *
 * 为何同时保留 GIT_FAST_ENV 与 configureFastTestGit（勿「去重」删其一）：
 * - GIT_FAST_ENV 只作用于本文件测试 helper 的 execFileSync（git() / commitFile / init / clone）。
 * - 被测生产代码 src/workspace/git-bump.ts 的 git 子进程不传 env 覆盖，继承 ambient env，
 *   因此吃不到 GIT_FAST_ENV；必须靠 configureFastTestGit 写入的仓内 local config。
 * 两层写入同一组三个 key 是有意的分层，不是重复配置。
 */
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
    const d = mkdtempSync(join(tmpdir(), 'ww-git-bump-'));
    dirs.push(d);
    return d;
}

/** 仓内 local config：覆盖 git-bump.ts 等未使用 GIT_FAST_ENV 的生产 git 子进程（见上方 GIT_FAST_ENV 注释）。 */
function configureFastTestGit(cwd: string): void {
    git(cwd, 'config', 'commit.gpgsign', 'false');
    git(cwd, 'config', 'core.fsmonitor', 'false');
    git(cwd, 'config', 'core.untrackedCache', 'false');
}

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_FAST_ENV }).trim();
}

function commitFile(cwd: string, subject: string): string {
    writeFileSync(join(cwd, `f-${Math.random().toString(36).slice(2)}.txt`), subject);
    execFileSync('git', ['add', '.'], { cwd, env: GIT_FAST_ENV });
    git(cwd, 'commit', '-m', subject);
    return git(cwd, 'rev-parse', 'HEAD');
}

function initRepoWithUpstream(): { work: string; origin: string } {
    const origin = tmp();
    execFileSync('git', ['init', '--bare', '-b', 'dev_00_01_00'], {
        cwd: origin,
        env: GIT_FAST_ENV,
    });
    const work = tmp();
    git(work, 'init', '-b', 'dev_00_01_00');
    git(work, 'config', 'user.email', 't@example.com');
    git(work, 'config', 'user.name', 't');
    configureFastTestGit(work);
    git(work, 'remote', 'add', 'origin', origin);
    commitFile(work, 'init');
    git(work, 'push', '-u', 'origin', 'dev_00_01_00');
    return { work, origin };
}

/** git-bump 三态：merge-base 失败（shallow / 对象缺失等）不得误判「未 push」导致 rewrite 已 push commit */
describe('gitCommitIsOnUpstream 三态', { timeout: 15_000 }, () => {
    afterEach(() => {
        for (const d of dirs.splice(0)) {
            rmSync(d, { recursive: true, force: true });
        }
    });

    it('已 push → on-upstream；未 push → not-on-upstream', () => {
        const { work } = initRepoWithUpstream();
        const pushed = git(work, 'rev-parse', 'HEAD');
        expect(gitCommitIsOnUpstream(work, pushed)).toBe('on-upstream');

        const local = commitFile(work, 'chore(deps): bump framework_sdk_worker to 0.1.0');
        expect(gitCommitIsOnUpstream(work, local)).toBe('not-on-upstream');
    });

    it('shallow clone 中边界外 commit → unverifiable（不误判为未 push）', () => {
        const { work, origin } = initRepoWithUpstream();
        const old = commitFile(work, 'old commit');
        const tip = commitFile(work, 'tip commit');
        git(work, 'push', 'origin', 'dev_00_01_00');

        // depth 1 的 shallow clone 只看得见 tip；old 超出 shallow 边界（对象缺失）。
        // 本地路径 clone 默认走 local transport（--depth 被忽略），须用 file:// 才真正 shallow。
        const shallow = tmp();
        execFileSync(
            'git',
            ['clone', '-q', '--depth', '1', '--branch', 'dev_00_01_00', `file://${origin}`, '.'],
            {
                cwd: shallow,
                env: GIT_FAST_ENV,
            },
        );
        git(shallow, 'config', 'user.email', 't@example.com');
        git(shallow, 'config', 'user.name', 't');
        configureFastTestGit(shallow);
        expect(gitCommitIsOnUpstream(shallow, tip)).toBe('on-upstream');
        // old 对象不存在 → merge-base 命令失败（非 exit 1）→ 保守 unverifiable
        expect(gitCommitIsOnUpstream(shallow, old)).toBe('unverifiable');
    });

    it('无法判定时 collect 停链、planSquashForRepo 保守跳过（不 rewrite）', () => {
        // 构造 merge-base 必然失败的仓：upstream ref 指向不存在的对象（模拟 shallow/同步失败）
        const work = tmp();
        git(work, 'init', '-b', 'dev_00_01_00');
        git(work, 'config', 'user.email', 't@example.com');
        git(work, 'config', 'user.name', 't');
        configureFastTestGit(work);
        commitFile(work, 'init');
        commitFile(work, 'chore(deps): bump framework_sdk_worker to 0.1.0');
        commitFile(work, 'chore(deps): bump framework_sdk_worker to 0.2.0');
        mkdirSync(join(work, '.git', 'refs', 'remotes', 'origin'), { recursive: true });
        writeFileSync(
            join(work, '.git', 'refs', 'remotes', 'origin', 'dev_00_01_00'),
            '1111111111111111111111111111111111111111',
        );
        git(work, 'config', 'remote.origin.url', '/tmp/dummy');
        git(work, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
        git(work, 'config', 'branch.dev_00_01_00.remote', 'origin');
        git(work, 'config', 'branch.dev_00_01_00.merge', 'refs/heads/dev_00_01_00');

        expect(gitCommitIsOnUpstream(work, 'HEAD')).toBe('unverifiable');

        const chain = collectUnpushedBumpChainFromHead(work);
        expect(chain.commits).toHaveLength(0);
        expect(chain.stopReason).toContain('unverifiable');

        const { plan, skipReason } = planSquashForRepo(work, 'broken-upstream');
        expect(plan).toBeNull();
        expect(skipReason).toContain('unverifiable');
    });

    it('正常双 bump 链仍可压（未破坏常规路径）', () => {
        const { work } = initRepoWithUpstream();
        commitFile(work, 'chore(deps): bump framework_sdk_worker to 0.1.0');
        commitFile(work, 'chore(deps): bump framework_sdk_worker to 0.2.0');

        const { plan, skipReason } = planSquashForRepo(work, 'normal');
        expect(skipReason).toBeUndefined();
        expect(plan?.commits).toHaveLength(2);
        expect(plan?.message).toContain('framework_sdk_worker');
    });
});
