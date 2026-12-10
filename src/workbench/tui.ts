import { createInterface } from 'node:readline';
import { handoffPreparedPacket } from '../portal/agent-packet.js';
import {
    listQueued,
    loadReviewInbox,
    markDoneAndAdvanceCursor,
    saveReviewInbox,
    setItemStatus,
} from './inbox.js';
import { buildReviewPacket } from './review-packet.js';
import {
    buildVisibleRows,
    groupByRepo,
    repoSelectionState,
    resolveBatch,
    type TuiRow,
    toggleRowSelection,
} from './tui-model.js';
import type { ReviewInboxItem } from './types.js';

function setTitle(n: number, selected: number): void {
    if (!process.stdout.isTTY) {
        return;
    }
    const sel = selected > 0 ? ` · ${selected} sel` : '';
    process.stdout.write(`\x1b]0;ww wb · ${n} queued${sel}\x07`);
}

function bell(): void {
    if (process.stdout.isTTY) {
        process.stdout.write('\x07');
    }
}

function checkMark(state: 'none' | 'some' | 'all' | boolean): string {
    if (state === true || state === 'all') {
        return '[x]';
    }
    if (state === 'some') {
        return '[-]';
    }
    return '[ ]';
}

function render(opts: {
    items: ReviewInboxItem[];
    rows: TuiRow[];
    cursor: number;
    expanded: ReadonlySet<string>;
    selected: ReadonlySet<string>;
}): void {
    const { items, rows, cursor, expanded, selected } = opts;
    const groups = groupByRepo(items);
    process.stdout.write('\x1b[2J\x1b[H');
    process.stdout.write(
        `ww wb inbox — ${items.length} queued · ${groups.length} repo · ${selected.size} selected\n`,
    );
    process.stdout.write(
        `j/k move  space select  enter expand  r review  d dismiss  c clear-sel  q quit\n`,
    );
    process.stdout.write(`${'─'.repeat(72)}\n`);
    if (rows.length === 0) {
        process.stdout.write('(empty — daemon will fill this when new commits appear)\n');
        return;
    }
    rows.forEach((row, i) => {
        const focus = i === cursor ? '>' : ' ';
        if (row.kind === 'repo') {
            const open = expanded.has(row.repoLabel) ? '▼' : '▶';
            const mark = checkMark(repoSelectionState(row.itemIds, selected));
            const stats = `+${row.additions}/-${row.deletions}`;
            const label = row.repoLabel === '.' ? 'meta-root' : row.repoLabel;
            process.stdout.write(
                `${focus} ${open} ${mark} ${label.padEnd(22).slice(0, 22)}  ${String(row.count).padStart(3)}  ${stats}\n`,
            );
            return;
        }
        const mark = checkMark(selected.has(row.item.id));
        const stats = `+${row.item.additions ?? 0}/-${row.item.deletions ?? 0}`;
        process.stdout.write(
            `${focus}     ${mark} ${row.item.shortSha}  ${stats.padEnd(10)} ${row.item.subject.slice(0, 42)}\n`,
        );
    });
}

export interface RunTuiOptions {
    workspaceRoot: string | null;
    home?: string;
    /** Called when user confirms review; default uses handoffPreparedPacket */
    onReview?: (items: ReviewInboxItem[]) => Promise<void>;
}

/**
 * Progressive-disclosure inbox TUI: repo counts first, expand for commits,
 * multi-select by repo or commit. Closing the window detaches; daemon keeps running.
 */
