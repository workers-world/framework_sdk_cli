import { hasJsonFlag, parseNamedArgs } from '../argv/index.js';
import {
    checksHaveFailure,
    discoverIssueChecks,
    formatDoctorHuman,
    runChecks,
    summarizeDoctorFailure,
} from '../check/index.js';
import { passiveNotify } from '../check/passive.js';
import {
    EXIT,
    errorEnvelope,
    okEnvelope,
    type ProcessEnvelope,
    writeEnvelope,
} from '../envelope/index.js';
import { ensureDotEnvLoaded } from '../http/index.js';
import { DEFAULT_SEARCH_LIMIT, searchTools } from '../search/index.js';
import { resolveWorkspaceRoot, workspaceExtraRootStarts } from '../workspace/index.js';
import { promptAndHandoff, shouldPromptAgent } from './agent-packet.js';
import { buildCommandHelp, commandSchema } from './command-meta.js';
import { getPortalChecks } from './discover-registry.js';
import { getExtraChecks, getPortalHooks, getPortalUpdateHandler } from './hooks.js';
import {
    clearRegisteredTools,
    getRegisteredTool,
    listRegisteredTools,
    registerTool,
} from './registry.js';
import { reservedToolsForList } from './reserved-meta.js';
import { applySlowWarn, type SlowWarnTiming } from './slow-warn.js';
import type { PortalContext } from './types.js';
import { isPortalVersionArgv, runPortalVersionCommand } from './version-info.js';

export { clearRegisteredTools, listRegisteredTools, registerTool };

function agentNotice(): string {
    return 'Agent: write ops need --confirm after user approval; prefer --json; never put tokens in argv.';
}

function discoveryBanner(): string {
    return 'Discover: ww search "<intent>" [--limit N] [--json] → ww list --json → ww help <tool> (one help; avoid chaining --help on subcommands).';
}

function helpText(toolId?: string): string {
    const lines = [
        agentNotice(),
        discoveryBanner(),
        '',
        'Usage:',
        '  ww version [--json]  (aliases: ww --version, ww -v)',
        '  ww list [--json]',
        '  ww help [tool]',
        '  ww search "<query>" [--limit N] [--json]',
        '  ww schema <tool> <command> [--json]',
        '  ww <tool> <command> …',
        '',
    ];
    if (toolId) {
        const tool = getRegisteredTool(toolId);
        if (!tool) {
            lines.push(`Unknown tool: ${toolId}`);
            lines.push(
                'Registered:',
                ...listRegisteredTools().map((t) => `  ${t.id}  ${t.summary}`),
            );
            return lines.join('\n');
        }
        lines.push(`${tool.id} — ${tool.title}`, tool.summary);
        if (tool.detail) {
            // 二级披露：token env / 写闸等细节只出现在这里，顶层 Tools 不印
            lines.push(tool.detail);
        }
        lines.push('', 'Commands:');
        for (const c of tool.commands) {
            const flag = c.mutating ? '  [--confirm]' : '';
            lines.push(`  ww ${tool.id} ${c.name}${flag}  ${c.summary}`);
        }
        return lines.join('\n');
    }
    lines.push('Tools:');
    for (const t of listRegisteredTools()) {
        lines.push(`  ${t.id.padEnd(12)} ${t.summary}`);
    }
    if (listRegisteredTools().length === 0) {
        lines.push('  (none registered)');
    }
    return lines.join('\n');
}

