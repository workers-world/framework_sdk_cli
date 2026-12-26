import { spawnSync } from 'node:child_process';
import {
    closeSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isatty, ReadStream as TtyReadStream } from 'node:tty';
import type { ProcessEnvelope } from '../envelope/index.js';
import { classifyCommandFamily, hasSlowCommandWarning, SLOW_COMMAND_PREFIX } from './slow-warn.js';
import { canUseArrowSelect, selectWithArrows } from './tty-select.js';

/** 反馈包硬上限（bytes；超出截断并指向重跑） */
const PACKET_MAX_BYTES = 24 * 1024;

/** 本地 agent 配置（工作区根；不提交） */
export const AGENT_CONFIG_FILENAME = '.ww-agent.json';

/** `.ww-agent.json` 字段（工作区根；gitignore，不提交） */
export interface AgentConfig {
    /** 显式 agent 命令模板（置顶；占位 `{prompt}` / `{prompt_file}` / `{short_prompt}` / `{cursor_deeplink}` / `{opencode_deeplink}`） */
    agent_cmd: string | null;
    /**
     * 多候选时的默认项（稳定 id，勿用列表序号——序号随探测结果变）：
     * `opencode` | `opencode-desktop` | `cursor-agent` | `cursor` | `claude` | `agent_cmd`；
     * 也接受展示名子串（如 `客户端`）。
     */
    default_agent: string | null;
}

/** @param {ProcessEnvelope} envelope */
export function shouldPromptAgent(envelope: ProcessEnvelope): boolean {
    const warnings = envelope.warnings ?? [];
    return envelope.meta.exit_code !== 0 || warnings.length > 0;
}

/** 交互 TTY 失败默认移交；`WW_NO_AGENT_HANDOFF=1` 退出。`--json` / 非 TTY 仍由 runPortal 不调用本钩子。 */
export function isAgentHandoffDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const v = env.WW_NO_AGENT_HANDOFF;
    return v === '1' || v === 'true';
}

/** 读工作区根 `.ww-agent.json`；缺文件/坏 JSON → 全 null */
export function readAgentConfig(workspaceRoot: string): AgentConfig {
    const p = join(workspaceRoot, AGENT_CONFIG_FILENAME);
    if (!existsSync(p)) {
        return { agent_cmd: null, default_agent: null };
    }
    try {
        const cfg = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
        const cmd = cfg?.agent_cmd;
        const def = cfg?.default_agent;
        return {
            agent_cmd: typeof cmd === 'string' && cmd.trim() !== '' ? cmd.trim() : null,
            default_agent: typeof def === 'string' && def.trim() !== '' ? def.trim() : null,
        };
    } catch {
        return { agent_cmd: null, default_agent: null };
    }
}

/** @param {string} workspaceRoot */
export function readAgentCmd(workspaceRoot: string): string | null {
    return readAgentConfig(workspaceRoot).agent_cmd;
}

/** bulk / wt 脚本常见失败类（从 FAIL list / stderr 解析） */
export type BulkFailKind =
    | 'merge_conflict'
    | 'merge_failed'
    | 'fetch_failed'
    | 'cannot_set_cursor_origin'
    | 'other';

export interface BulkFailItem {
    repo: string;
    kind: BulkFailKind;
    /** 冲突文件等短摘要（可空） */
    detail: string;
    raw: string;
}

export interface BulkSkipDirtyItem {
    repo: string;
    raw: string;
    /** 分桶摘要，如 `realWork=2 generated=1`；旧日志可能为空 */
    buckets?: string;
}

export interface BulkImpact {
    fails: BulkFailItem[];
    dirtySkips: BulkSkipDirtyItem[];
}

const FAIL_KIND_HINTS: Record<BulkFailKind, string> = {
    merge_conflict:
        'bulk-pull 已 `merge --abort`（无 MERGE_HEAD）；对本仓重新 `git merge origin/<branch>`，解冲突后完成 merge commit',
    merge_failed: 'merge 非冲突失败；先看该仓 git 状态与 detail，再决定 abort/重试',
    fetch_failed: '网络/鉴权 fetch 失败，非代码冲突；可稍后重试，勿当 merge 冲突处理',
    cannot_set_cursor_origin: '无法改写 origin 为 Cursor Origin；检查 remote / 权限后再拉',
    other: '见该行 raw detail；先定位仓再处理',
};

const DIRTY_SKIP_HINT =
    'dirty skip：junk 已由 ww 处理；勿动 remaining realWork/generated/localDev；本包范围外';

