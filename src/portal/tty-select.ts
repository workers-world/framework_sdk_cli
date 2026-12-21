import { emitKeypressEvents } from 'node:readline';

/** 可 raw-mode 的输入流（process.stdin / tty.ReadStream） */
export type TtySelectStdin = NodeJS.ReadStream & {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
};

export type TtySelectStdout = {
    write(s: string): boolean;
    isTTY?: boolean;
};

export interface TtySelectItem {
    label: string;
}

const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const CLEAR_LINE = '\x1b[2K';

/** stdin 支持 TTY raw mode 时才能用方向键选择 */
export function canUseArrowSelect(stdin: NodeJS.ReadStream | null | undefined): boolean {
    if (!stdin) {
        return false;
    }
    const s = stdin as TtySelectStdin;
    return Boolean(s.isTTY && typeof s.setRawMode === 'function');
}

function stdoutIsTty(stdout: TtySelectStdout): boolean {
    return Boolean(stdout.isTTY);
}

function renderLines(items: TtySelectItem[], cursor: number, hint: string): string[] {
    const lines = items.map((item, i) => {
        const mark = i === cursor ? '❯' : ' ';
        return `  ${mark} ${item.label}`;
    });
    lines.push(hint);
    return lines;
}

function writeBlock(
    stdout: TtySelectStdout,
    lines: string[],
    redraw: boolean,
    prevCount: number,
): void {
    if (redraw && prevCount > 0) {
        stdout.write(`\x1b[${prevCount}A`);
    }
    for (const line of lines) {
        if (redraw) {
            stdout.write(`\r${CLEAR_LINE}${line}\n`);
        } else {
            stdout.write(`${line}\n`);
        }
    }
}

/**
 * TTY 方向键单选：↑↓ 移动，回车确认；Esc / Ctrl+C → null。
 * 调用前须先停掉行读取监听，避免 data 被两边抢。
 */
export async function selectWithArrows(opts: {
    items: TtySelectItem[];
    defaultIndex: number;
    stdin: NodeJS.ReadStream;
    stdout: TtySelectStdout;
    hint?: string;
}): Promise<number | null> {
    const items = opts.items;
    if (items.length === 0) {
        return null;
    }
    const stdin = opts.stdin as TtySelectStdin;
    const stdout = opts.stdout;
    const hint = opts.hint ?? '  ↑↓ 选择，回车确认，Esc 取消';
    let cursor = Math.min(Math.max(opts.defaultIndex, 0), items.length - 1);
    const redraw = stdoutIsTty(stdout);
    const hideCursor = redraw;

    const prevRaw = Boolean(stdin.isRaw);
    if (typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(true);
    }
    if (typeof stdin.resume === 'function') {
        stdin.resume();
    }
    emitKeypressEvents(stdin);
    if (hideCursor) {
        stdout.write(HIDE_CURSOR);
    }

    let painted = 0;
    const paint = (isRedraw: boolean) => {
        const lines = renderLines(items, cursor, hint);
        writeBlock(stdout, lines, isRedraw, painted);
        painted = lines.length;
    };
    paint(false);

    return await new Promise<number | null>((resolve) => {
        let settled = false;
        const finish = (value: number | null) => {
            if (settled) {
                return;
            }
            settled = true;
            stdin.off('keypress', onKey);
            stdin.off('end', onEnd);
            stdin.off('error', onEnd);
            if (typeof stdin.setRawMode === 'function') {
                stdin.setRawMode(prevRaw);
            }
            if (hideCursor) {
                stdout.write(SHOW_CURSOR);
            }
            if (value == null) {
                stdout.write('（已取消）\n');
            } else {
                const chosen = items[value]?.label ?? '';
                stdout.write(`已选：${chosen}\n`);
            }
            resolve(value);
        };
        const onEnd = () => {
            finish(null);
        };
        const onKey = (_str: string, key: { name?: string; ctrl?: boolean } | undefined) => {
            if (!key) {
                return;
            }
            if (key.ctrl && key.name === 'c') {
                finish(null);
                return;
            }
            if (key.name === 'escape') {
                finish(null);
                return;
            }
            if (key.name === 'up') {
                cursor = (cursor - 1 + items.length) % items.length;
                paint(redraw);
                return;
            }
            if (key.name === 'down') {
                cursor = (cursor + 1) % items.length;
                paint(redraw);
                return;
            }
            if (key.name === 'return' || key.name === 'enter') {
                finish(cursor);
            }
        };
        stdin.on('keypress', onKey);
        stdin.once('end', onEnd);
        stdin.once('error', onEnd);
    });
}
