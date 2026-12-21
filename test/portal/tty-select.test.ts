import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { canUseArrowSelect, selectWithArrows } from '../../src/portal/tty-select.js';

function mockTtyStdin(): NodeJS.ReadStream & {
    setRawMode: (mode: boolean) => void;
    isRaw: boolean;
} {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream & {
        setRawMode: (mode: boolean) => void;
        isRaw: boolean;
        isTTY: boolean;
    };
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = (mode: boolean) => {
        stdin.isRaw = mode;
    };
    return stdin;
}

async function waitFor(pred: () => boolean, ms = 2000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
        if (Date.now() - start > ms) {
            throw new Error('timeout waiting for condition');
        }
        await new Promise((r) => setTimeout(r, 10));
    }
}

describe('tty-select', () => {
    it('canUseArrowSelect: 仅 isTTY + setRawMode 才可用', () => {
        const plain = new PassThrough() as unknown as NodeJS.ReadStream;
        expect(canUseArrowSelect(plain)).toBe(false);
        expect(canUseArrowSelect(mockTtyStdin())).toBe(true);
        expect(canUseArrowSelect(null)).toBe(false);
    });

    it('selectWithArrows: 默认高亮，↓ 移动后回车确认', async () => {
        const stdin = mockTtyStdin();
        const chunks: string[] = [];
        const stdout = {
            isTTY: true,
            write: (s: string) => {
                chunks.push(s);
                return true;
            },
        };
        const p = selectWithArrows({
            items: [
                { label: 'opencode（终端）' },
                { label: 'cursor（客户端，确认后发送）（默认）' },
            ],
            defaultIndex: 1,
            stdin,
            stdout,
        });
        await waitFor(() => chunks.join('').includes('❯ cursor'));
        stdin.write('\x1b[B');
        await waitFor(() => chunks.join('').includes('❯ opencode'));
        stdin.write('\r');
        await expect(p).resolves.toBe(0);
        expect(chunks.join('')).toContain('已选：opencode（终端）');
        expect(stdin.isRaw).toBe(false);
    });

    it('selectWithArrows: 回车取默认；Esc 取消', async () => {
        const stdin = mockTtyStdin();
        const stdout = { write: () => true };
        const enter = selectWithArrows({
            items: [{ label: 'a' }, { label: 'b' }],
            defaultIndex: 1,
            stdin,
            stdout,
        });
        stdin.write('\r');
        await expect(enter).resolves.toBe(1);

        const stdin2 = mockTtyStdin();
        const cancel = selectWithArrows({
            items: [{ label: 'a' }, { label: 'b' }],
            defaultIndex: 0,
            stdin: stdin2,
            stdout,
        });
        stdin2.write('\x03');
        await expect(cancel).resolves.toBeNull();
    });
});