/** 从 stdout/stderr 尾部解析受影响仓与 dirty skip（去重；FAIL list 优先于 stderr FAIL: 行） */
export function parseBulkImpactFromTails(outputTail?: string, errorTail?: string): BulkImpact {
    const text = [outputTail, errorTail]
        .filter((s) => typeof s === 'string' && s.trim())
        .join('\n');
    const fails: BulkFailItem[] = [];
    const seenFail = new Set<string>();
    const dirtySkips: BulkSkipDirtyItem[] = [];
    const seenDirty = new Set<string>();

    const pushFail = (item: BulkFailItem) => {
        const key = `${item.repo}\0${item.kind}\0${item.detail}`;
        if (seenFail.has(key)) {
            return;
        }
        seenFail.add(key);
        fails.push(item);
    };

    // FAIL list: 块（bulk-pull / bulk-push summary）
    const failListMatch = text.match(/FAIL list:\n((?: {2}.+\n?)+)/);
    if (failListMatch) {
        for (const line of failListMatch[1].split('\n')) {
            const m = line.match(/^ {2}([^:\s][^:]*):\s+(.+)$/);
            if (!m) {
                continue;
            }
            pushFail(classifyFailLine(m[1].trim(), m[2].trim(), line.trim()));
        }
    }

    // stderr / 行内：FAIL: repo (...)
    for (const line of text.split('\n')) {
        const m = line.match(/^FAIL:\s+(\S+)\s*(?:\([^)]*\))?:\s*(.+)$/);
        if (!m) {
            continue;
        }
        // 已有 FAIL list 时 stderr 多为同义复述，仅在尚无该仓条目时补
        if (fails.some((f) => f.repo === m[1])) {
            continue;
        }
        pushFail(classifyFailLine(m[1], m[2].trim(), line.trim()));
    }

    for (const line of text.split('\n')) {
        // `SKIP dirty: repo (N path(s))` 或 summary `skip  repo: dirty (...)`
        const m =
            line.match(/^SKIP dirty:\s+(\S+)\b/i) || line.match(/^\s*skip\s+(\S+):\s*dirty\b/i);
        if (!m) {
            continue;
        }
        const repo = m[1].replace(/:$/, '');
        if (seenDirty.has(repo)) {
            continue;
        }
        seenDirty.add(repo);
        const bucketMatch = line.match(
            /\b((?:realWork|generated|localDev)=\d+(?:\s+(?:realWork|generated|localDev)=\d+)*)\b/,
        );
        dirtySkips.push({
            repo,
            raw: line.trim(),
            ...(bucketMatch ? { buckets: bucketMatch[1] } : {}),
        });
    }

    return { fails, dirtySkips };
}

function classifyFailLine(repo: string, detail: string, raw: string): BulkFailItem {
    const lower = detail.toLowerCase();
    let kind: BulkFailKind = 'other';
    if (lower.includes('merge_conflict') || /\bmerge conflict\b/i.test(detail)) {
        kind = 'merge_conflict';
    } else if (lower.includes('fetch_failed') || /\bfetch failed\b/i.test(detail)) {
        kind = 'fetch_failed';
    } else if (lower.includes('merge_failed') || /\bmerge .* failed\b/i.test(detail)) {
        kind = 'merge_failed';
    } else if (lower.includes('cannot_set_cursor_origin')) {
        kind = 'cannot_set_cursor_origin';
    }
    let short = '';
    const file = detail.match(/Merge conflict in ([^\s)]+)/i);
    if (file) {
        short = file[1];
    } else if (kind !== 'other') {
        // 去掉过长括号细节，留 kind + 目标 ref
        const compact = detail.replace(/\s*\([^)]*CONFLICT[^)]*\)\s*/i, ' ').trim();
        short = compact.length > 120 ? `${compact.slice(0, 117)}…` : compact;
    } else {
        short = detail.length > 120 ? `${detail.slice(0, 117)}…` : detail;
    }
    return { repo, kind, detail: short, raw };
}

/** 拼可复制重跑命令：meta.command + data.argv（简单 shell 安全引号） */
export function buildRerunCommand(command: string, data: unknown): string {
    const argv =
        data &&
        typeof data === 'object' &&
        data !== null &&
        Array.isArray((data as { argv?: unknown }).argv)
            ? ((data as { argv: unknown[] }).argv.filter((a) => typeof a === 'string') as string[])
            : [];
    const parts = [command.trim(), ...argv.map(shellQuoteArg)].filter((p) => p.length > 0);
    return parts.join(' ');
}

