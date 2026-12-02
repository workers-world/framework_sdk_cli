import { spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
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
 * 已知本地 agent 探测表（薄适配：.ww-agent.json agent_cmd 显式配置置顶；按 PATH 探测 probeCmd）。
 * - opencode / cursor-agent / claude：终端 agent CLI（stdio inherit 交互接管）
 * - cursor 客户端：官方 deeplink `cursor://anysphere.cursor-deeplink/prompt?text=…`
 *   （打开 IDE 客户端、反馈包预填 chat 框，等人确认发送——deeplink 从不自动执行）；
 *   URL 总长上限 10,000 字符，超限截断 + 完整包进剪贴板。
 */
const KNOWN_AGENTS: Array<{ name: string; probeCmd: string; template: string }> = [
    { name: 'opencode', probeCmd: 'opencode', template: "opencode run '{prompt}'" },
    {
        name: 'cursor-agent（终端）',
        probeCmd: 'cursor-agent',
        template: "cursor-agent -p '{prompt}'",
    },
    {
        name: 'cursor（客户端，确认后发送）',
        probeCmd: 'cursor',
        template: "open '{cursor_deeplink}'",
    },
    { name: 'claude', probeCmd: 'claude', template: "claude -p '{prompt}'" },
];

/** 反馈包落盘目录名（工作区根下；本地文件，meta 仓忽略规则天然不提交） */
export const PACKET_DIRNAME = '.ww-agent-packets';

/**
 * 反馈包落盘：`<工作区根>/.ww-agent-packets/ww-<时间戳>-<命令slug>.md`。
 * 每次唯一（保留历史，agent 可对照前后轮包）；工作区根不可用（fixture/null）时退回临时目录。
 * 写入后轻量保留策略：超过 200 个或 30 天前的旧包清理。
 * @param {string | null} workspaceRoot
 * @param {string} packet
 * @param {string} [cmdHint] 命令标识（如 ww wt pull → wt-pull），进文件名便于人眼检索
 * @returns {string} 包文件绝对路径
 */
export function writePacketFile(
    workspaceRoot: string | null,
    packet: string,
    cmdHint?: string,
): string {
    const base = workspaceRoot ?? mkdtempSync(join(tmpdir(), 'ww-agent-packets-'));
    const dir = join(base, PACKET_DIRNAME);
    mkdirSync(dir, { recursive: true });
    const now = new Date();
    const ts = `${String(now.getFullYear()).padStart(4, '0')}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const slug =
        (cmdHint ?? 'cmd')
            .toLowerCase()
            .split(/\s+/)
            .filter((s) => s !== 'ww' && s !== '')
            .join('-')
            .replace(/[^a-z0-9-]/g, '') || 'cmd';
    let name = `ww-${ts}-${slug}.md`;
    let n = 0;
    while (existsSync(join(dir, name))) {
        n += 1;
        name = `ww-${ts}-${n}-${slug}.md`;
    }
    const p = join(dir, name);
    writeFileSync(p, packet, 'utf8');
    prunePacketFiles(dir);
    return p;
}

/** 保留策略：>30 天的删除；仍超 200 个按 mtime 删最旧的（勿按文件名排序——时间戳字典序会误删新包） */
function prunePacketFiles(dir: string): void {
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    const files = readdirSync(dir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => {
            const p = join(dir, f);
            try {
                return { p, mtimeMs: statSync(p).mtimeMs };
            } catch {
                return null;
            }
        })
        .filter((x): x is { p: string; mtimeMs: number } => x !== null);
    for (const { p, mtimeMs } of files) {
        if (mtimeMs < cutoff) {
            try {
                rmSync(p);
            } catch {
                /* 竞态：已被并发清理则忽略 */
            }
        }
    }
    const left = files.filter((x) => existsSync(x.p)).sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const { p } of left.slice(0, Math.max(0, left.length - 200))) {
        try {
            rmSync(p);
        } catch {
            /* ignore */
        }
    }
}

/**
 * 短提示词：只贴包文件路径（agent 自己读文件），含工作区定位与最小框架约束。
 * @param {string} packetPath
 * @param {string | null} workspaceRoot
 */
export function buildShortPrompt(packetPath: string, workspaceRoot: string | null): string {
    const root = workspaceRoot ?? process.cwd();
    return `请处理 ww 反馈包：${packetPath}（工作区 ${root}）。先读取该文件——内含命令/退出码/错误/warnings/命令输出尾部/受影响仓清单/处理要求，再按其要求执行；不要 push，不要动未跟踪的本地文件。`;
}

/**
 * Cursor 客户端 deeplink（短提示词版）：text 只装「请读文件」的短提示，
 * 无长度问题（官方上限 10000 编码字符，短提示恒远小于）。
 * @param {string} shortPrompt
 */
export function buildCursorDeeplink(shortPrompt: string): string {
    return `cursor://anysphere.cursor-deeplink/prompt?text=${encodeURIComponent(shortPrompt)}`;
}

export interface AgentOption {
    name: string;
    template: string;
    via: 'config' | 'detected';
}

/**
 * 列出全部可用 agent（显式 agent_cmd 置顶 + 探测命中的已知 CLI，保持表序）；
 * 多个命中时由用户选择，不自动取首个。
 */
export function detectAgentOptions(
    explicit: string | null,
    probe: (cmd: string) => boolean = (c) =>
        spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).status === 0,
): AgentOption[] {
    const out: AgentOption[] = [];
    if (explicit) {
        out.push({ name: 'agent_cmd', template: explicit, via: 'config' });
    }
    for (const a of KNOWN_AGENTS) {
        if (probe(a.probeCmd)) {
            out.push({ name: a.name, template: a.template, via: 'detected' });
        }
    }
    return out;
}

