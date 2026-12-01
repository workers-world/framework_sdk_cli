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
    // passthrough 工具的关键输出走文本流，信封 data 带尾部——对 agent 这是第一手证据
    const data = (envelope.data ?? {}) as { outputTail?: unknown; errorTail?: unknown };
    const tailSection = (label: string, tail: unknown) => {
        if (typeof tail !== 'string' || tail.trim() === '') {
            return;
        }
        lines.push(`- ${label}（尾部）:`);
        lines.push('```text');
        for (const l of tail.replace(/\n+$/, '').split('\n')) {
            lines.push(l);
        }
        lines.push('```');
    };
    tailSection('命令输出 stdout', data.outputTail);
    tailSection('命令输出 stderr', data.errorTail);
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
 * 已知本地 agent CLI 探测表（薄适配：显式 .ww-agent.json agent_cmd 覆盖；探测按 PATH 顺序取首个）。
 */
const KNOWN_AGENTS: Array<{ cmd: string; template: string }> = [
    { cmd: 'opencode', template: "opencode run '{prompt}'" },
    { cmd: 'cursor-agent', template: "cursor-agent -p '{prompt}'" },
    { cmd: 'claude', template: "claude -p '{prompt}'" },
];

/** 探测本机可用 agent：显式配置 > 已知 CLI > null（剪贴板 fallback） */
export function detectAgentCmd(
    explicit: string | null,
    probe: (cmd: string) => boolean = (c) =>
        spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).status === 0,
): { template: string; via: 'config' | 'detected' } | null {
    if (explicit) {
        return { template: explicit, via: 'config' };
    }
    for (const a of KNOWN_AGENTS) {
        if (probe(a.cmd)) {
            return { template: a.template, via: 'detected' };
        }
    }
    return null;
}

/**
 * 移交：agent_cmd（显式配置 > 本机探测）→ 模板拉起（{prompt} 替换为包；stdio inherit 交互接管）；
 * 无可拉起的 agent → 剪贴板 + stdout 打印（fallback）。
 * @param {string} packet
 * @param {string | null} explicitAgentCmd
 * @param {{ stdout?: { write(s: string): boolean }; probe?: (cmd: string) => boolean }} [io]
 */
export function handoffPacket(
    packet: string,
    explicitAgentCmd: string | null,
    io: {
        stdout?: { write(s: string): boolean };
        probe?: (cmd: string) => boolean;
    } = {},
): { channel: 'agent'; via: 'config' | 'detected' } | { channel: 'clipboard' | 'stdout' } {
    const out = io.stdout ?? process.stdout;
    const agent = detectAgentCmd(explicitAgentCmd, io.probe);
    if (agent) {
        const tmp = join(mkdtempSync(join(tmpdir(), 'ww-agent-packet-')), 'packet.txt');
        writeFileSync(tmp, packet, 'utf8');
        const cmd = agent.template.replace(/\{prompt_file\}/g, tmp).replace(/\{prompt\}/g, packet);
        out.write(
            `\n（${agent.via === 'config' ? 'agent_cmd 配置' : `探测到本地 ${cmd.split(' ')[0]}`}，拉起 agent 处理…）\n`,
        );
        spawnSync('bash', ['-c', cmd], { stdio: 'inherit' });
        return { channel: 'agent', via: agent.via };
    }
    const copy = spawnSync('pbcopy', [], { input: packet });
    if (copy.status === 0) {
        out.write('\n（未检测到本地 agent CLI；反馈包已复制到剪贴板，粘贴给你的 agent 即可）\n');
        return { channel: 'clipboard' };
    }
    out.write(`\n（剪贴板不可用；反馈包如下，手动复制）\n\n${packet}\n`);
    return { channel: 'stdout' };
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