function shellQuoteArg(s: string): string {
    if (/^[A-Za-z0-9_./:=+-]+$/.test(s)) {
        return s;
    }
    return `'${s.replace(/'/g, `'\\''`)}'`;
}

function slimEnvelopeData(data: unknown): unknown {
    if (data === undefined || data === null) {
        return null;
    }
    if (typeof data !== 'object' || Array.isArray(data)) {
        return data;
    }
    const copy: Record<string, unknown> = { ...(data as Record<string, unknown>) };
    delete copy.outputTail;
    delete copy.errorTail;
    return copy;
}

const GENERIC_ERROR_MESSAGES = new Set([
    'exit 1',
    'update exited with errors',
    'update had failures',
    'one or more checks failed',
]);

function isGenericErrorMessage(message: string | undefined): boolean {
    if (!message) {
        return true;
    }
    return (
        GENERIC_ERROR_MESSAGES.has(message.trim().toLowerCase()) ||
        /^exit \d+$/.test(message.trim())
    );
}

function pushUnique(lines: string[], seen: Set<string>, line: string): void {
    const text = line.trim();
    if (!text || seen.has(text)) {
        return;
    }
    seen.add(text);
    lines.push(text);
}

function formatUnknownDetail(value: unknown): string | null {
    if (value == null) {
        return null;
    }
    if (typeof value === 'string') {
        return value.trim() || null;
    }
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

/**
 * 从信封抽出异常细节：error.details、update steps、doctor 失败项、warnings。
 * 泛化 message（exit 1 / update exited with errors）不能当唯一线索。
 */
export function collectPacketFailureDetails(envelope: ProcessEnvelope): string[] {
    const lines: string[] = [];
    const seen = new Set<string>();
    const err = envelope.error;
    if (err?.message && !isGenericErrorMessage(err.message)) {
        pushUnique(lines, seen, err.message);
    }
    const detailsText = formatUnknownDetail(err?.details);
    if (detailsText) {
        for (const line of detailsText.split('\n')) {
            pushUnique(lines, seen, line);
        }
    }

    const data = envelope.data;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
        const rec = data as Record<string, unknown>;
        if (Array.isArray(rec.steps)) {
            for (const step of rec.steps) {
                if (!step || typeof step !== 'object') {
                    continue;
                }
                const s = step as { level?: unknown; message?: unknown };
                const level = typeof s.level === 'string' ? s.level : '';
                const message = typeof s.message === 'string' ? s.message : '';
                if ((level === 'FAIL' || level === 'warn') && message) {
                    const prefixed = /^(FAIL|warn)\s*:/i.test(message)
                        ? message
                        : `${level}: ${message}`;
                    pushUnique(lines, seen, prefixed);
                }
            }
        }
        if (Array.isArray(rec.checks)) {
            for (const check of rec.checks) {
                if (!check || typeof check !== 'object') {
                    continue;
                }
                const c = check as {
                    id?: unknown;
                    title?: unknown;
                    status?: unknown;
                    message?: unknown;
                    details?: unknown;
                };
                if (c.status !== 'fail' && c.status !== 'warn') {
                    continue;
                }
                const id =
                    typeof c.id === 'string'
                        ? c.id
                        : typeof c.title === 'string'
                          ? c.title
                          : 'check';
                const message = typeof c.message === 'string' ? c.message : '';
                pushUnique(lines, seen, `${c.status}: ${id}${message ? `: ${message}` : ''}`);
                const extra = formatUnknownDetail(c.details);
                if (extra) {
                    for (const line of extra.split('\n')) {
                        pushUnique(lines, seen, line);
                    }
                }
            }
        }
    }

    return lines;
}

/**
 * 组装最小反馈包：命令/可复制重跑 + 结构化受影响/勿动 + 处置提示 + 去重证据 + 约束。
 * 不再把 outputTail 再塞进信封 JSON（与文本尾部重复）。
 */
export function renderAgentPacket(envelope: ProcessEnvelope, workspaceRoot: string | null): string {
    const meta = envelope.meta;
    const err = envelope.error;
    const rawData = envelope.data;
    const dataObj = (rawData ?? {}) as {
        outputTail?: unknown;
        errorTail?: unknown;
        argv?: unknown;
    };
    const outputTail = typeof dataObj.outputTail === 'string' ? dataObj.outputTail : undefined;
    const errorTail = typeof dataObj.errorTail === 'string' ? dataObj.errorTail : undefined;
    const impact = parseBulkImpactFromTails(outputTail, errorTail);
    const failureDetails = collectPacketFailureDetails(envelope);
    const rerun = buildRerunCommand(meta.command, rawData);

    const lines: string[] = [];
    lines.push('## ww 反馈包（自动组装，供 agent 处理）');
    lines.push(`- 命令: ${meta.command}`);
    lines.push(`- 可复制重跑: \`${rerun}\``);
    lines.push(`- exit_code: ${meta.exit_code}${err?.code ? `（${err.code}）` : ''}`);
    const headline =
        err?.message && !isGenericErrorMessage(err.message)
            ? err.message
            : (failureDetails[0] ?? err?.message);
    if (headline) {
        lines.push(`- 错误: ${headline}`);
    }
    if (workspaceRoot) {
        lines.push(`- 工作区根: ${workspaceRoot}`);
    }
    const warnings = envelope.warnings ?? [];
    if (warnings.length > 0) {
        lines.push(`- warnings(${warnings.length}):`);
        for (const w of warnings) {
            lines.push(`  - ${typeof w === 'string' ? w : JSON.stringify(w)}`);
        }
    }

    const slow = hasSlowCommandWarning(envelope);
    if (slow) {
        const durationMs = typeof meta.duration_ms === 'number' ? meta.duration_ms : null;
        const budgetMs = typeof meta.slow_warn_ms === 'number' ? meta.slow_warn_ms : null;
        const prerunMs = typeof meta.prerun_ms === 'number' ? meta.prerun_ms : null;
        const handlerMs = typeof meta.handler_ms === 'number' ? meta.handler_ms : null;
        const over =
            durationMs != null && budgetMs != null ? Math.max(0, durationMs - budgetMs) : null;
        const family = classifyCommandFamily(String(meta.command ?? ''));
        lines.push('');
        lines.push('### 耗时异常');
        lines.push(
            `- duration_ms: ${durationMs ?? '?'}${budgetMs != null ? ` / budget_ms: ${budgetMs}` : ''}${over != null ? ` / over_ms: ${over}` : ''}`,
        );
        lines.push(
            `- prerun_ms: ${prerunMs ?? '?'} / handler_ms: ${handlerMs ?? '?'}（prerun 慢查 doctor/update；handler 慢查命令本身）`,
        );
        lines.push(`- 命令族: ${family}`);
        if (typeof meta.traceparent === 'string' && meta.traceparent) {
            lines.push(`- traceparent: ${meta.traceparent}`);
        }
        if (typeof meta.worker_type === 'string' && meta.worker_type) {
            lines.push(`- worker_type: ${meta.worker_type}`);
        }
        const dataRec = (rawData ?? {}) as Record<string, unknown>;
        if (typeof dataRec.id === 'string') {
            lines.push(`- wt.id: ${dataRec.id}`);
        }
        if (Array.isArray(dataRec.argv) && dataRec.argv.length > 0) {
            lines.push(`- wt.argv: ${JSON.stringify(dataRec.argv)}`);
        }
        if (Array.isArray(dataRec.skip) && dataRec.skip.length > 0) {
            lines.push(`- wt.skip: ${JSON.stringify(dataRec.skip)}`);
        }
    }

    if (impact.fails.length > 0) {
        lines.push('');
        lines.push(`### 受影响（须处理，${impact.fails.length}）`);
        for (const f of impact.fails) {
            const bit = f.detail ? ` ${f.detail}` : '';
            lines.push(`- ${f.repo}: ${f.kind}${bit}`);
        }
    }

    if (impact.dirtySkips.length > 0) {
        lines.push('');
        lines.push(`### 勿动（本包范围外，dirty skip ${impact.dirtySkips.length}）`);
        for (const d of impact.dirtySkips) {
            const extra = d.buckets ? ` (${d.buckets})` : '';
            lines.push(`- ${d.repo}: dirty${extra}`);
        }
    }

    const hintKinds = new Set<BulkFailKind>();
    for (const f of impact.fails) {
        hintKinds.add(f.kind);
    }
    if (hintKinds.size > 0 || impact.dirtySkips.length > 0) {
        lines.push('');
        lines.push('### 处置提示');
        for (const kind of hintKinds) {
            lines.push(`- ${kind}: ${FAIL_KIND_HINTS[kind]}`);
        }
        if (impact.dirtySkips.length > 0) {
            lines.push(`- dirty: ${DIRTY_SKIP_HINT}`);
        }
    }

    if (failureDetails.length > 0) {
        lines.push('');
        lines.push('### 详细报错');
        lines.push('```text');
        for (const l of failureDetails) {
            lines.push(l);
        }
        lines.push('```');
    }

    // 已抽出结构化清单时不再整段复述 stdout/stderr；解析不到时才回退贴尾部
    const structured = impact.fails.length > 0 || impact.dirtySkips.length > 0;
    if (!structured) {
        const tailSection = (label: string, tail: string | undefined) => {
            if (!tail || tail.trim() === '') {
                return;
            }
            lines.push('');
            lines.push(`### ${label}（尾部）`);
            lines.push('```text');
            for (const l of tail.replace(/\n+$/, '').split('\n')) {
                lines.push(l);
            }
            lines.push('```');
        };
        tailSection('命令输出 stdout', outputTail);
        tailSection('命令输出 stderr', errorTail);
    } else if (failureDetails.length === 0) {
        lines.push('');
        lines.push('### 证据');
        lines.push('- 完整脚本日志已折叠（与上表重复）；需要时重跑可复制命令查看。');
    }

    const slim = slimEnvelopeData(rawData);
    if (slim !== null && slim !== undefined) {
        let json = JSON.stringify(slim, null, 2);
        if (json !== '{}' && json !== 'null') {
            if (json.length > 4 * 1024) {
                json = `${json.slice(0, 4 * 1024)}\n…（data 截断，重跑命令可复查）`;
            }
            lines.push('');
            lines.push('### 信封字段（已去掉输出尾部，避免与上文重复）');
            lines.push('```json');
            lines.push(json);
            lines.push('```');
        }
    }

    lines.push('');
    lines.push('### 处理要求');
    if (slow) {
        lines.push(
            '- 目标：把该命令压回预算内（不要只让用户再等一次）；先按 prerun/handler 定位，再改并发/缓存/跳过 prerun/分页',
        );
        lines.push(`- 修好后执行：\`${rerun}\`，确认 duration_ms ≤ budget`);
    } else {
        lines.push(`- 先复核再改；修复后执行：\`${rerun}\``);
    }
    lines.push('- 不要 push（commit 留本地）');
    lines.push('- 不要动「勿动」清单与未跟踪本地文件（如私钥/pem/测试草稿）');
    lines.push('- 工具语义参考 ww 仓 docs/ww-wt-reference.md');

    let packet = lines.join('\n');
    if (Buffer.byteLength(packet) > PACKET_MAX_BYTES) {
        packet = `${packet.slice(0, PACKET_MAX_BYTES)}\n…（包超限截断）`;
    }
    return packet;
}

