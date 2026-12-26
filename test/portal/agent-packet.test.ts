import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT, errorEnvelope, okEnvelope } from '../../src/envelope/index.js';
import {
    AGENT_CONFIG_FILENAME,
    buildCursorDeeplink,
    buildOpenCodeDeeplink,
    buildRerunCommand,
    detectAgentOptions,
    handoffPacket,
    isAgentHandoffDisabled,
    isReadableAlive,
    parseBulkImpactFromTails,
    promptAndHandoff,
    readAgentCmd,
    readAgentConfig,
    renderAgentPacket,
    resolveAskInput,
    resolveDefaultAgentIndex,
    shouldPromptAgent,
    writePacketFile,
} from '../../src/portal/agent-packet.js';

const temps: string[] = [];
afterEach(() => {
    while (temps.length > 0) {
        const d = temps.pop();
        if (d && existsSync(d)) {
            rmSync(d, { recursive: true, force: true });
        }
    }
});

function tmpRoot() {
    const d = mkdtempSync(join(tmpdir(), 'ww-agent-packet-'));
    temps.push(d);
    return d;
}

describe('agent-packet', () => {
    it('shouldPromptAgent: 非零退码或有 warnings 才提示；成功且无警告跳过', () => {
        const ok = okEnvelope('ww wt bump-sdk', { done: true });
        expect(shouldPromptAgent(ok)).toBe(false);

        const failed = errorEnvelope('ww wt bump-sdk', EXIT.UNKNOWN, {
            code: 'SCRIPT_FAILED',
            message: 'exit 1',
        });
        expect(shouldPromptAgent(failed)).toBe(true);

        const warned = okEnvelope('ww wt deps', {});
        warned.warnings = ['有一个坑'];
        expect(shouldPromptAgent(warned)).toBe(true);
    });

    it('writePacketFile: 唯一命名（时间戳+命令 slug+序号）保留历史；旧包按保留策略清理', () => {
        const root = tmpRoot();
        const p1 = writePacketFile(root, 'PACKET-ONE', 'ww wt pull');
        const p2 = writePacketFile(root, 'PACKET-TWO', 'ww wt pull');
        expect(p1).not.toBe(p2);
        expect(p1).toContain('.ww-agent-packets/');
        expect(p1).toMatch(/-wt-pull\.md$/);
        expect(p2).toMatch(/-(\d+-)?wt-pull\.md$/);
        expect(readFileSync(p1, 'utf8')).toBe('PACKET-ONE');
        expect(readFileSync(p2, 'utf8')).toBe('PACKET-TWO');

        // 超过 200 个 → 最旧的被清理（保留策略）
        for (let i = 0; i < 210; i++) {
            writeFileSync(
                join(root, '.ww-agent-packets', `ww-old-${String(i).padStart(4, '0')}.md`),
                'old',
            );
        }
        writePacketFile(root, 'PACKET-NEW', 'ww wt deps');
        const dir = join(root, '.ww-agent-packets');
        const left = readdirSync(dir).filter((f) => f.endsWith('.md'));
        expect(left.length).toBeLessThanOrEqual(200);
        expect(
            left.some(
                (f) =>
                    f.includes('PACKET-NEW') || readFileSync(join(dir, f), 'utf8') === 'PACKET-NEW',
            ),
        ).toBe(true);
    }, 15_000);

    it('renderAgentPacket: 含命令/可复制重跑/退码/错误/warnings/data/工作区/约束行；无 secret', () => {
        const failed = errorEnvelope('ww wt bump-sdk', EXIT.UNKNOWN, {
            code: 'SCRIPT_FAILED',
            message: 'exit 1',
        });
        failed.data = {
            argv: ['framework_sdk_worker'],
            skipped: [{ name: 'cod1', reason: 'dirty worktree' }],
        };
        const packet = renderAgentPacket(failed, '/workspace/root');
        expect(packet).toContain('ww wt bump-sdk');
        expect(packet).toContain('可复制重跑: `ww wt bump-sdk framework_sdk_worker`');
        expect(packet).toContain('exit_code: 1');
        expect(packet).toContain('SCRIPT_FAILED');
        expect(packet).toContain('dirty worktree');
        expect(packet).toContain('/workspace/root');
        expect(packet).toContain('不要 push');
        expect(packet).toContain('修复后执行：`ww wt bump-sdk framework_sdk_worker`');
        expect(packet).toContain('ww-wt-reference.md');
        expect(packet).not.toContain('"outputTail"');
    });

    it('renderAgentPacket: 超长 data 截断到包上限内', () => {
        const failed = errorEnvelope('ww wt bump-sdk', EXIT.UNKNOWN, {
            code: 'SCRIPT_FAILED',
            message: 'boom',
        });
        failed.data = { blob: 'x'.repeat(64 * 1024) };
        const packet = renderAgentPacket(failed, null);
        expect(Buffer.byteLength(packet)).toBeLessThanOrEqual(24 * 1024 + 1024);
        expect(packet).toContain('截断');
    });

    it('renderAgentPacket: 耗时异常节含 duration/budget/命令族；无 secret', () => {
        const slow = okEnvelope('ww wt pull', {
            id: 'pull',
            argv: ['--keep-remote'],
            skip: ['mok1'],
        });
        slow.warnings = [
            'SLOW_COMMAND: 耗时 130.0s 超过预算 120.0s（handler 129.0s / prerun 1.0s）',
        ];
        slow.meta.duration_ms = 130_000;
        slow.meta.slow_warn_ms = 120_000;
        slow.meta.prerun_ms = 1_000;
        slow.meta.handler_ms = 129_000;
        slow.meta.traceparent = '00-abc-def-01';
        const packet = renderAgentPacket(slow, '/workspace/root');
        expect(packet).toContain('### 耗时异常');
        expect(packet).toContain('duration_ms: 130000');
        expect(packet).toContain('budget_ms: 120000');
        expect(packet).toContain('命令族: wt-script');
        expect(packet).toContain('traceparent: 00-abc-def-01');
        expect(packet).toContain('wt.id: pull');
        expect(packet).toContain('把该命令压回预算内');
        expect(packet).not.toContain('NODE_AUTH_TOKEN');
        expect(packet).not.toContain('Bearer');
    });

    it('readAgentCmd / readAgentConfig: 未配置 → null；可读 agent_cmd 与 default_agent', () => {
        const root = tmpRoot();
        expect(readAgentCmd(root)).toBeNull();
        expect(readAgentConfig(root)).toEqual({ agent_cmd: null, default_agent: null });
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({
                agent_cmd: "opencode run '{prompt}'",
                default_agent: 'cursor',
            }),
        );
        expect(readAgentCmd(root)).toBe("opencode run '{prompt}'");
        expect(readAgentConfig(root)).toEqual({
            agent_cmd: "opencode run '{prompt}'",
            default_agent: 'cursor',
        });
        writeFileSync(join(root, AGENT_CONFIG_FILENAME), '{oops');
        expect(readAgentCmd(root)).toBeNull();
        expect(readAgentConfig(root)).toEqual({ agent_cmd: null, default_agent: null });
    });

    it('parseBulkImpactFromTails + renderAgentPacket: 结构化受影响/勿动，折叠重复 tail', () => {
        const outputTail = [
            'SKIP dirty: meta-root (2 path(s))',
            'SKIP dirty: dld2 (2 path(s))',
            'summary: OK 2 | SKIP 56 | FAIL 2',
            '  skip  meta-root: dirty (2 path(s))',
            '  skip  dld2: dirty (2 path(s))',
            'FAIL list:',
            '  audit-log-worker: dev_00_06_00: merge_conflict origin/dev_00_06_00 (CONFLICT (content): Merge conflict in package.json)',
            '  browser_run: dev_00_17_00: merge_conflict origin/dev_00_17_00 (CONFLICT (content): Merge conflict in package.json)',
            '',
        ].join('\n');
        const errorTail = [
            'FAIL: audit-log-worker (dev_00_06_00): merge conflict with origin/dev_00_06_00 — 请手工解决',
            'FAIL: browser_run (dev_00_17_00): merge conflict with origin/dev_00_17_00 — 请手工解决',
            '',
        ].join('\n');

        const impact = parseBulkImpactFromTails(outputTail, errorTail);
        expect(impact.fails).toHaveLength(2);
        expect(impact.fails.map((f) => f.repo)).toEqual(['audit-log-worker', 'browser_run']);
        expect(impact.fails.every((f) => f.kind === 'merge_conflict')).toBe(true);
        expect(impact.fails[0]?.detail).toBe('package.json');
        expect(impact.dirtySkips.map((d) => d.repo).sort()).toEqual(['dld2', 'meta-root']);

        const failed = errorEnvelope('ww wt pull', EXIT.UNKNOWN, {
            code: 'SCRIPT_FAILED',
            message: 'exit 1',
        });
        failed.data = {
            id: 'pull',
            exitCode: 1,
            argv: ['--exclude', 'agent-release-kit'],
            skip: ['agent-release-kit'],
            outputTail,
            errorTail,
        };
        const packet = renderAgentPacket(failed, '/workspace/root');
        expect(packet).toContain('可复制重跑: `ww wt pull --exclude agent-release-kit`');
        expect(packet).toContain('### 受影响（须处理，2）');
        expect(packet).toContain('- audit-log-worker: merge_conflict package.json');
        expect(packet).toContain('- browser_run: merge_conflict package.json');
        expect(packet).toContain('### 勿动（本包范围外，dirty skip 2）');
        expect(packet).toContain('- meta-root: dirty');
        expect(packet).toContain('merge_conflict: bulk-pull 已 `merge --abort`');
        expect(packet).toContain('dirty: dirty skip：junk 已由 ww 处理');
        expect(packet).toContain('完整脚本日志已折叠');
        // 不再整段复述 FAIL / 不再把 outputTail 塞进 JSON
        expect(packet).not.toContain('命令输出 stdout（尾部）');
        expect(packet).not.toContain('"outputTail"');
        expect(packet).toContain('"skip"');
        expect(packet).toContain('修复后执行：`ww wt pull --exclude agent-release-kit`');
    });

    it('parseBulkImpactFromTails: 新 dirty 分桶 skip 行', () => {
        const outputTail = [
            'SKIP dirty: meta-root dirty (realWork=2 generated=1) docs/state-machine-audit.md, .cursor/plans/a.plan.md',
            'summary: OK 64 (pulled 25, synced 39) | SKIP 1 | FAIL 0',
            '  skip  meta-root: dirty (realWork=2 generated=1) docs/state-machine-audit.md, .cursor/plans/a.plan.md',
            '',
        ].join('\n');
        const impact = parseBulkImpactFromTails(outputTail, '');
        expect(impact.dirtySkips).toHaveLength(1);
        expect(impact.dirtySkips[0]?.repo).toBe('meta-root');
        expect(impact.dirtySkips[0]?.buckets).toBe('realWork=2 generated=1');

        const failed = errorEnvelope('ww wt pull', EXIT.UNKNOWN, {
            code: 'SCRIPT_FAILED',
            message: 'exit 1',
        });
        failed.data = { id: 'pull', exitCode: 1, outputTail };
        const packet = renderAgentPacket(failed, '/workspace/root');
        expect(packet).toContain('- meta-root: dirty (realWork=2 generated=1)');
        expect(packet).toContain('junk 已由 ww 处理');
    });

    it('buildRerunCommand: 无 argv 时仅命令；含空格参数时加引号', () => {
        expect(buildRerunCommand('ww wt pull', null)).toBe('ww wt pull');
        expect(buildRerunCommand('ww wt pull', { argv: ['--exclude', 'agent-release-kit'] })).toBe(
            'ww wt pull --exclude agent-release-kit',
        );
        expect(buildRerunCommand('ww wt run', { argv: ['push', 'a b'] })).toBe(
            "ww wt run push 'a b'",
        );
    });

    it('renderAgentPacket: 泛化错误时带上 steps / details 详细报错', () => {
        const failed = errorEnvelope('ww update', EXIT.UNKNOWN, {
            code: 'UPDATE_FAILED',
            message: 'update exited with errors',
        });
        failed.data = {
            steps: [
                { level: 'OK', message: 'node ok' },
                {
                    level: 'FAIL',
                    message:
                        'FAIL: R2 网络错误（fetch failed | EBADF connect EBADF 104.21.22.114:443）',
                },
            ],
        };
        const packet = renderAgentPacket(failed, '/workspace/root');
        expect(packet).toContain('### 详细报错');
        expect(packet).toContain('R2 网络错误');
        expect(packet).toContain('EBADF');
        expect(packet).toContain('- 错误: FAIL: R2 网络错误');
        expect(packet).not.toContain('FAIL: FAIL:');
        expect(packet).not.toContain('- 错误: update exited with errors');
    });

    it('renderAgentPacket: 无法解析受影响时回退贴 stdout 尾部', () => {
        const failed = errorEnvelope('ww wt pull', EXIT.UNKNOWN, {
            code: 'SCRIPT_FAILED',
            message: 'exit 1',
        });
        failed.data = {
            id: 'pull',
            exitCode: 1,
            argv: [],
            skip: [],
            outputTail: 'something opaque went wrong without FAIL list\n',
        };
        const packet = renderAgentPacket(failed, null);
        expect(packet).toContain('### 命令输出 stdout（尾部）');
        expect(packet).toContain('something opaque went wrong');
        expect(packet).not.toContain('### 受影响');
    });

    it('detectAgentOptions: 显式配置置顶 + 全部命中的已知 agent（保持表序，不自动取首个）', () => {
        const opts = detectAgentOptions(
            "my-agent '{prompt}'",
            (c) => c !== 'opencode' && c !== 'opencode-desktop',
        );
        expect(opts).toEqual([
            {
                id: 'agent_cmd',
                name: 'agent_cmd',
                template: "my-agent '{prompt}'",
                via: 'config',
            },
            {
                id: 'cursor-agent',
                name: 'cursor-agent（终端）',
                template: "cursor-agent -p '{prompt}'",
                via: 'detected',
            },
            {
                id: 'cursor',
                name: 'cursor（客户端，确认后发送）',
                template: "open '{cursor_deeplink}'",
                via: 'detected',
            },
            { id: 'claude', name: 'claude', template: "claude -p '{prompt}'", via: 'detected' },
        ]);
        expect(detectAgentOptions(null, () => true).map((o) => o.name)).toEqual([
            'opencode（终端）',
            'opencode（客户端，确认后发送）',
            'cursor-agent（终端）',
            'cursor（客户端，确认后发送）',
            'claude',
        ]);
        expect(detectAgentOptions(null, () => false)).toEqual([]);
        const oc = detectAgentOptions(null, () => true).find((o) => o.id === 'opencode');
        expect(oc?.template).toContain('--log-level error');
        expect(oc?.template).toContain('{short_prompt}');
        expect(oc?.template).not.toContain('{prompt}');
    });

    it('resolveDefaultAgentIndex: 按 id / 展示名子串匹配；未命中回退 0', () => {
        const opts = detectAgentOptions(null, () => true);
        expect(resolveDefaultAgentIndex(opts, 'cursor')).toBe(3);
        expect(resolveDefaultAgentIndex(opts, 'cursor-agent')).toBe(2);
        expect(resolveDefaultAgentIndex(opts, 'opencode-desktop')).toBe(1);
        expect(resolveDefaultAgentIndex(opts, '客户端')).toBe(1); // 先命中 opencode 客户端
        expect(resolveDefaultAgentIndex(opts, 'claude')).toBe(4);
        expect(resolveDefaultAgentIndex(opts, null)).toBe(0);
        expect(resolveDefaultAgentIndex(opts, 'no-such-agent')).toBe(0);
        const withCmd = detectAgentOptions("x '{prompt}'", () => true);
        expect(resolveDefaultAgentIndex(withCmd, 'agent_cmd')).toBe(0);
        expect(resolveDefaultAgentIndex(withCmd, 'cursor')).toBe(4);
    });

    it('buildCursorDeeplink: 短提示词直编（无截断逻辑——长度问题由落盘文件解决）', () => {
        const short = buildCursorDeeplink(
            '请处理 ww 反馈包：/tmp/.ww-agent-packets/ww-20261202-120000-wt-pull.md',
        );
        expect(short).toContain('cursor://anysphere.cursor-deeplink/prompt?text=');
        expect(decodeURIComponent(short.replace(/.*\?text=/, ''))).toContain('.ww-agent-packets');
        expect(short.length).toBeLessThan(500);
    });

    it('buildOpenCodeDeeplink: directory + 短 prompt，不带整包正文', () => {
        const dl = buildOpenCodeDeeplink(
            '请处理 ww 反馈包：/tmp/.ww-agent-packets/ww-20261202-120000-wt-pull.md',
            '/Users/me/ws',
        );
        expect(dl.startsWith('opencode://new-session?')).toBe(true);
        const q = new URL(dl).searchParams;
        expect(q.get('directory')).toBe('/Users/me/ws');
        expect(q.get('prompt')).toContain('.ww-agent-packets');
        expect(q.get('prompt')).not.toContain('PACKET');
    });

    it('handoffPacket: agent_cmd 模板替换（{prompt} / {prompt_file} / {short_prompt} / deeplink）', () => {
        const root = tmpRoot();
        const cmd = `cat '{prompt_file}' > ${join(root, 'got.txt')} && echo '{prompt}' >> ${join(root, 'got.txt')}`;
        mkdirSync(join(root, '.ww-agent-packets'), { recursive: true });
        const packetPath = join(root, '.ww-agent-packets', 'ww-20261202-120000-wt-pull.md');
        writeFileSync(packetPath, 'PACKET-123\n- exit_code: 1\n');
        const r = handoffPacket('PACKET-123', cmd, {
            stdout: { write: () => true },
            packetPath,
            workspaceRoot: root,
        });
        expect(r).toEqual({ channel: 'agent' });
        const got = readFileSync(join(root, 'got.txt'), 'utf8');
        // {prompt} 已替换为完整包（出现两次：prompt_file 一次 + 模板 {prompt} 一次）
        expect(got.match(/PACKET-123/g)?.length).toBeGreaterThanOrEqual(2);

        // {cursor_deeplink}：短提示词（贴包文件路径），不含完整包正文
        const r2 = handoffPacket(
            'PACKET-123',
            `echo '{cursor_deeplink}' > ${join(root, 'dl.txt')}`,
            {
                stdout: { write: () => true },
                packetPath,
                workspaceRoot: root,
            },
        );
        expect(r2).toEqual({ channel: 'agent' });
        const dl = readFileSync(join(root, 'dl.txt'), 'utf8');
        expect(dl).toContain('cursor://anysphere.cursor-deeplink/prompt?text=');
        expect(decodeURIComponent(dl.replace(/.*\?text=/, ''))).toContain('.ww-agent-packets');
        expect(decodeURIComponent(dl.replace(/.*\?text=/, ''))).not.toContain('PACKET-123');

        // {short_prompt} / {opencode_deeplink}：短提示，终端不回显整包
        const chunks: string[] = [];
        const r3 = handoffPacket(
            'PACKET-123',
            `echo '{short_prompt}' > ${join(root, 'sp.txt')} && echo '{opencode_deeplink}' > ${join(root, 'oc.txt')}`,
            {
                stdout: {
                    write: (s: string) => {
                        chunks.push(s);
                        return true;
                    },
                },
                packetPath,
                workspaceRoot: root,
            },
        );
        expect(r3).toEqual({ channel: 'agent' });
        expect(chunks.join('')).not.toContain('PACKET-123');
        expect(readFileSync(join(root, 'sp.txt'), 'utf8')).toContain('.ww-agent-packets');
        expect(readFileSync(join(root, 'sp.txt'), 'utf8')).not.toContain('PACKET-123');
        const oc = readFileSync(join(root, 'oc.txt'), 'utf8').trim();
        expect(oc.startsWith('opencode://new-session?')).toBe(true);
        expect(new URL(oc).searchParams.get('directory')).toBe(root);
    });

    it('handoffPacket: 无模板（用户未选/无可用）→ 剪贴板或 stdout（环境分支），包不丢', () => {
        const chunks: string[] = [];
        const r = handoffPacket('PACKET-XYZ', null, {
            stdout: {
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
        });
        expect(['clipboard', 'stdout']).toContain(r.channel);
        if (r.channel === 'stdout') {
            expect(chunks.join('')).toContain('PACKET-XYZ');
        } else {
            expect(chunks.join('')).toContain('剪贴板');
        }
    });
});