/**
 * 移交：用选定的 agent 模板拉起（{prompt} 替换为包；stdio inherit 交互接管）；
 * 模板为 null（无可用 agent）→ 剪贴板 + stdout 打印（fallback）。
 * @param {string} packet
 * @param {string | null} agentTemplate
 * @param {{ stdout?: { write(s: string): boolean } }} [io]
 */
export function handoffPacket(
    packet: string,
    agentTemplate: string | null,
    io: {
        stdout?: { write(s: string): boolean };
        /** 反馈包已落盘的稳定路径（promptAndHandoff 统一写入）；缺省退回临时文件 */
        packetPath?: string;
        workspaceRoot?: string | null;
    } = {},
): { channel: 'agent' } | { channel: 'clipboard' | 'stdout' } {
    const out = io.stdout ?? process.stdout;
    if (agentTemplate) {
        const packetPath =
            io.packetPath ??
            join(mkdtempSync(join(tmpdir(), 'ww-agent-packets-')), `ww-${Date.now()}-packet.md`);
        const cmd = agentTemplate
            .replace(/\{prompt_file\}/g, packetPath)
            .replace(
                /\{cursor_deeplink\}/g,
                buildCursorDeeplink(buildShortPrompt(packetPath, io.workspaceRoot ?? null)),
            )
            .replace(/\{prompt\}/g, packet);
        out.write(`\n（拉起 ${cmd.split(' ')[0]} 处理…）\n`);
        spawnSync('bash', ['-c', cmd], { stdio: 'inherit' });
        return { channel: 'agent' };
    }
    const copy = spawnSync('pbcopy', [], { input: packet });
    if (copy.status === 0) {
        out.write('\n（未选定本地 agent；反馈包已复制到剪贴板，粘贴给你的 agent 即可）\n');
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
        probe?: (cmd: string) => boolean;
    },
): Promise<void> {
    const warnings = envelope.warnings ?? [];
    const err = envelope.error;
    const reason =
        envelope.meta.exit_code !== 0
            ? `退出码 ${envelope.meta.exit_code}${err?.code ? `（${err.code}）` : ''}`
            : `${warnings.length} 条 warnings`;
    io.stdout.write(`\n⚠ ${reason}——是否交给 agent 处理？[Y/n] `);
    const readLine = createLineReader(io.stdin ?? process.stdin);
    const answer = await readLine();
    if (answer && !/^(y|yes)?$/i.test(answer.trim())) {
        io.stdout.write('（跳过 agent 移交）\n');
        return;
    }
    // agent 选择：多个可用（agent_cmd + 探测命中的 CLI）时列出让用户选；仅一个直接用
    const options = detectAgentOptions(readAgentCmd(io.workspaceRoot ?? process.cwd()), io.probe);
    let template: string | null = null;
    if (options.length === 1) {
        template = options[0].template;
    } else if (options.length > 1) {
        io.stdout.write('可用 agent：\n');
        options.forEach((o, i) => {
            io.stdout.write(`  ${i + 1}. ${o.name}${o.via === 'config' ? '（agent_cmd）' : ''}\n`);
        });
        io.stdout.write('选择 [1]: ');
        const sel = await readLine();
        const idx = Number.parseInt(sel.trim(), 10);
        const picked = Number.isInteger(idx) ? options[idx - 1] : undefined;
        template = picked?.template ?? options[0]?.template ?? null;
    }
    const packet = renderAgentPacket(envelope, io.workspaceRoot);
    const packetPath = writePacketFile(io.workspaceRoot, packet, envelope.meta.command);
    handoffPacket(packet, template, {
        stdout: io.stdout,
        packetPath,
        workspaceRoot: io.workspaceRoot,
    });
}

/** 按行排队读 stdin（一次 chunk 可能带多行答案，如 'y\n1\n'） */
function createLineReader(stdin: NodeJS.ReadStream): () => Promise<string> {
    let buf = '';
    const waiters: Array<{ resolve: (s: string) => void }> = [];
    const pump = () => {
        while (waiters.length > 0) {
            const i = buf.indexOf('\n');
            if (i < 0) {
                return;
            }
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            waiters.shift()?.resolve(line);
        }
    };
    stdin.on('data', (c: Buffer | string) => {
        buf += String(c);
        pump();
    });
    stdin.once('end', () => {
        if (buf.length > 0) {
            buf = `${buf}\n`;
        }
        pump();
        const w = waiters.shift();
        if (w) {
            w.resolve('');
        }
    });
    return () =>
        new Promise<string>((resolve) => {
            waiters.push({ resolve });
            pump();
        });
}
// probe
