import { afterEach, describe, expect, it } from 'vitest';
import { okEnvelope } from '../../src/envelope/index.js';
import {
    clearPortalVersionRegistration,
    clearRegisteredTools,
    listRegisteredTools,
    registerTool,
    runPortal,
} from '../../src/portal/index.js';
import { searchTools } from '../../src/search/index.js';

afterEach(() => {
    clearRegisteredTools();
    clearPortalVersionRegistration();
});

describe('registerTool / search / list', () => {
    it('lists registered tools', async () => {
        registerTool({
            id: 'pgreq',
            title: '规划闸 A',
            summary: 'PGREQ → GitHub Issue',
            keywords: ['planning', 'issue'],
            commands: [
                {
                    name: 'create',
                    summary: '创建 PGREQ',
                    handler: async () => okEnvelope('ww pgreq create', { id: 'PGREQ1' }),
                },
                {
                    name: 'issue',
                    summary: '闸 A 建 Issue',
                    mutating: true,
                    handler: async () => okEnvelope('ww pgreq issue', {}),
                },
            ],
        });
        expect(listRegisteredTools()).toHaveLength(1);
        const result = await runPortal({
            argv: ['list', '--json'],
            noExit: true,
            stdout: { write: () => true } as unknown as NodeJS.WritableStream,
            stderr: { write: () => true } as unknown as NodeJS.WritableStream,
        });
        expect(result.ok).toBe(true);
        const data = result.data as { tools: Array<{ id: string }> };
        expect(data.tools[0]?.id).toBe('pgreq');
    });

    it('search ranks pgreq issue for create github issue', () => {
        registerTool({
            id: 'pgreq',
            title: '规划闸 A',
            summary: 'PGREQ 暂存 → GitHub Issue（无 agent-needed）',
            keywords: ['github', 'issue', 'planning'],
            commands: [
                {
                    name: 'create',
                    summary: '创建规划暂存 PGREQ',
                    handler: async () => okEnvelope('x', {}),
                },
                {
                    name: 'issue',
                    summary: '闸 A 建 GitHub Issue（须 --confirm）',
                    mutating: true,
                    handler: async () => okEnvelope('x', {}),
                },
            ],
        });
        const matches = searchTools('create github issue', listRegisteredTools());
        expect(matches[0]?.toolId).toBe('pgreq');
        expect(matches[0]?.command).toBe('issue');
        expect(matches[0]?.suggested).toContain('--confirm');
    });

    it('search default limit is 5', () => {
        for (let i = 0; i < 8; i++) {
            registerTool({
                id: `t${i}`,
                title: `Tool ${i}`,
                summary: 'alpha beta gamma search fixture',
                commands: [
                    {
                        name: 'cmd',
                        summary: 'alpha beta gamma',
                        handler: async () => okEnvelope('x', {}),
                    },
                ],
            });
        }
        const matches = searchTools('alpha beta gamma', listRegisteredTools());
        expect(matches).toHaveLength(5);
    });

    it('subcommand --help --json exits 0 with flags', async () => {
        registerTool({
            id: 'pgreq',
            title: '规划',
            summary: 'planning',
            commands: [
                {
                    name: 'create',
                    summary: '创建 PGREQ',
                    usage: 'ww pgreq create --title "…"',
                    flags: [{ name: 'title', description: '标题', required: true }],
                    handler: async () => okEnvelope('ww pgreq create', {}),
                },
            ],
        });
        const result = await runPortal({
            argv: ['pgreq', 'create', '--help', '--json'],
            noExit: true,
            stdout: { write: () => true } as unknown as NodeJS.WritableStream,
            stderr: { write: () => true } as unknown as NodeJS.WritableStream,
        });
        expect(result.ok).toBe(true);
        expect(result.meta.exit_code).toBe(0);
        const data = result.data as { help: string; flags: Array<{ name: string }> };
        expect(data.flags.some((f) => f.name === 'title')).toBe(true);
    });

    it('subcommand missing args still USAGE when not --help', async () => {
        registerTool({
            id: 'pgreq',
            title: '规划',
            summary: 'planning',
            commands: [
                {
                    name: 'create',
                    summary: '创建',
                    handler: async () =>
                        (await import('../../src/envelope/index.js')).errorEnvelope(
                            'ww pgreq create',
                            2,
                            {
                                code: 'USAGE',
                                message: 'missing title',
                            },
                        ),
                },
            ],
        });
        const result = await runPortal({
            argv: ['pgreq', 'create', '--json'],
            noExit: true,
            stdout: { write: () => true } as unknown as NodeJS.WritableStream,
            stderr: { write: () => true } as unknown as NodeJS.WritableStream,
        });
        expect(result.meta.exit_code).toBe(2);
    });

    it('search via runPortal', async () => {
        registerTool({
            id: 'pgreq',
            title: '规划',
            summary: 'planning',
            commands: [
                {
                    name: 'create',
                    summary: 'create requirement',
                    handler: async () => okEnvelope('x', {}),
                },
            ],
        });
        const result = await runPortal({
            argv: ['search', 'create', 'requirement', '--json'],
            noExit: true,
            stdout: { write: () => true } as unknown as NodeJS.WritableStream,
            stderr: { write: () => true } as unknown as NodeJS.WritableStream,
        });
        expect(result.ok).toBe(true);
        const data = result.data as { matches: Array<{ toolId: string }> };
        expect(data.matches.some((m) => m.toolId === 'pgreq')).toBe(true);
    });

    it('finish 写入 duration meta；WW_SLOW_WARN_MS=0 不追加 warning', async () => {
        registerTool({
            id: 'pgreq',
            title: '规划',
            summary: 'planning',
            commands: [
                {
                    name: 'create',
                    summary: 'create',
                    handler: async () => okEnvelope('ww pgreq create', { id: 'x' }),
                },
            ],
        });
        const result = await runPortal({
            argv: ['pgreq', 'create', '--json'],
            noExit: true,
            env: { WW_SLOW_WARN_MS: '0' },
            stdout: { write: () => true } as unknown as NodeJS.WritableStream,
            stderr: { write: () => true } as unknown as NodeJS.WritableStream,
        });
        expect(result.ok).toBe(true);
        expect(typeof result.meta.duration_ms).toBe('number');
        expect(result.meta.slow_warn_ms).toBeNull();
        expect(result.warnings).toEqual([]);
    });

    it('WW_SLOW_WARN_MS 极小预算时成功命令仍 exit 0 且带 SLOW_COMMAND', async () => {
        registerTool({
            id: 'pgreq',
            title: '规划',
            summary: 'planning',
            commands: [
                {
                    name: 'create',
                    summary: 'create',
                    handler: async () => {
                        await new Promise((r) => setTimeout(r, 5));
                        return okEnvelope('ww pgreq create', { id: 'x' });
                    },
                },
            ],
        });
        const result = await runPortal({
            argv: ['pgreq', 'create', '--json'],
            noExit: true,
            env: { WW_SLOW_WARN_MS: '1' },
            stdout: { write: () => true } as unknown as NodeJS.WritableStream,
            stderr: { write: () => true } as unknown as NodeJS.WritableStream,
        });
        expect(result.ok).toBe(true);
        expect(result.meta.exit_code).toBe(0);
        expect(result.warnings.some((w) => String(w).startsWith('SLOW_COMMAND:'))).toBe(true);
    });
});