function nearestToolIds(input: string, limit = 5): string[] {
    const q = input.toLowerCase();
    return listRegisteredTools()
        .map((t) => ({
            id: t.id,
            score:
                (t.id.includes(q) ? 3 : 0) +
                (t.title.toLowerCase().includes(q) ? 2 : 0) +
                (t.summary.toLowerCase().includes(q) ? 1 : 0) +
                // summary 渐进披露瘦身后，命令级打分保住 did-you-mean 召回
                (t.commands.some((c) => c.name.includes(q) || c.summary.toLowerCase().includes(q))
                    ? 1
                    : 0),
        }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((x) => x.id);
}

export interface RunPortalOptions {
    portal?: string;
    argv?: string[];
    stdout?: NodeJS.WritableStream;
    stderr?: NodeJS.WritableStream;
    /** 若 true，不 process.exit（测试用） */
    noExit?: boolean;
    /** 覆盖 process.env（测试用；未传则沿用 process.env，生产 CI 跳过 banner 不变） */
    env?: NodeJS.ProcessEnv;
}

async function finish(
    result: ProcessEnvelope,
    opts: RunPortalOptions,
    json: boolean,
    timing: SlowWarnTiming,
): Promise<ProcessEnvelope> {
    const annotated = applySlowWarn(result, {
        timing,
        env: opts.env ?? process.env,
    });
    // 等待写排空后再 exit：大信封经管道时同步 process.exit 可能截断尾部输出
    await writeEnvelope(annotated, {
        json,
        stdout: opts.stdout,
        stderr: opts.stderr,
    });
    // agent 移交：交互 TTY + 非成功时默认 handoff；WW_NO_AGENT_HANDOFF=1 / --json / 非 TTY 静默
    const out = opts.stdout ?? process.stdout;
    const interactive = !json && (out as NodeJS.WriteStream & { isTTY?: boolean }).isTTY;
    if (!opts.noExit && interactive && shouldPromptAgent(annotated)) {
        let workspaceRoot: string | null = null;
        try {
            workspaceRoot =
                resolveWorkspaceRoot({ extraStarts: workspaceExtraRootStarts() }) || null;
        } catch {
            workspaceRoot = null;
        }
        await promptAndHandoff(annotated, { workspaceRoot, stdout: out });
    }
    if (!opts.noExit) {
        process.exit(annotated.meta.exit_code);
    }
    return annotated;
}

/** handler 运行时兜底：任何抛错（含 SkipFileParseError 等未捕获路径）转 HANDLER_CRASH 信封，不裸崩。
 *  只构造信封不落盘；由调用点统一 finish 写出，避免写两次。 */
async function safeHandler(
    command: string,
    run: () => Promise<ProcessEnvelope> | ProcessEnvelope,
): Promise<ProcessEnvelope> {
    try {
        return await run();
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const details =
            e instanceof Error
                ? {
                      name: e.name,
                      stack: typeof e.stack === 'string' ? e.stack.slice(0, 2000) : undefined,
                  }
                : { thrown: String(e) };
        return errorEnvelope(command, EXIT.UNKNOWN, {
            code: 'HANDLER_CRASH',
            message: `handler crashed: ${message}`,
            details,
        });
    }
}

/**
 * 第一个位置参数在 argv 中的下标（与 parseNamedArgs 的扫描规则一致：跳过 flags、具名参数及其值）。
 * 重复 token 时 `argv.indexOf(head) + 1` 会切错位置（如具名参数值与 head 同名），故显式扫描。
 */
function firstPositionalIndex(argv: string[]): number {
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') {
            // `--` 之后全是位置参数（parseNamedArgs 同语义）
            return i + 1 < argv.length ? i + 1 : argv.length;
        }
        if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            if (eq > 2) {
                continue;
            }
            const next = argv[i + 1];
            if (next != null && !next.startsWith('-')) {
                i++; // 具名参数值，跳过
            }
            continue;
        }
        if (a.startsWith('-') && a.length === 2) {
            continue;
        }
        return i;
    }
    return argv.length;
}

/**
 * 门户入口：ww list / help / search / <tool> <cmd>。
 * 非 TTY 或 --json：只打进程信封到 stdout。
 */
function commandSideEffects(c: { mutating?: boolean; sideEffects?: string }): string {
    if (c.sideEffects) {
        return c.sideEffects;
    }
    return c.mutating ? 'remote' : 'none';
}

function allDoctorChecks(): import('../check/types.js').SelfCheck[] {
    return [...getPortalChecks(), ...getExtraChecks(), ...discoverIssueChecks()];
}

