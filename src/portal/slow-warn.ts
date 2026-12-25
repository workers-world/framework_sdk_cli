import type { ProcessEnvelope } from '../envelope/index.js';

/** 默认预算：交互 CLI 超过「失去注意」线视为异常 */
export const DEFAULT_SLOW_WARN_MS = 15_000;

/** env 覆盖；`0` 关闭 */
export const SLOW_WARN_ENV = 'WW_SLOW_WARN_MS';

/** warning 前缀；TTY / 反馈包据此识别耗时异常 */
export const SLOW_COMMAND_PREFIX = 'SLOW_COMMAND:';

/**
 * 按 meta.command 前缀覆盖预算（毫秒）。
 * `null` = 禁用（如 bench 本身就是计时器）。
 * 更长前缀优先；同时认 `ww wt pull` 与 `ww wt run pull`。
 */
export const SLOW_WARN_BUDGETS: Array<{ match: (command: string) => boolean; ms: number | null }> =
    [
        {
            match: (c) => /\bwt(?:\s+run)?\s+bench\b/.test(c),
            ms: null,
        },
        {
            match: (c) => /\bwt(?:\s+run)?\s+here-push\b/.test(c),
            ms: 300_000,
        },
        {
            match: (c) => /\bwt(?:\s+run)?\s+pull\b/.test(c),
            ms: 120_000,
        },
        {
            match: (c) => /\bwt(?:\s+run)?\s+push\b/.test(c),
            ms: 300_000,
        },
        {
            match: (c) => /\bwt(?:\s+run)?\s+bump-sdk\b/.test(c),
            ms: 60_000,
        },
        {
            match: (c) => /\bwt(?:\s+run)?\s+remote\b/.test(c),
            ms: 60_000,
        },
        {
            match: (c) => /\bwt(?:\s+run)?\s+cloc\b/.test(c),
            ms: 30_000,
        },
    ];

export interface SlowWarnTiming {
    durationMs: number;
    prerunMs: number;
    handlerMs: number;
}

export interface SlowWarnOptions {
    timing: SlowWarnTiming;
    /** 测试可注入；未传则读 process.env */
    env?: NodeJS.ProcessEnv;
}

function parseEnvOverride(env: NodeJS.ProcessEnv): number | undefined {
    const raw = env[SLOW_WARN_ENV];
    if (raw == null || raw.trim() === '') {
        return undefined;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
        return undefined;
    }
    return Math.floor(n);
}

/** 解析该命令的预算毫秒；`null` = 禁用；env 覆盖优先于 catalog */
export function resolveSlowWarnMs(
    command: string,
    env: NodeJS.ProcessEnv = process.env,
): number | null {
    const override = parseEnvOverride(env);
    if (override === 0) {
        return null;
    }
    if (override != null) {
        return override;
    }
    for (const row of SLOW_WARN_BUDGETS) {
        if (row.match(command)) {
            return row.ms;
        }
    }
    return DEFAULT_SLOW_WARN_MS;
}

function formatSec(ms: number): string {
    return `${(ms / 1000).toFixed(1)}s`;
}

/** 是否已有 SLOW_COMMAND warning */
export function hasSlowCommandWarning(envelope: ProcessEnvelope): boolean {
    return (envelope.warnings ?? []).some(
        (w) => typeof w === 'string' && w.startsWith(SLOW_COMMAND_PREFIX),
    );
}

/**
 * 写入 meta 计时字段；超预算则追加 SLOW_COMMAND warning（不改 exit_code）。
 * 返回同一信封引用（就地改 meta/warnings）。
 */
export function applySlowWarn(envelope: ProcessEnvelope, opts: SlowWarnOptions): ProcessEnvelope {
    const { timing, env = process.env } = opts;
    const command = typeof envelope.meta.command === 'string' ? envelope.meta.command : '';
    const budgetMs = resolveSlowWarnMs(command, env);

    envelope.meta.duration_ms = timing.durationMs;
    envelope.meta.prerun_ms = timing.prerunMs;
    envelope.meta.handler_ms = timing.handlerMs;
    envelope.meta.slow_warn_ms = budgetMs;

    if (budgetMs == null) {
        return envelope;
    }
    if (timing.durationMs <= budgetMs) {
        return envelope;
    }
    if (hasSlowCommandWarning(envelope)) {
        return envelope;
    }

    const warn =
        `${SLOW_COMMAND_PREFIX} 耗时 ${formatSec(timing.durationMs)} 超过预算 ${formatSec(budgetMs)}` +
        `（handler ${formatSec(timing.handlerMs)} / prerun ${formatSec(timing.prerunMs)}）`;
    envelope.warnings = [...(envelope.warnings ?? []), warn];
    return envelope;
}

/** 命令族：反馈包给 agent 选优化面 */
export function classifyCommandFamily(command: string): 'wt-script' | 'http' | 'builtin' {
    if (/\bwt\b/.test(command)) {
        return 'wt-script';
    }
    if (
        /\b(pgreq|sch1|desk|strategy|notify|docs|naming|sdk|qodana|pipeline|auth)\b/.test(command)
    ) {
        return 'http';
    }
    return 'builtin';
}