/**
 * 已知本地 agent 探测表（薄适配：.ww-agent.json agent_cmd 显式配置置顶；按 PATH / 桌面 app 探测）。
 * - id = probeCmd，供 default_agent 稳定匹配（勿用展示序号）
 * - opencode / cursor-agent / claude：终端 agent CLI（stdio inherit 交互接管）
 * - opencode CLI：只传短提示 + `--log-level error`，勿把整包灌进命令行/终端
 * - opencode / cursor 客户端：官方 deeplink 预填 composer（等人确认发送——从不自动执行）
 */
const KNOWN_AGENTS: Array<{ id: string; name: string; probeCmd: string; template: string }> = [
    {
        id: 'opencode',
        name: 'opencode（终端）',
        probeCmd: 'opencode',
        // 短提示 + 降日志：整包已落盘，agent 自行读文件；勿 `run '{prompt}'` 刷屏
        template: "opencode --log-level error run '{short_prompt}'",
    },
    {
        id: 'opencode-desktop',
        name: 'opencode（客户端，确认后发送）',
        probeCmd: 'opencode-desktop',
        template: "open '{opencode_deeplink}'",
    },
    {
        id: 'cursor-agent',
        name: 'cursor-agent（终端）',
        probeCmd: 'cursor-agent',
        template: "cursor-agent -p '{prompt}'",
    },
    {
        id: 'cursor',
        name: 'cursor（客户端，确认后发送）',
        probeCmd: 'cursor',
        template: "open '{cursor_deeplink}'",
    },
    { id: 'claude', name: 'claude', probeCmd: 'claude', template: "claude -p '{prompt}'" },
];