function failedEnvelope() {
    const e = errorEnvelope('ww wt pull', EXIT.UNKNOWN, {
        code: 'SCRIPT_FAILED',
        message: 'exit 1',
    });
    return e;
}

describe('promptAndHandoff（finish 钩子交互流）', () => {
    const temps: string[] = [];
    afterEach(() => {
        while (temps.length > 0) {
            const d = temps.pop();
            if (d && existsSync(d)) {
                rmSync(d, { recursive: true, force: true });
            }
        }
    });

    it('多个 agent 命中：列出选项让用户选，选定模板拉起', async () => {
        const root = tmpRoot();
        temps.push(root);
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({ agent_cmd: `cat '{prompt_file}' > ${join(root, 'got.txt')}` }),
        );
        const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
        const chunks: string[] = [];
        const p = promptAndHandoff(failedEnvelope(), {
            workspaceRoot: root,
            stdout: {
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
            stdin,
            probe: (c) => c === 'opencode',
        });
        stdin.write('1\n');
        await p;
        const out = chunks.join('');
        expect(out).toContain('默认交给 agent');
        expect(out).not.toContain('[Y/n]');
        expect(out).toContain('可用 agent');
        expect(out).toContain('1. agent_cmd');
        expect(out).toContain('2. opencode（终端）');
        expect(out).toContain('选择 [1]:');
        expect(readFileSync(join(root, 'got.txt'), 'utf8')).toContain('exit_code: 1');
    }, 15_000);

    it('default_agent：提示默认序号与（默认）标记；回车取默认；可改选其它项', async () => {
        const root = tmpRoot();
        temps.push(root);
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({
                default_agent: 'cursor',
                agent_cmd: `cat '{prompt_file}' > ${join(root, 'got.txt')}`,
            }),
        );
        const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
        const chunks: string[] = [];
        const p = promptAndHandoff(failedEnvelope(), {
            workspaceRoot: root,
            stdout: {
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
            stdin,
            // agent_cmd + opencode + opencode-desktop + cursor → 默认 cursor = 第 4 项
            probe: (c) => c === 'opencode' || c === 'opencode-desktop' || c === 'cursor',
        });
        // 改选 1=agent_cmd（避免真跑 open deeplink）；仍校验默认提示为 [4]
        stdin.write('1\n');
        await p;
        const out = chunks.join('');
        expect(out).toContain('2. opencode（终端）');
        expect(out).toContain('3. opencode（客户端，确认后发送）');
        expect(out).toContain('4. cursor（客户端，确认后发送）（默认）');
        expect(out).toContain('选择 [4]:');
        expect(readFileSync(join(root, 'got.txt'), 'utf8')).toContain('exit_code: 1');

        // 回车 → 默认项（此处用 agent_cmd 作默认，避免拉起外部 CLI）
        const root2 = tmpRoot();
        temps.push(root2);
        writeFileSync(
            join(root2, AGENT_CONFIG_FILENAME),
            JSON.stringify({
                default_agent: 'agent_cmd',
                agent_cmd: `cat '{prompt_file}' > ${join(root2, 'got-enter.txt')}`,
            }),
        );
        const stdin2 = new PassThrough() as unknown as NodeJS.ReadStream;
        const chunks2: string[] = [];
        const p2 = promptAndHandoff(failedEnvelope(), {
            workspaceRoot: root2,
            stdout: {
                write: (s: string) => {
                    chunks2.push(s);
                    return true;
                },
            },
            stdin: stdin2,
            probe: (c) => c === 'opencode',
        });
        stdin2.write('\n');
        await p2;
        expect(chunks2.join('')).toContain('1. agent_cmd（agent_cmd）（默认）');
        expect(chunks2.join('')).toContain('选择 [1]:');
        expect(readFileSync(join(root2, 'got-enter.txt'), 'utf8')).toContain('exit_code: 1');
    }, 15_000);

    it('TTY：方向键选择 agent，回车确认，不要求输入编号', async () => {
        const root = tmpRoot();
        temps.push(root);
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({
                default_agent: 'opencode',
                agent_cmd: `cat '{prompt_file}' > ${join(root, 'got.txt')}`,
            }),
        );
        const stdin = new PassThrough() as unknown as NodeJS.ReadStream & {
            isTTY: boolean;
            isRaw: boolean;
            setRawMode: (mode: boolean) => void;
        };
        stdin.isTTY = true;
        stdin.isRaw = false;
        stdin.setRawMode = (mode: boolean) => {
            stdin.isRaw = mode;
        };
        const chunks: string[] = [];
        const p = promptAndHandoff(failedEnvelope(), {
            workspaceRoot: root,
            stdout: {
                isTTY: true,
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
            stdin,
            probe: (c) => c === 'opencode',
        });
        const start = Date.now();
        while (!chunks.join('').includes('可用 agent')) {
            if (Date.now() - start > 2000) {
                throw new Error('timeout waiting for agent list');
            }
            await new Promise((r) => setTimeout(r, 10));
        }
        expect(chunks.join('')).not.toContain('选择 [');
        expect(chunks.join('')).toContain('❯ opencode（终端）（默认）');
        // 默认 opencode = 第 2 项；↓ 绕回 agent_cmd 后回车
        stdin.write('\x1b[B');
        const moved = Date.now();
        while (!chunks.join('').includes('❯ agent_cmd')) {
            if (Date.now() - moved > 2000) {
                throw new Error('timeout waiting for arrow move');
            }
            await new Promise((r) => setTimeout(r, 10));
        }
        stdin.write('\r');
        await p;
        expect(readFileSync(join(root, 'got.txt'), 'utf8')).toContain('exit_code: 1');
    }, 15_000);

    it('仅一个 agent：不再问选择，直接拉起', async () => {
        const root = tmpRoot();
        temps.push(root);
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({ agent_cmd: `cat '{prompt_file}' > ${join(root, 'got.txt')}` }),
        );
        const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
        const chunks: string[] = [];
        const p = promptAndHandoff(failedEnvelope(), {
            workspaceRoot: root,
            stdout: {
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
            stdin,
            probe: () => false,
        });
        await p;
        expect(chunks.join('')).not.toContain('可用 agent');
        expect(readFileSync(join(root, 'got.txt'), 'utf8')).toContain('exit_code: 1');
    }, 15_000);

    it('WW_NO_AGENT_HANDOFF=1：跳过移交，不产生任何写盘', async () => {
        const root = tmpRoot();
        temps.push(root);
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({ agent_cmd: `cat '{prompt_file}' > ${join(root, 'got.txt')}` }),
        );
        const chunks: string[] = [];
        await promptAndHandoff(failedEnvelope(), {
            workspaceRoot: root,
            stdout: {
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
            probe: () => false,
            env: { WW_NO_AGENT_HANDOFF: '1' },
        });
        expect(chunks.join('')).toContain('WW_NO_AGENT_HANDOFF');
        expect(existsSync(join(root, 'got.txt'))).toBe(false);
        expect(isAgentHandoffDisabled({ WW_NO_AGENT_HANDOFF: '1' })).toBe(true);
        expect(isAgentHandoffDisabled({})).toBe(false);
    }, 15_000);

    it('仅一个 agent 且 stdin 已 ended：仍默认移交，不挂起', async () => {
        const root = tmpRoot();
        temps.push(root);
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({ agent_cmd: `cat '{prompt_file}' > ${join(root, 'got.txt')}` }),
        );
        const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
        stdin.end();
        await new Promise<void>((r) => setImmediate(r));
        expect(isReadableAlive(stdin)).toBe(false);

        const chunks: string[] = [];
        await promptAndHandoff(failedEnvelope(), {
            workspaceRoot: root,
            stdout: {
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
            stdin,
            openTty: () => null,
            probe: () => false,
        });
        expect(chunks.join('')).not.toContain('跳过 agent 移交');
        expect(readFileSync(join(root, 'got.txt'), 'utf8')).toContain('exit_code: 1');
    }, 15_000);

    it('多个 agent 且 stdin 已 ended、无 tty：不挂起、不默认移交', async () => {
        const root = tmpRoot();
        temps.push(root);
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({ agent_cmd: `cat '{prompt_file}' > ${join(root, 'got.txt')}` }),
        );
        const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
        stdin.end();
        await new Promise<void>((r) => setImmediate(r));

        const chunks: string[] = [];
        await promptAndHandoff(failedEnvelope(), {
            workspaceRoot: root,
            stdout: {
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
            stdin,
            openTty: () => null,
            probe: (c) => c === 'opencode',
        });
        expect(chunks.join('')).toContain('跳过 agent 移交');
        expect(existsSync(join(root, 'got.txt'))).toBe(false);
    }, 15_000);
});

describe('resolveAskInput', () => {
    it('活流直接返回；死流回退 openTty', () => {
        const live = new PassThrough() as unknown as NodeJS.ReadStream;
        expect(resolveAskInput(live, () => null)).toBe(live);

        const dead = new PassThrough() as unknown as NodeJS.ReadStream;
        dead.destroy();
        const fallback = new PassThrough() as unknown as NodeJS.ReadStream;
        expect(resolveAskInput(dead, () => fallback)).toBe(fallback);
        expect(resolveAskInput(dead, () => null)).toBeNull();
    });
});
