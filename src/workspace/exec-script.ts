import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { colorizeLogLine, shouldColorStream } from '../cli/color.js';
import type { WorkspaceTool } from './catalog.js';
import { healWorkspaceJunk } from './dirty-classify.js';
import { applySkipArgs } from './skip-apply.js';

export interface RunToolResult {
    exitCode: number;
    argv: string[];
    skip: string[];
    scriptPath: string;
    signal?: string;
    spawnError?: string;
    /** 脚本 stdout 尾部（passthrough 工具的有用输出在文本流里；供 agent 反馈包使用） */
    outputTail?: string;
    /** 脚本 stderr 尾部 */
    errorTail?: string;
}

/** 输出尾部捕获上限（每路）；passthrough 脚本的关键输出走文本流，信封必须带上 */
const OUTPUT_TAIL_LIMIT = 8 * 1024;

function createTail(): {
    push: (chunk: string) => void;
    readonly value: string | undefined;
} {
    let buf = '';
    return {
        push(chunk: string) {
            buf = `${buf}${chunk}`;
            if (buf.length > OUTPUT_TAIL_LIMIT) {
                buf = buf.slice(buf.length - OUTPUT_TAIL_LIMIT);
            }
        },
        get value(): string | undefined {
            return buf.length > 0 ? buf : undefined;
        },
    };
}

function createLineWriter(
    stream: NodeJS.WritableStream,
    color: boolean,
    flushPartials: boolean,
): {
    write: (chunk: string) => void;
    flush: () => void;
} {
    let pending = '';
    return {
        write(chunk: string) {
            pending += chunk;
            if (flushPartials) {
                const lastNl = pending.lastIndexOf('\n');
                if (lastNl >= 0) {
                    const block = pending.slice(0, lastNl + 1);
                    pending = pending.slice(lastNl + 1);
                    for (const line of block.split('\n')) {
                        if (line.length === 0) {
                            continue;
                        }
                        stream.write(`${colorizeLogLine(line, color)}\n`);
                    }
                }
                if (pending.length > 0) {
                    stream.write(pending);
                    pending = '';
                }
                return;
            }
            const parts = pending.split('\n');
            pending = parts.pop() ?? '';
            for (const line of parts) {
                stream.write(`${colorizeLogLine(line, color)}\n`);
            }
        },
        flush() {
            if (pending.length > 0) {
                stream.write(flushPartials ? pending : colorizeLogLine(pending, color));
                pending = '';
            }
        },
    };
}

export async function runWorkspaceTool(
    tool: WorkspaceTool,
    args: string[],
    workspaceRoot: string,
    opts: {
        json: boolean;
        io?: { stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream };
    },
): Promise<RunToolResult> {
    const scriptPath = join(workspaceRoot, tool.script);
    if (!existsSync(scriptPath)) {
        return {
            exitCode: 1,
            argv: args,
            skip: [],
            scriptPath,
        };
    }

    const jsonMode = opts.json;
    const interactive = !jsonMode && Boolean(process.stdin.isTTY);
    const portalStdout = opts.io?.stdout ?? process.stdout;
    const portalStderr = opts.io?.stderr ?? process.stderr;

    const scriptOutStream = jsonMode ? portalStderr : portalStdout;
    const scriptErrStream = portalStderr;

    const applied = applySkipArgs(
        workspaceRoot,
        tool,
        args,
        (line) => {
            const color = shouldColorStream(scriptErrStream, { json: jsonMode });
            scriptErrStream.write(`${colorizeLogLine(line, color)}\n`);
        },
        (line) => {
            const color = shouldColorStream(scriptErrStream, { json: jsonMode });
            scriptErrStream.write(`${colorizeLogLine(line, color)}\n`);
        },
    );
    const runArgs = applied.args;

    // pull/push 先点渲 untracked junk，再交给 bash；--no-heal 跳过（bash 也不过滤 junk）
    if ((tool.id === 'pull' || tool.id === 'push') && !runArgs.includes('--no-heal')) {
        const dryRun = runArgs.includes('--dry-run');
        const colorErrHeal = shouldColorStream(scriptErrStream, { json: jsonMode });
        healWorkspaceJunk(workspaceRoot, {
            dryRun,
            write: (line) => {
                scriptErrStream.write(`${colorizeLogLine(line, colorErrHeal)}\n`);
            },
        });
    }

    const env = { ...process.env };
    if (jsonMode) {
        env.NO_COLOR = '1';
    }

    const isNode = tool.script.endsWith('.mjs') || tool.script.endsWith('.js');
    const isShell = tool.script.endsWith('.sh');
    let cmd: string;
    let cmdArgs: string[];
    if (isNode) {
        cmd = process.execPath;
        cmdArgs = [scriptPath, ...runArgs];
    } else if (isShell) {
        cmd = 'bash';
        cmdArgs = [scriptPath, ...runArgs];
    } else {
        cmd = scriptPath;
        cmdArgs = runArgs;
    }

    const colorOut = shouldColorStream(scriptOutStream, { json: jsonMode });
    const colorErr = shouldColorStream(scriptErrStream, { json: jsonMode });
    const flushPartials = interactive;
    // Node 子进程 inherit 同一 TTY stdin 会在退出时关掉父 process.stdin（提问闪退）。
    // bash 仍可 inherit，供 remote 等 read -p；Node 脚本（bump-sdk 等）不读 stdin。
    const childStdin = interactive && isShell ? 'inherit' : 'ignore';

    return new Promise((resolve) => {
        const outWriter = createLineWriter(scriptOutStream, colorOut, flushPartials);
        const errWriter = createLineWriter(scriptErrStream, colorErr, flushPartials);
        const outTail = createTail();
        const errTail = createTail();
        const child = spawn(cmd, cmdArgs, {
            cwd: workspaceRoot,
            env,
            stdio: [childStdin, 'pipe', 'pipe'],
            shell: false,
        });
        // 用 utf8 解码整个流：按 chunk toString('utf8') 会在 chunk 边界截断多字节字符（如中文）
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (c: string) => {
            outTail.push(c);
            outWriter.write(c);
        });
        child.stderr.on('data', (c: string) => {
            errTail.push(c);
            errWriter.write(c);
        });
        child.on('error', (spawnErr) => {
            resolve({
                exitCode: 127,
                argv: runArgs,
                skip: applied.skip,
                scriptPath,
                spawnError: spawnErr.message,
            });
        });
        child.on('close', (code, signal) => {
            outWriter.flush();
            errWriter.flush();
            resolve({
                exitCode: signal ? 1 : (code ?? 1),
                argv: runArgs,
                skip: applied.skip,
                scriptPath,
                ...(outTail.value ? { outputTail: outTail.value } : {}),
                ...(errTail.value ? { errorTail: errTail.value } : {}),
                ...(signal ? { signal } : {}),
            });
        });
    });
}