/** macOS OpenCode Desktop（`/Applications` 或 `~/Applications`） */
export function isOpenCodeDesktopInstalled(): boolean {
    return (
        existsSync('/Applications/OpenCode.app') ||
        existsSync(join(homedir(), 'Applications', 'OpenCode.app'))
    );
}

/** 默认探测：PATH 上的 CLI；`opencode-desktop` 认本机 OpenCode.app */
export function defaultAgentProbe(cmd: string): boolean {
    if (cmd === 'opencode-desktop') {
        return isOpenCodeDesktopInstalled();
    }
    return spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
}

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
    return `请处理 ww 反馈包：${packetPath}（工作区 ${root}）。先读取该文件——内含可复制重跑命令、受影响/勿动清单、处置提示与处理要求，再按其要求执行；不要 push，不要动未跟踪的本地文件。`;
}

/**
 * Cursor 客户端 deeplink（短提示词版）：text 只装「请读文件」的短提示，
 * 无长度问题（官方上限 10000 编码字符，短提示恒远小于）。
 * @param {string} shortPrompt
 */
export function buildCursorDeeplink(shortPrompt: string): string {
    return `cursor://anysphere.cursor-deeplink/prompt?text=${encodeURIComponent(shortPrompt)}`;
}

/**
 * OpenCode Desktop deeplink：`opencode://new-session?directory=&prompt=`
 * prompt 预填 composer、不自动发送；directory 为工作区绝对路径（缺省则仅 prompt）。
 */