export async function runPortal(opts: RunPortalOptions = {}): Promise<ProcessEnvelope> {
    ensureDotEnvLoaded();
    const portal = opts.portal ?? 'ww';
    const argv = opts.argv ?? process.argv.slice(2);
    const stdoutStream = opts.stdout ?? process.stdout;
    const stderrStream = opts.stderr ?? process.stderr;
    const json =
        hasJsonFlag(argv) || !(stdoutStream as NodeJS.WriteStream & { isTTY?: boolean }).isTTY;
    const { positional } = parseNamedArgs(argv);
    const ctx: PortalContext = {
        json,
        portal,
        stdout: opts.stdout,
        stderr: opts.stderr,
    };

    const t0 = Date.now();
    // prerun（catalog 刷新等）与被动自检同跑：有 prerun 不再顶替 passiveNotify
    const env = opts.env ?? process.env;
    const prerun = getPortalHooks().prerun;
    if (prerun) {
        await prerun({ argv, portal });
    }
    await passiveNotify({
        argv,
        checks: allDoctorChecks(),
        ctx: { env, json, portalRoot: undefined },
        stdout: stdoutStream,
        stderr: stderrStream,
        env,
    });
    const t1 = Date.now();
    const timedFinish = (result: ProcessEnvelope): Promise<ProcessEnvelope> => {
        const now = Date.now();
        return finish(result, opts, json, {
            durationMs: now - t0,
            prerunMs: t1 - t0,
            handlerMs: now - t1,
        });
    };

    const head = positional[0];

    if (isPortalVersionArgv(argv) || isPortalVersionArgv(positional)) {
        const result = await runPortalVersionCommand(portal, ctx);
        return timedFinish(result);
    }

    if (!head || head === 'help' || head === '--help' || head === '-h') {
        const toolId = head === 'help' ? positional[1] : undefined;
        const text = helpText(toolId);
        if (!json) {
            (opts.stderr ?? process.stderr).write(`${text}\n`);
            const result = okEnvelope(`${portal} help`, { help: text });
            if (!opts.noExit) {
                process.exit(EXIT.OK);
            }
            return result;
        }
        return timedFinish(okEnvelope(`${portal} help`, { help: text }));
    }

    if (head === 'list') {
        const tools = listRegisteredTools().map((t) => ({
            id: t.id,
            title: t.title,
            summary: t.summary,
            ...(t.detail ? { detail: t.detail } : {}),
            commands: t.commands.map((c) => {
                const se = commandSideEffects(c);
                const mutating = se !== 'none';
                return {
                    name: c.name,
                    summary: c.summary,
                    sideEffects: se,
                    mutating,
                    confirmRequired: c.confirmRequired ?? mutating,
                    ...(c.confirmFlag ? { confirmFlag: c.confirmFlag } : {}),
                    ...(c.usage ? { usage: c.usage } : {}),
                    ...(c.flags?.length ? { flags: c.flags } : {}),
                };
            }),
        }));
        return timedFinish(
            okEnvelope(`${portal} list`, {
                tools,
                reserved: reservedToolsForList(),
            }),
        );
    }

    if (head === 'doctor') {
        const tail = argv.slice(firstPositionalIndex(argv) + 1);
        const tailParsed = parseNamedArgs(tail);
        if (tailParsed.flags.has('list-checks')) {
            const ids = allDoctorChecks().map((c) => c.id);
            return timedFinish(okEnvelope(`${portal} doctor`, { checks: ids }));
        }
        const filterIds = tailParsed.positional.length > 0 ? tailParsed.positional : undefined;
        const items = await runChecks(
            allDoctorChecks(),
            {
                env: process.env,
                json,
            },
            { ids: filterIds },
        );
        const fail = checksHaveFailure(items);
        const exitCode = fail ? EXIT.DOCTOR : EXIT.OK;
        if (!json) {
            formatDoctorHuman(items, stderrStream, json);
        }
        const env = fail
            ? errorEnvelope(
                  `${portal} doctor`,
                  exitCode,
                  {
                      code: 'DOCTOR_FAILED',
                      message: summarizeDoctorFailure(items),
                      details: {
                          fails: items.filter((c) => c.status === 'fail'),
                      },
                  },
                  { data: { checks: items } },
              )
            : okEnvelope(`${portal} doctor`, { checks: items });
        return timedFinish(env);
    }

    if (head === 'update') {
        const handler = getPortalUpdateHandler();
        if (!handler) {
            return timedFinish(
                errorEnvelope(`${portal} update`, EXIT.USAGE, {
                    code: 'UPDATE_NOT_CONFIGURED',
                    message:
                        'portal update handler not registered; use ww update via bin bootstrap',
                }),
            );
        }
        const tail = argv.slice(firstPositionalIndex(argv) + 1);
        const result = await safeHandler(`${portal} update`, () => handler(tail, ctx));
        return timedFinish(result);
    }

    if (head === 'schema') {
        const toolId = positional[1];
        const cmdName = positional[2];
        if (!toolId || !cmdName) {
            return timedFinish(
                errorEnvelope(`${portal} schema`, EXIT.USAGE, {
                    code: 'USAGE',
                    message: `usage: ${portal} schema <tool> <command> [--json]`,
                }),
            );
        }
        const schemaTool = getRegisteredTool(toolId);
        if (!schemaTool) {
            return timedFinish(
                errorEnvelope(`${portal} schema`, EXIT.USAGE, {
                    code: 'UNKNOWN_TOOL',
                    message: `unknown tool "${toolId}"`,
                }),
            );
        }
        const schemaCmd = schemaTool.commands.find((c) => c.name === cmdName);
        if (!schemaCmd) {
            return timedFinish(
                errorEnvelope(`${portal} schema`, EXIT.USAGE, {
                    code: 'UNKNOWN_COMMAND',
                    message: `unknown command "${cmdName}"`,
                }),
            );
        }
        return timedFinish(
            okEnvelope(
                `${portal} schema ${toolId} ${cmdName}`,
                commandSchema(schemaTool, schemaCmd),
            ),
        );
    }

    if (head === 'search') {
        const searchTail = argv.slice(firstPositionalIndex(argv) + 1);
        const parsed = parseNamedArgs(searchTail);
        const query = parsed.positional.join(' ').trim();
        const limitRaw = parsed.named.limit;
        let limit = DEFAULT_SEARCH_LIMIT;
        if (limitRaw != null && limitRaw !== '') {
            const n = Number.parseInt(limitRaw, 10);
            if (!Number.isFinite(n) || n < 1) {
                return timedFinish(
                    errorEnvelope(`${portal} search`, EXIT.USAGE, {
                        code: 'USAGE',
                        message: 'usage: ww search "<query>" [--limit N]',
                    }),
                );
            }
            limit = n;
        }
        if (!query) {
            return timedFinish(
                errorEnvelope(`${portal} search`, EXIT.USAGE, {
                    code: 'USAGE',
                    message: 'usage: ww search "<query>" [--limit N]',
                }),
            );
        }
        const matches = searchTools(query, listRegisteredTools(), limit, portal);
        return timedFinish(okEnvelope(`${portal} search`, { query, limit, matches }));
    }

    if (head === 'install' || head === 'uninstall') {
        return timedFinish(
            errorEnvelope(`${portal} ${head}`, EXIT.USAGE, {
                code: 'USE_BIN_INSTALL',
                message: `use the portal bin script: ww ${head} (symlink to ~/.local/bin/ww)`,
            }),
        );
    }

    const tool = getRegisteredTool(head);
    if (!tool) {
        const near = nearestToolIds(head);
        return timedFinish(
            errorEnvelope(
                `${portal}`,
                EXIT.USAGE,
                {
                    code: 'UNKNOWN_TOOL',
                    message: `unknown tool "${head}"${near.length ? `; did you mean: ${near.join(', ')}` : ''}`,
                },
                { data: { nearest: near } },
            ),
        );
    }

    const toolTail = argv.slice(firstPositionalIndex(argv) + 1);
    const toolParsed = parseNamedArgs(toolTail);
    const tCmd = toolParsed.positional[0];
    const toolHelpFlag =
        toolTail.some((a) => a === '--help' || a === '-h') ||
        toolParsed.flags.has('help') ||
        toolParsed.flags.has('h');

    const toolHelpCmd = tool.commands.find((c) => c.name === 'help');
    const toolHelpDelegates = Boolean(tool.delegateToolHelpToHelpCommand && toolHelpCmd);

    const finishGenericToolHelp = async (): Promise<ProcessEnvelope> => {
        const text = helpText(tool.id);
        if (!json) {
            (opts.stderr ?? process.stderr).write(`${text}\n`);
            const result = okEnvelope(`${portal} help ${tool.id}`, { help: text });
            if (!opts.noExit) {
                process.exit(EXIT.OK);
            }
            return result;
        }
        return timedFinish(okEnvelope(`${portal} help ${tool.id}`, { help: text }));
    };

    if (toolHelpFlag && !tCmd && toolHelpDelegates && toolHelpCmd) {
        const result = await safeHandler(`${portal} help ${tool.id}`, () =>
            toolHelpCmd.handler([], { ...ctx, toolId: tool.id }),
        );
        return timedFinish(result);
    }

    if (!tCmd) {
        if (tool.defaultHandler && !toolHelpFlag) {
            const defaultHandler = tool.defaultHandler; // 闭包内收窄
            const result = await safeHandler(`${portal} ${tool.id}`, () =>
                defaultHandler(toolTail, { ...ctx, toolId: tool.id }),
            );
            return timedFinish(result);
        }
        return finishGenericToolHelp();
    }

    if (tCmd === 'help' || tCmd === '--help' || tCmd === '-h') {
        if (toolHelpDelegates && toolHelpCmd) {
            const helpArgs = tCmd === 'help' ? toolParsed.positional.slice(1) : [];
            const result = await safeHandler(`${portal} help ${tool.id}`, () =>
                toolHelpCmd.handler(helpArgs, { ...ctx, toolId: tool.id }),
            );
            return timedFinish(result);
        }
        return finishGenericToolHelp();
    }

    const cmd = tool.commands.find((c) => c.name === tCmd);
    if (!cmd) {
        const names = tool.commands.map((c) => c.name);
        return timedFinish(
            errorEnvelope(
                `${portal} ${tool.id}`,
                EXIT.USAGE,
                {
                    code: 'UNKNOWN_COMMAND',
                    message: `unknown command "${tCmd}"; try: ${names.join(', ')}`,
                },
                { data: { commands: names } },
            ),
        );
    }

    // tCmd = toolParsed.positional[0]，按下标切（toolTail.indexOf(tCmd) 在具名值与命令同名时会切错）
    const cmdIdx = firstPositionalIndex(toolTail);
    const rest = cmdIdx < toolTail.length ? toolTail.slice(cmdIdx + 1) : [];
    const restParsed = parseNamedArgs(rest);
    const cmdHelpFlag =
        rest.some((a) => a === '--help' || a === '-h') ||
        restParsed.flags.has('help') ||
        restParsed.flags.has('h');

    if (cmdHelpFlag) {
        if (tool.delegateCommandHelpToHandler) {
            const result = await safeHandler(`${portal} help ${tool.id} ${cmd.name}`, () =>
                cmd.handler(rest, { ...ctx, toolId: tool.id }),
            );
            return timedFinish(result);
        }
        const { help, flags } = buildCommandHelp(portal, tool, cmd);
        const payload = { help, flags, ...commandSchema(tool, cmd) };
        if (!json) {
            (opts.stderr ?? process.stderr).write(`${help}\n`);
            const result = okEnvelope(`${portal} help ${tool.id} ${cmd.name}`, payload);
            if (!opts.noExit) {
                process.exit(EXIT.OK);
            }
            return result;
        }
        return timedFinish(okEnvelope(`${portal} help ${tool.id} ${cmd.name}`, payload));
    }

    const result = await safeHandler(`${portal} ${tool.id} ${cmd.name}`, () =>
        cmd.handler(rest, { ...ctx, toolId: tool.id }),
    );
    return timedFinish(result);
}
