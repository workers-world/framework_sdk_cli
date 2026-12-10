import { createInterface } from 'node:readline';
import { handoffPreparedPacket } from '../portal/agent-packet.js';
import {
    listQueued,
    loadReviewInbox,
    markApproved,
    markDoneAndAdvanceCursor,
    saveReviewInbox,
    setItemStatus,
} from './inbox.js';
import { buildReviewPacket } from './review-packet.js';
import type { ReviewInboxItem } from './types.js';

function setTitle(n: number): void {
    if (!process.stdout.isTTY) {
        return;
    }
    process.stdout.write(`\x1b]0;ww wb · ${n} queued\x07`);
}

function bell(): void {
    if (process.stdout.isTTY) {
        process.stdout.write('\x07');
    }
}

function render(items: ReviewInboxItem[], cursor: number): void {
    // clear screen + home
    process.stdout.write('\x1b[2J\x1b[H');
    process.stdout.write(
        `ww wb inbox — ${items.length} queued  (j/k move, r review, d dismiss, s scan hint, q quit)\n`,
    );
    process.stdout.write(`${'─'.repeat(72)}\n`);
    if (items.length === 0) {
        process.stdout.write('(empty — daemon will fill this when new commits appear)\n');
        return;
    }
    items.forEach((item, i) => {
        const mark = i === cursor ? '>' : ' ';
        const stats = `+${item.additions ?? 0}/-${item.deletions ?? 0}`;
        process.stdout.write(
            `${mark} ${item.repoLabel.padEnd(18).slice(0, 18)} ${item.shortSha}  ${stats.padEnd(10)} ${item.subject.slice(0, 40)}\n`,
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
 * Simple cross-platform inbox TUI (readline). Closing the window detaches;
 * does not stop the daemon.
 */
export async function runWorkbenchTui(opts: RunTuiOptions): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error('ww wb tui requires a TTY (use ww wb inbox --json instead)');
    }

    let prevCount = -1;
    let cursor = 0;
    let items = listQueued(loadReviewInbox(opts.home));
    setTitle(items.length);
    if (items.length > 0) {
        bell();
    }
    prevCount = items.length;
    render(items, cursor);

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    // raw-ish: read single keys via setRawMode
    if (typeof process.stdin.setRawMode === 'function') {
        process.stdin.setRawMode(true);
    }
    process.stdin.resume();

    const refresh = () => {
        items = listQueued(loadReviewInbox(opts.home));
        if (cursor >= items.length) {
            cursor = Math.max(0, items.length - 1);
        }
        if (prevCount === 0 && items.length > 0) {
            bell();
        }
        prevCount = items.length;
        setTitle(items.length);
        render(items, cursor);
    };

    const poll = setInterval(refresh, 5000);

    const cleanup = () => {
        clearInterval(poll);
        if (typeof process.stdin.setRawMode === 'function') {
            process.stdin.setRawMode(false);
        }
        rl.close();
        process.stdout.write('\n');
    };

    await new Promise<void>((resolve) => {
        const onData = async (buf: Buffer) => {
            const key = buf.toString('utf8');
            if (key === '\u0003' || key === 'q') {
                process.stdin.off('data', onData);
                cleanup();
                resolve();
                return;
            }
            if (key === 'j' || key === '\u001b[B') {
                cursor = Math.min(items.length - 1, cursor + 1);
                render(items, cursor);
                return;
            }
            if (key === 'k' || key === '\u001b[A') {
                cursor = Math.max(0, cursor - 1);
                render(items, cursor);
                return;
            }
            if (key === 'd' && items[cursor]) {
                if (typeof process.stdin.setRawMode === 'function') {
                    process.stdin.setRawMode(false);
                }
                process.stdout.write('\ndismiss reason: ');
                const reason = await new Promise<string>((res) => {
                    rl.question('', (ans) => res(ans));
                });
                if (reason.trim()) {
                    const store = loadReviewInbox(opts.home);
                    setItemStatus(store, items[cursor].id, 'dismissed', {
                        dismissReason: reason.trim(),
                    });
                    saveReviewInbox(store, opts.home);
                }
                if (typeof process.stdin.setRawMode === 'function') {
                    process.stdin.setRawMode(true);
                }
                refresh();
                return;
            }
            if (key === 'r' && items.length > 0) {
                const batch = [...items];
                process.stdout.write(`\nReview ${batch.length} commit(s)? [y/N] `);
                if (typeof process.stdin.setRawMode === 'function') {
                    process.stdin.setRawMode(false);
                }
                const ans = await new Promise<string>((res) => {
                    rl.question('', (a) => res(a));
                });
                if (/^y(es)?$/i.test(ans.trim())) {
                    const store = loadReviewInbox(opts.home);
                    markApproved(
                        store,
                        batch.map((b) => b.id),
                    );
                    saveReviewInbox(store, opts.home);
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
                    for (const b of batch) {
                        setItemStatus(after, b.id, 'reviewing');
                    }
                    markDoneAndAdvanceCursor(after, batch);
                    saveReviewInbox(after, opts.home);
                }
                if (typeof process.stdin.setRawMode === 'function') {
                    process.stdin.setRawMode(true);
                }
                refresh();
            }
        };
        process.stdin.on('data', onData);
    });
}