export async function runWorkbenchTui(opts: RunTuiOptions): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error('ww wb tui requires a TTY (use ww wb inbox --json instead)');
    }

    let prevCount = -1;
    let cursor = 0;
    let items = listQueued(loadReviewInbox(opts.home));
    let expanded = new Set<string>();
    let selected = new Set<string>();

    const rowsOf = () => buildVisibleRows(groupByRepo(items), expanded);

    const paint = () => {
        const rows = rowsOf();
        if (cursor >= rows.length) {
            cursor = Math.max(0, rows.length - 1);
        }
        setTitle(items.length, selected.size);
        render({ items, rows, cursor, expanded, selected });
    };

    setTitle(items.length, 0);
    if (items.length > 0) {
        bell();
    }
    prevCount = items.length;
    paint();

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    if (typeof process.stdin.setRawMode === 'function') {
        process.stdin.setRawMode(true);
    }
    process.stdin.resume();

    const refresh = () => {
        items = listQueued(loadReviewInbox(opts.home));
        const validIds = new Set(items.map((i) => i.id));
        selected = new Set([...selected].filter((id) => validIds.has(id)));
        const labels = new Set(items.map((i) => i.repoLabel));
        expanded = new Set([...expanded].filter((l) => labels.has(l)));
        if (prevCount === 0 && items.length > 0) {
            bell();
        }
        prevCount = items.length;
        paint();
    };

    const poll = setInterval(refresh, 5000);

    const withLineMode = async <T>(fn: () => Promise<T>): Promise<T> => {
        if (typeof process.stdin.setRawMode === 'function') {
            process.stdin.setRawMode(false);
        }
        try {
            return await fn();
        } finally {
            if (typeof process.stdin.setRawMode === 'function') {
                process.stdin.setRawMode(true);
            }
        }
    };

    const cleanup = () => {
        clearInterval(poll);
        if (typeof process.stdin.setRawMode === 'function') {
            process.stdin.setRawMode(false);
        }
        rl.close();
        process.stdout.write('\n');
    };

    await new Promise<void>((resolve) => {
        let busy = false;
        const onData = async (buf: Buffer) => {
            if (busy) {
                return;
            }
            const key = buf.toString('utf8');
            const rows = rowsOf();
            const row = rows[cursor];

            if (key === '\u0003' || key === 'q') {
                process.stdin.off('data', onData);
                cleanup();
                resolve();
                return;
            }
            if (key === 'j' || key === '\u001b[B') {
                cursor = Math.min(rows.length - 1, cursor + 1);
                paint();
                return;
            }
            if (key === 'k' || key === '\u001b[A') {
                cursor = Math.max(0, cursor - 1);
                paint();
                return;
            }
            if (key === 'c') {
                selected = new Set();
                paint();
                return;
            }
            if (key === ' ' && row) {
                selected = toggleRowSelection(selected, row);
                paint();
                return;
            }
            if ((key === '\r' || key === '\n') && row?.kind === 'repo') {
                const next = new Set(expanded);
                if (next.has(row.repoLabel)) {
                    next.delete(row.repoLabel);
                } else {
                    next.add(row.repoLabel);
                }
                expanded = next;
                paint();
                return;
            }
            if ((key === '\r' || key === '\n') && row?.kind === 'commit') {
                // collapse parent when enter on commit
                const next = new Set(expanded);
                next.delete(row.repoLabel);
                expanded = next;
                // move cursor back to that repo row
                const again = rowsOf();
                const idx = again.findIndex(
                    (r) => r.kind === 'repo' && r.repoLabel === row.repoLabel,
                );
                if (idx >= 0) {
                    cursor = idx;
                }
                paint();
                return;
            }
            if (key === 'd') {
                const batch = resolveBatch(items, selected, row);
                if (batch.length === 0) {
                    return;
                }
                busy = true;
                try {
                    await withLineMode(async () => {
                        process.stdout.write(`\ndismiss ${batch.length} item(s), reason: `);
                        const reason = await new Promise<string>((res) => {
                            rl.question('', (ans) => res(ans));
                        });
                        if (!reason.trim()) {
                            return;
                        }
                        const store = loadReviewInbox(opts.home);
                        for (const item of batch) {
                            setItemStatus(store, item.id, 'dismissed', {
                                dismissReason: reason.trim(),
                            });
                        }
                        saveReviewInbox(store, opts.home);
                        selected = new Set();
                    });
                    refresh();
                } finally {
                    busy = false;
                }
                return;
            }
            if (key === 'r') {
                const batch = resolveBatch(items, selected, row);
                if (batch.length === 0) {
                    return;
                }
                busy = true;
                try {
                    await withLineMode(async () => {
                        process.stdout.write(`\nReview ${batch.length} commit(s)? [y/N] `);
                        const ans = await new Promise<string>((res) => {
                            rl.question('', (a) => res(a));
                        });
                        if (!/^y(es)?$/i.test(ans.trim())) {
                            return;
                        }
                        if (opts.onReview) {
                            await opts.onReview(batch);
                        } else {
                            const packet = buildReviewPacket(batch, opts.workspaceRoot);
                            await handoffPreparedPacket(packet, {
                                workspaceRoot: opts.workspaceRoot,
                                stdout: process.stdout,
                                cmdHint: 'wb review',
                                autoPickAgent: true,
                            });
                        }
                        const after = loadReviewInbox(opts.home);
                        markDoneAndAdvanceCursor(after, batch);
                        saveReviewInbox(after, opts.home);
                        selected = new Set();
                    });
                    refresh();
                } finally {
                    busy = false;
                }
            }
        };
        process.stdin.on('data', onData);
    });
}
