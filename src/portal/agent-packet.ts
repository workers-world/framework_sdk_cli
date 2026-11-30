import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProcessEnvelope } from '../envelope/index.js';

/** 反馈包硬上限（bytes；超出截断并指向重跑） */
const PACKET_MAX_BYTES = 24 * 1024;

/** 本地 agent 配置（工作区根；不提交） */
export const AGENT_CONFIG_FILENAME = '.ww-agent.json';

/** @param {ProcessEnvelope} envelope */
export function shouldPromptAgent(envelope: ProcessEnvelope): boolean {
    const warnings = envelope.warnings ?? [];
    return envelope.meta.exit_code !== 0 || warnings.length > 0;
}

/** @param {string} workspaceRoot */
export function readAgentCmd(workspaceRoot: string): string | null {
    const p = join(workspaceRoot, AGENT_CONFIG_FILENAME);
    if (!existsSync(p)) {
        return null;
    }
    try {
        const cfg = JSON.parse(readFileSync(p, 'utf8'));
        const cmd = cfg?.agent_cmd;
        return typeof cmd === 'string' && cmd.trim() !== '' ? cmd.trim() : null;
    } catch {
        return null;
    }
}

/**
 * 组装最小反馈包（命令 + 退码/错误 + warnings + 信封 data + 工作区 + 处理约束）。
 * agent 消费者拿包即可定位；结构化 JSON 原样保留。
 * @param {ProcessEnvelope} envelope
 * @param {string} workspaceRoot
 */
export function renderAgentPacket(envelope: ProcessEnvelope, workspaceRoot: string | null): string {
    const meta = envelope.meta;
    const err = envelope.error;
    const lines: string[] = [];
    lines.push('## ww 反馈包（自动组装，供 agent 处理）');
    lines.push(`- 命令: ${meta.command}`);
    lines.push(`- exit_code: ${meta.exit_code}${err?.code ? `（${err.code}）` : ''}`);
    if (err?.message) {
        lines.push(`- 错误: ${err.message}`);
    }
    const warnings = envelope.warnings ?? [];
    if (warnings.length > 0) {
        lines.push(`- warnings(${warnings.length}):`);
        for (const w of warnings) {
            lines.push(`  - ${typeof w === 'string' ? w : JSON.stringify(w)}`);
        }
    }
    if (envelope.data !== undefined && envelope.data !== null) {
        let data = JSON.stringify(envelope.data, null, 2);
        if (data.length > 8 * 1024) {
            data = `${data.slice(0, 8 * 1024)}\n…（data 截断，重跑命令可复查）`;
        }
        lines.push('- 信封 data:');
        lines.push('```json');
        lines.push(data);
        lines.push('```');
    }
    if (workspaceRoot) {
        lines.push(`- 工作区根: ${workspaceRoot}`);
    }
    lines.push('');
    lines.push('处理要求：先复核（对应命令 --check / dry-run）再改；修复后重跑原命令验证；');
    lines.push('不要 push（commit 留本地）；不要动未跟踪的本地文件（如私钥/pem/测试草稿）；');
    lines.push('工具语义参考 ww 仓 docs/ww-wt-reference.md。');
    let packet = lines.join('\n');
    if (Buffer.byteLength(packet) > PACKET_MAX_BYTES) {
        packet = `${packet.slice(0, PACKET_MAX_BYTES)}\n…（包超限截断）`;
    }
    return packet;
}

/**
 * 移交：agent_cmd 配置了 → 模板拉起（{prompt} 替换为包；stdio inherit 交互接管）；
 * 否则剪贴板 + stdout 打印。返回实际走到的通道。
 * @param {string} packet
 * @param {string | null} agentCmd
 * @param {{ stdout?: NodeJS.WriteStream }} [io]
 */
export function handoffPacket(
    packet: string,
    agentCmd: string | null,
    io: { stdout?: { write(s: string): boolean } } = {},
): 'agent' | 'clipboard' | 'stdout' {
    const out = io.stdout ?? process.stdout;
    if (agentCmd) {
        const tmp = join(mkdtempSync(join(tmpdir(), 'ww-agent-packet-')), 'packet.txt');
        writeFileSync(tmp, packet, 'utf8');
        const cmd = agentCmd.replace(/\{prompt_file\}/g, tmp).replace(/\{prompt\}/g, packet);
        spawnSync('bash', ['-c', cmd], { stdio: 'inherit' });
        return 'agent';
    }
    const copy = spawnSync('pbcopy', [], { input: packet });
    if (copy.status === 0) {
        out.write('\n（反馈包已复制到剪贴板，粘贴给你的 agent 即可）\n');
        return 'clipboard';
    }
    out.write(`\n（剪贴板不可用；反馈包如下，手动复制）\n\n${packet}\n`);
    return 'stdout';
}

/**
 * finish 钩子：TTY 交互问一次，确认后移交。非 TTY / 用户拒绝 → 静默。
 * @param {ProcessEnvelope} envelope
 * @param {{ workspaceRoot: string | null; stdout: { write(s: string): boolean }; stdin?: NodeJS.ReadStream }} io
 */
export async function promptAndHandoff(
    envelope: ProcessEnvelope,
    io: {
        workspaceRoot: string | null;
        stdout: { write(s: string): boolean };
        stdin?: NodeJS.ReadStream;
    },
): Promise<void> {
    const warnings = envelope.warnings ?? [];
    const err = envelope.error;
    const reason =
        envelope.meta.exit_code !== 0
            ? `退出码 ${envelope.meta.exit_code}${err?.code ? `（${err.code}）` : ''}`
            : `${warnings.length} 条 warnings`;
    io.stdout.write(`\n⚠ ${reason}——是否交给 agent 处理？[Y/n] `);
    const answer = await readAnswer(io.stdin ?? process.stdin);
    if (answer && !/^(y|yes)?$/i.test(answer.trim())) {
        io.stdout.write('（跳过 agent 移交）\n');
        return;
    }
    const packet = renderAgentPacket(envelope, io.workspaceRoot);
    handoffPacket(packet, readAgentCmd(io.workspaceRoot ?? process.cwd()), { stdout: io.stdout });
}

/** @param {NodeJS.ReadStream} stdin */
function readAnswer(stdin: NodeJS.ReadStream): Promise<string> {
    return new Promise((resolve) => {
        let buf = '';
        const onData = (chunk: Buffer | string) => {
            buf += String(chunk);
            if (buf.includes('\n')) {
                cleanup();
                resolve(buf.trim());
            }
        };
        const onEnd = () => {
            cleanup();
            resolve('');
        };
        const cleanup = () => {
            stdin.removeListener('data', onData);
            stdin.removeListener('end', onEnd);
        };
        stdin.on('data', onData);
        stdin.once('end', onEnd);
    });
}
