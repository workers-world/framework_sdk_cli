import type { SelfCheck } from '../check/types.js';
import type { ProcessEnvelope } from '../envelope/index.js';
import type { PortalContext } from './types.js';

export type PrerunHook = (ctx: { argv: string[]; portal: string }) => Promise<void> | void;
export type PostrunHook = (ctx: {
    argv: string[];
    result: ProcessEnvelope;
}) => Promise<void> | void;
export type FinallyHook = (ctx: { argv: string[] }) => Promise<void> | void;

export interface PortalHooks {
    prerun?: PrerunHook;
    postrun?: PostrunHook;
    finally?: FinallyHook;
}

interface HookLists {
    prerun: PrerunHook[];
    postrun: PostrunHook[];
    finally: FinallyHook[];
}

const lists: HookLists = {
    prerun: [],
    postrun: [],
    finally: [],
};

let extraChecks: SelfCheck[] = [];

function composeAsync<T extends unknown[]>(
    fns: Array<(...args: T) => Promise<void> | void>,
): ((...args: T) => Promise<void>) | undefined {
    if (fns.length === 0) {
        return undefined;
    }
    return async (...args: T) => {
        for (const fn of fns) {
            await fn(...args);
        }
    };
}

/**
 * 追加 hooks（可多次调用；同名钩子按注册顺序依次执行，不再 last-write-wins）。
 */
export function registerPortalHooks(next: PortalHooks): void {
    if (next.prerun) {
        lists.prerun.push(next.prerun);
    }
    if (next.postrun) {
        lists.postrun.push(next.postrun);
    }
    if (next.finally) {
        lists.finally.push(next.finally);
    }
}

export function clearPortalHooks(): void {
    lists.prerun = [];
    lists.postrun = [];
    lists.finally = [];
}

/** 返回组合后的单函数视图（兼容旧调用方）。 */
export function getPortalHooks(): PortalHooks {
    return {
        prerun: composeAsync(lists.prerun),
        postrun: composeAsync(lists.postrun),
        finally: composeAsync(lists.finally),
    };
}

export function registerExtraChecks(checks: SelfCheck[]): void {
    extraChecks = [...checks];
}

export function clearExtraChecks(): void {
    extraChecks = [];
}

export function getExtraChecks(): SelfCheck[] {
    return extraChecks;
}

export type UpdateHandler = (
    argv: string[],
    ctx: PortalContext,
) => Promise<ProcessEnvelope> | ProcessEnvelope;

let updateHandler: UpdateHandler | null = null;

export function registerPortalUpdate(handler: UpdateHandler): void {
    updateHandler = handler;
}

export function clearPortalUpdate(): void {
    updateHandler = null;
}

export function getPortalUpdateHandler(): UpdateHandler | null {
    return updateHandler;
}