export function buildOpenCodeDeeplink(shortPrompt: string, directory: string | null): string {
    const q = new URLSearchParams();
    if (directory && directory.trim() !== '') {
        q.set('directory', directory);
    }
    q.set('prompt', shortPrompt);
    return `opencode://new-session?${q.toString()}`;
}

export interface AgentOption {
    /** 稳定 id：`agent_cmd` 或 probeCmd（`opencode` / `opencode-desktop` / `cursor-agent` / `cursor` / `claude`） */
    id: string;
    name: string;
    template: string;
    via: 'config' | 'detected';
}

/**
 * 列出全部可用 agent（显式 agent_cmd 置顶 + 探测命中的已知 CLI/桌面，保持表序）；
 * 多个命中时由用户选择，不自动取首个。
 */
export function detectAgentOptions(
    explicit: string | null,
    probe: (cmd: string) => boolean = defaultAgentProbe,
): AgentOption[] {
    const out: AgentOption[] = [];
    if (explicit) {
        out.push({ id: 'agent_cmd', name: 'agent_cmd', template: explicit, via: 'config' });
    }
    for (const a of KNOWN_AGENTS) {
        if (probe(a.probeCmd)) {
            out.push({ id: a.id, name: a.name, template: a.template, via: 'detected' });
        }
    }
    return out;
}

/**
 * 按 default_agent 解析 0-based 下标（优先精确 id，再展示名子串）；未命中 → 0。
 */
export function resolveDefaultAgentIndex(
    options: AgentOption[],
    defaultAgent: string | null,
): number {
    if (!defaultAgent || options.length === 0) {
        return 0;
    }
    const key = defaultAgent.trim().toLowerCase();
    if (key === '') {
        return 0;
    }
    const byId = options.findIndex((o) => o.id.toLowerCase() === key);
    if (byId >= 0) {
        return byId;
    }
    const byName = options.findIndex((o) => o.name.toLowerCase().includes(key));
    if (byName >= 0) {
        return byName;
    }
    return 0;
}

function formatAgentOptionLabel(
    option: AgentOption,
    index: number,
    defaultIdx: number,
    defaultAgent: string | null,
): string {
    const mark = index === defaultIdx && defaultAgent ? '（默认）' : '';
    const via = option.via === 'config' ? '（agent_cmd）' : '';
    return `${option.name}${via}${mark}`;
}

/**
 * 多候选时选一项：TTY 用方向键；否则回退编号输入（测试 / 非 TTY 流）。
 * 返回 0-based 下标；取消 / EOF → null。
 */
