import { afterEach, describe, expect, it } from 'vitest';
import type { SelfCheck } from '../../src/check/types.js';
import { okEnvelope } from '../../src/envelope/index.js';
import {
    clearExtraChecks,
    clearPortalHooks,
    registerExtraChecks,
    registerPortalHooks,
} from '../../src/portal/hooks.js';
import { clearRegisteredTools, registerTool, runPortal } from '../../src/portal/index.js';

afterEach(() => {
    clearPortalHooks();
    clearExtraChecks();
    clearRegisteredTools();
});

describe('runPortal prerun + passiveNotify', () => {
    it('still banners when prerun is registered', async () => {
        let prerunRan = false;
        registerPortalHooks({
            prerun: () => {
                prerunRan = true;
            },
        });
        const bannerCheck: SelfCheck = {
            id: 'test.banner',
            title: 'banner',
            cost: 'local',
            run() {
                return {
                    status: 'fail',
                    message: 'need fix',
                    fix: { command: 'ww update', sideEffects: 'remote' },
                };
            },
        };
        registerExtraChecks([bannerCheck]);
        registerTool({
            id: 'noop',
            title: 'noop',
            summary: 'noop',
            commands: [
                {
                    name: 'ping',
                    summary: 'ping',
                    handler: async () => okEnvelope('ww noop ping', {}),
                },
            ],
        });

        const chunks: string[] = [];
        const stderr = {
            isTTY: true,
            write(s: string) {
                chunks.push(s);
                return true;
            },
        } as unknown as NodeJS.WritableStream;
        const stdout = {
            isTTY: true,
            write() {
                return true;
            },
        } as unknown as NodeJS.WritableStream;

        // 显式 env:{}：隔离宿主 CI=true，测的是 TTY 非 JSON 路径仍出 banner
        await runPortal({
            argv: ['noop', 'ping'],
            noExit: true,
            stdout,
            stderr,
            env: {},
        });

        expect(prerunRan).toBe(true);
        expect(chunks.join('')).toContain('need fix');
        expect(chunks.join('')).toContain('ww update');
    });

    it('skips banner for --json even with prerun', async () => {
        registerPortalHooks({
            prerun: () => {},
        });
        registerExtraChecks([
            {
                id: 'test.fail',
                title: 'fail',
                cost: 'local',
                run: () => ({ status: 'fail', message: 'boom' }),
            },
        ]);
        registerTool({
            id: 'noop',
            title: 'noop',
            summary: 'noop',
            commands: [
                {
                    name: 'ping',
                    summary: 'ping',
                    handler: async () => okEnvelope('ww noop ping', {}),
                },
            ],
        });
        const chunks: string[] = [];
        // env:{} 排除宿主 CI 干扰，断言真正因 --json 跳过 banner
        await runPortal({
            argv: ['noop', 'ping', '--json'],
            noExit: true,
            env: {},
            stdout: {
                isTTY: true,
                write() {
                    return true;
                },
            } as unknown as NodeJS.WritableStream,
            stderr: {
                isTTY: true,
                write(s: string) {
                    chunks.push(s);
                    return true;
                },
            } as unknown as NodeJS.WritableStream,
        });
        expect(chunks.join('')).not.toContain('boom');
    });
});
