import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT, errorEnvelope, okEnvelope } from '../../src/envelope/index.js';
import {
    AGENT_CONFIG_FILENAME,
    handoffPacket,
    readAgentCmd,
    renderAgentPacket,
    shouldPromptAgent,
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

    it('handoffPacket: agent_cmd 模板替换（{prompt} / {prompt_file}）', () => {
        const root = tmpRoot();
        const cmd = `cat '{prompt_file}' > ${join(root, 'got.txt')} && echo '{prompt}' >> ${join(root, 'got.txt')}`;
        const r = handoffPacket('PACKET-123', cmd, { stdout: { write: () => true } });
        expect(r).toBe('agent');
        const got = readFileSync(join(root, 'got.txt'), 'utf8');
        // {prompt} 已替换为完整包（出现两次：prompt_file 一次 + 模板 {prompt} 一次）
        expect(got.match(/PACKET-123/g)?.length).toBeGreaterThanOrEqual(2);
    });

    it('handoffPacket: 未配置 → 剪贴板或 stdout（环境分支），包不丢', () => {
        const chunks: string[] = [];
        const r = handoffPacket('PACKET-XYZ', null, {
            stdout: {
                write: (s: string) => {
                    chunks.push(s);
                    return true;
                },
            },
        });
        expect(['clipboard', 'stdout']).toContain(r);
        if (r === 'stdout') {
            expect(chunks.join('')).toContain('PACKET-XYZ');
        } else {
            expect(chunks.join('')).toContain('剪贴板');
        }
    });
});