async function pickAgentIndex(
    options: AgentOption[],
    defaultIdx: number,
    defaultAgent: string | null,
    input: NodeJS.ReadStream,
    stdout: { write(s: string): boolean; isTTY?: boolean },
    readLine: () => Promise<string | null>,
    closeLineReader: () => void,
): Promise<number | null> {
    stdout.write('可用 agent：\n');
    if (canUseArrowSelect(input)) {
        closeLineReader();
        const items = options.map((o, i) => ({
            label: formatAgentOptionLabel(o, i, defaultIdx, defaultAgent),
        }));
        return selectWithArrows({
            items,
            defaultIndex: defaultIdx,
            stdin: input,
            stdout,
        });
    }
    options.forEach((o, i) => {
        stdout.write(`  ${i + 1}. ${formatAgentOptionLabel(o, i, defaultIdx, defaultAgent)}\n`);
    });
    stdout.write(`选择 [${defaultIdx + 1}]: `);
    const sel = await readLine();
    if (sel == null) {
        return null;
    }
    const trimmed = sel.trim();
    if (trimmed === '') {
        return defaultIdx;
    }
    const idx = Number.parseInt(trimmed, 10);
    if (Number.isInteger(idx) && options[idx - 1]) {
        return idx - 1;
    }
    return defaultIdx;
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
        const workspaceRoot = io.workspaceRoot ?? null;
        const shortPrompt = buildShortPrompt(packetPath, workspaceRoot);
        const cmd = agentTemplate
            .replace(/\{prompt_file\}/g, packetPath)
            .replace(/\{short_prompt\}/g, shortPrompt)
            .replace(/\{cursor_deeplink\}/g, buildCursorDeeplink(shortPrompt))
            .replace(/\{opencode_deeplink\}/g, buildOpenCodeDeeplink(shortPrompt, workspaceRoot))
            .replace(/\{prompt\}/g, packet);
        // 只报 agent 名，勿把短提示/deeplink/整包回显到终端
        const agentLabel = cmd.startsWith('open ')
            ? agentTemplate.includes('opencode_deeplink')
                ? 'opencode'
                : 'cursor'
            : (cmd.split(/\s+/)[0] ?? 'agent');
        out.write(`\n（拉起 ${agentLabel} 处理…）\n`);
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
 * 已确认的反馈包移交（不绑失败信封）：选 agent → 落盘 → handoffPacket。
 * 用于 workbench review 等「人已批准、再拉 OpenCode」路径。
 */
export async function handoffPreparedPacket(
    packet: string,
    io: {
        workspaceRoot: string | null;
        stdout: { write(s: string): boolean };
        stdin?: NodeJS.ReadStream;
        probe?: (cmd: string) => boolean;
        cmdHint?: string;
        /** 非交互：直接用 default_agent / 首个探测到的 agent，不问选 */
        autoPickAgent?: boolean;
        /** 测试可注入；生产默认打开 /dev/tty */
        openTty?: () => NodeJS.ReadStream | null;
    },
): Promise<{ channel: 'agent' | 'clipboard' | 'stdout' }> {
    const cfg = readAgentConfig(io.workspaceRoot ?? process.cwd());
    const options = detectAgentOptions(cfg.agent_cmd, io.probe);
    let template: string | null = null;
    if (options.length === 1 || (options.length > 1 && io.autoPickAgent)) {
        const defaultIdx = resolveDefaultAgentIndex(options, cfg.default_agent);
        template = options[defaultIdx]?.template ?? options[0]?.template ?? null;
    } else if (options.length > 1) {
        const input = resolveAskInput(io.stdin, io.openTty);
        if (!input) {
            io.stdout.write('（跳过 agent 选择：无可用输入）\n');
            const packetPath = writePacketFile(io.workspaceRoot, packet, io.cmdHint ?? 'wb-review');
            return handoffPacket(packet, null, {
                stdout: io.stdout,
                packetPath,
                workspaceRoot: io.workspaceRoot,
            });
        }
        const lineReader = createLineReader(input);
        const defaultIdx = resolveDefaultAgentIndex(options, cfg.default_agent);
        const picked = await pickAgentIndex(
            options,
            defaultIdx,
            cfg.default_agent,
            input,
            io.stdout,
            lineReader.read,
            lineReader.close,
        );
        if (picked == null) {
            io.stdout.write('（跳过 agent 选择：输入结束）\n');
            const packetPath = writePacketFile(io.workspaceRoot, packet, io.cmdHint ?? 'wb-review');
            return handoffPacket(packet, null, {
                stdout: io.stdout,
                packetPath,
                workspaceRoot: io.workspaceRoot,
            });
        }
        template =
            options[picked]?.template ??
            options[defaultIdx]?.template ??
            options[0]?.template ??
            null;
    }
    const packetPath = writePacketFile(io.workspaceRoot, packet, io.cmdHint ?? 'wb-review');
    return handoffPacket(packet, template, {
        stdout: io.stdout,
        packetPath,
        workspaceRoot: io.workspaceRoot,
    });
}

/**
 * finish 钩子：TTY 失败默认移交（不再问 Y/n）。`WW_NO_AGENT_HANDOFF=1` 退出。
 * 多 agent 仍选一次；仅一个直接拉起。Cursor 客户端走 deeplink，提示词只含包路径。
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
        /** 测试可注入；生产默认打开 /dev/tty */
        openTty?: () => NodeJS.ReadStream | null;
        env?: NodeJS.ProcessEnv;
    },
): Promise<void> {
    if (isAgentHandoffDisabled(io.env ?? process.env)) {
        io.stdout.write('（WW_NO_AGENT_HANDOFF：跳过 agent 移交）\n');
        return;
    }
    const warnings = envelope.warnings ?? [];
    const err = envelope.error;
    const slowOnly =
        envelope.meta.exit_code === 0 &&
        hasSlowCommandWarning(envelope) &&
        warnings.every((w) => typeof w === 'string' && w.startsWith(SLOW_COMMAND_PREFIX));
    let reason: string;
    if (envelope.meta.exit_code !== 0) {
        reason = `退出码 ${envelope.meta.exit_code}${err?.code ? `（${err.code}）` : ''}`;
    } else if (slowOnly) {
        const durationMs =
            typeof envelope.meta.duration_ms === 'number' ? envelope.meta.duration_ms : null;
        const budgetMs =
            typeof envelope.meta.slow_warn_ms === 'number' ? envelope.meta.slow_warn_ms : null;
        const d = durationMs != null ? `${(durationMs / 1000).toFixed(1)}s` : '?';
        const b = budgetMs != null ? `${(budgetMs / 1000).toFixed(1)}s` : '?';
        reason = `耗时 ${d} 超过预算 ${b}`;
    } else {
        reason = `${warnings.length} 条 warnings`;
    }
    const askVerb = slowOnly ? '优化' : '处理';
    io.stdout.write(`\n⚠ ${reason}——默认交给 agent ${askVerb}（WW_NO_AGENT_HANDOFF=1 可退出）\n`);
    // agent 选择：多个可用（agent_cmd + 探测命中的 CLI）时列出让用户选；仅一个直接用
    // 默认项来自 .ww-agent.json default_agent（稳定 id）；TTY 方向键，回车取当前高亮
    const cfg = readAgentConfig(io.workspaceRoot ?? process.cwd());
    const options = detectAgentOptions(cfg.agent_cmd, io.probe);
    let template: string | null = null;
    if (options.length === 1) {
        template = options[0].template;
    } else if (options.length > 1) {
        const input = resolveAskInput(io.stdin, io.openTty);
        if (!input) {
            io.stdout.write('（跳过 agent 移交）\n');
            return;
        }
        const lineReader = createLineReader(input);
        const defaultIdx = resolveDefaultAgentIndex(options, cfg.default_agent);
        const picked = await pickAgentIndex(
            options,
            defaultIdx,
            cfg.default_agent,
            input,
            io.stdout,
            lineReader.read,
            lineReader.close,
        );
        if (picked == null) {
            io.stdout.write('（跳过 agent 移交）\n');
            return;
        }
        template =
            options[picked]?.template ??
            options[defaultIdx]?.template ??
            options[0]?.template ??
            null;
    }
    const packet = renderAgentPacket(envelope, io.workspaceRoot);
    const packetPath = writePacketFile(io.workspaceRoot, packet, envelope.meta.command);
    handoffPacket(packet, template, {
        stdout: io.stdout,
        packetPath,
        workspaceRoot: io.workspaceRoot,
    });
}

