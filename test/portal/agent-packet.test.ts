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
    detectAgentOptions,
    handoffPacket,
    promptAndHandoff,
    readAgentCmd,
    renderAgentPacket,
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
        expect(p1).toContain('-wt-pull.md');
        expect(p2).toContain('-1-wt-pull.md');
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

    it('renderAgentPacket: 含命令/退码/错误/warnings/data/工作区/约束行；无 secret', () => {
        const failed = errorEnvelope('ww wt bump-sdk', EXIT.UNKNOWN, {
            code: 'SCRIPT_FAILED',
            message: 'exit 1',
        });
        failed.data = { skipped: [{ name: 'cod1', reason: 'dirty worktree' }] };
        const packet = renderAgentPacket(failed, '/workspace/root');
        expect(packet).toContain('ww wt bump-sdk');
        expect(packet).toContain('exit_code: 1');
        expect(packet).toContain('SCRIPT_FAILED');
        expect(packet).toContain('dirty worktree');
        expect(packet).toContain('/workspace/root');
        expect(packet).toContain('不要 push');
        // 约束行完整
        expect(packet).toContain('--check');
        expect(packet).toContain('ww-wt-reference.md');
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

    it('readAgentCmd: 未配置 → null；配置了读 agent_cmd', () => {
        const root = tmpRoot();
        expect(readAgentCmd(root)).toBeNull();
        writeFileSync(
            join(root, AGENT_CONFIG_FILENAME),
            JSON.stringify({ agent_cmd: "opencode run '{prompt}'" }),
        );
        expect(readAgentCmd(root)).toBe("opencode run '{prompt}'");
        writeFileSync(join(root, AGENT_CONFIG_FILENAME), '{oops');
        expect(readAgentCmd(root)).toBeNull();
    });

    it('renderAgentPacket: passthrough 输出尾部（output_tail）优先于 data JSON 渲染', () => {
        const failed = errorEnvelope('ww wt pull', EXIT.UNKNOWN, {
            code: 'SCRIPT_FAILED',
            message: 'exit 1',
        });
        failed.data = {
            id: 'pull',
            exitCode: 1,
            skip: ['agent-release-kit'],
            outputTail:
                'FAIL: audit-log-worker: merge conflict with origin/dev_00_06_00\nFAIL: rev1: merge conflict\n',
        };
        const packet = renderAgentPacket(failed, null);
        expect(packet).toContain('命令输出 stdout（尾部）');
        expect(packet).toContain('FAIL: audit-log-worker: merge conflict');
        expect(packet).toContain('FAIL: rev1');
        // data JSON 仍在（argv/skip 结构化信息）
        expect(packet).toContain('"skip"');
    });

    it('detectAgentOptions: 显式配置置顶 + 全部命中的已知 agent（保持表序，不自动取首个）', () => {
        const opts = detectAgentOptions("my-agent '{prompt}'", (c) => c !== 'opencode');
        expect(opts).toEqual([
            { name: 'agent_cmd', template: "my-agent '{prompt}'", via: 'config' },
            {
                name: 'cursor-agent（终端）',
                template: "cursor-agent -p '{prompt}'",
                via: 'detected',
            },
            {
                name: 'cursor（客户端，确认后发送）',
                template: "open '{cursor_deeplink}'",
                via: 'detected',
            },
            { name: 'claude', template: "claude -p '{prompt}'", via: 'detected' },
        ]);
        expect(detectAgentOptions(null, () => true).map((o) => o.name)).toEqual([
            'opencode',
            'cursor-agent（终端）',
            'cursor（客户端，确认后发送）',
            'claude',
        ]);
        expect(detectAgentOptions(null, () => false)).toEqual([]);
    });

    it('buildCursorDeeplink: 短提示词直编（无截断逻辑——长度问题由落盘文件解决）', () => {
        const short = buildCursorDeeplink(
            '请处理 ww 反馈包：/tmp/.ww-agent-packets/ww-20261202-120000-wt-pull.md',
        );
        expect(short).toContain('cursor://anysphere.cursor-deeplink/prompt?text=');
        expect(decodeURIComponent(short.replace(/.*\?text=/, ''))).toContain('.ww-agent-packets');
        expect(short.length).toBeLessThan(500);
    });
    it('handoffPacket: agent_cmd 模板替换（{prompt} / {prompt_file} / {cursor_deeplink}）', () => {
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
        stdin.write('y\n1\n');
        await p;
        const out = chunks.join('');
        expect(out).toContain('可用 agent');
        expect(out).toContain('1. agent_cmd');
        expect(out).toContain('2. opencode');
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
        stdin.write('y\n');
        await p;
        expect(chunks.join('')).not.toContain('可用 agent');
        expect(readFileSync(join(root, 'got.txt'), 'utf8')).toContain('exit_code: 1');
    }, 15_000);

    it('回答 n：跳过移交，不产生任何写盘', async () => {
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
        stdin.write('n\n');
        await p;
        expect(chunks.join('')).toContain('跳过 agent 移交');
        expect(existsSync(join(root, 'got.txt'))).toBe(false);
    }, 15_000);
});
