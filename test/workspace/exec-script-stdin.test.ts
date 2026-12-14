import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceTool } from '../../src/workspace/catalog.js';
import { runWorkspaceTool } from '../../src/workspace/exec-script.js';

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    const { setImmediate: defer } = await import('node:timers');
    const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    (child.stdout as EventEmitter & { setEncoding: (e: string) => void }).setEncoding = () => {};
    (child.stderr as EventEmitter & { setEncoding: (e: string) => void }).setEncoding = () => {};
    return {
        ...actual,
        spawn: vi.fn(() => {
            defer(() => child.emit('close', 0, null));
            return child;
        }),
    };
});

import { spawn } from 'node:child_process';

describe('runWorkspaceTool stdin stdio', () => {
    let root: string;
    let stdinDesc: PropertyDescriptor | undefined;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'ww-exec-stdin-'));
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'x.mjs'), 'export {}\n');
        writeFileSync(join(root, 'x.sh'), '#!/bin/bash\necho ok\n');
        stdinDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        vi.clearAllMocks();
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
        if (stdinDesc) {
            Object.defineProperty(process.stdin, 'isTTY', stdinDesc);
        } else {
            delete (process.stdin as { isTTY?: boolean }).isTTY;
        }
    });

    it('interactive + .mjs：stdio[0] 为 ignore（避免关掉父 stdin）', async () => {
        const tool: WorkspaceTool = {
            id: 'bump',
            title: 'b',
            summary: 's',
            script: 'x.mjs',
            examples: [],
            passthrough: true,
        };
        await runWorkspaceTool(tool, [], root, { json: false });
        expect(vi.mocked(spawn)).toHaveBeenCalled();
        const opts = vi.mocked(spawn).mock.calls[0]?.[2] as { stdio: unknown[] };
        expect(opts.stdio[0]).toBe('ignore');
    });

    it('interactive + .sh：stdio[0] 仍为 inherit（read -p）', async () => {
        const tool: WorkspaceTool = {
            id: 'remote',
            title: 'r',
            summary: 's',
            script: 'x.sh',
            examples: [],
            passthrough: true,
        };
        await runWorkspaceTool(tool, [], root, { json: false });
        const opts = vi.mocked(spawn).mock.calls[0]?.[2] as { stdio: unknown[] };
        expect(opts.stdio[0]).toBe('inherit');
    });

    it('json 模式：.sh 也 ignore stdin', async () => {
        const tool: WorkspaceTool = {
            id: 'remote',
            title: 'r',
            summary: 's',
            script: 'x.sh',
            examples: [],
            passthrough: true,
        };
        await runWorkspaceTool(tool, [], root, { json: true });
        const opts = vi.mocked(spawn).mock.calls[0]?.[2] as { stdio: unknown[] };
        expect(opts.stdio[0]).toBe('ignore');
    });
});