/** stdin 是否还能继续读（子进程 inherit TTY 退出后常变 ended/destroyed） */
export function isReadableAlive(stream: NodeJS.ReadStream): boolean {
    if (stream.destroyed || stream.readableEnded) {
        return false;
    }
    const state = (stream as NodeJS.ReadStream & { _readableState?: { ended?: boolean } })
        ._readableState;
    if (state?.ended) {
        return false;
    }
    return true;
}

/** 打开控制终端；失败返回 null（无 TTY / 沙箱等）。用 tty.ReadStream 才能 setRawMode / 方向键。 */
export function openDevTty(): NodeJS.ReadStream | null {
    try {
        if (!existsSync('/dev/tty')) {
            return null;
        }
        const fd = openSync('/dev/tty', 'r');
        if (!isatty(fd)) {
            closeSync(fd);
            return null;
        }
        return new TtyReadStream(fd);
    } catch {
        return null;
    }
}

/**
 * 选提问用的输入流：
 * - preferred（或 process.stdin）仍可读 → 用之（测试注入活流时不会碰 /dev/tty）
 * - 已 ended/destroyed → 回退 openTty（生产 = /dev/tty；测试可注入）
 */
export function resolveAskInput(
    preferred: NodeJS.ReadStream | undefined,
    openTty: () => NodeJS.ReadStream | null = openDevTty,
): NodeJS.ReadStream | null {
    const candidate = preferred ?? process.stdin;
    if (isReadableAlive(candidate)) {
        return candidate;
    }
    return openTty();
}

/**
 * 按行排队读输入（一次 chunk 可能带多行答案，如 'y\n1\n'）。
 * 返回 null 表示 EOF / 流不可用（勿当默认 Y）。
 * close：卸掉 data 监听，把 stdin 交给方向键选择（勿当 EOF）。
 */
function createLineReader(stdin: NodeJS.ReadStream): {
    read: () => Promise<string | null>;
    close: () => void;
} {
    if (!isReadableAlive(stdin)) {
        return {
            read: () => Promise.resolve(null),
            close: () => {
                return;
            },
        };
    }
    let buf = '';
    let ended = false;
    let closed = false;
    const waiters: Array<{ resolve: (s: string | null) => void }> = [];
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
    const settleEof = () => {
        ended = true;
        if (buf.length > 0) {
            buf = `${buf}\n`;
            pump();
        }
        while (waiters.length > 0) {
            waiters.shift()?.resolve(null);
        }
    };
    const onData = (c: Buffer | string) => {
        buf += String(c);
        pump();
    };
    stdin.on('data', onData);
    stdin.once('end', settleEof);
    stdin.once('error', settleEof);
    if (typeof stdin.resume === 'function') {
        stdin.resume();
    }
    return {
        read: () =>
            new Promise<string | null>((resolve) => {
                if (closed || (ended && buf.indexOf('\n') < 0)) {
                    resolve(null);
                    return;
                }
                waiters.push({ resolve });
                pump();
            }),
        close: () => {
            if (closed) {
                return;
            }
            closed = true;
            stdin.off('data', onData);
            stdin.off('end', settleEof);
            stdin.off('error', settleEof);
        },
    };
}
// probe
