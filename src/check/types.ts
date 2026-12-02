export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface CheckFix {
    command: string;
    sideEffects: 'none' | 'local' | 'remote';
}

export interface CheckResult {
    status: CheckStatus;
    message: string;
    fix?: CheckFix;
    details?: unknown;
    /**
     * 为 true 且 status 为 warn 时，被动 TTY 横幅也会提示（如「有更新可用」）。
     * doctor 仍只对 fail 非零；普通 warn 不进横幅。
     */
    banner?: boolean;
}

export interface CheckContext {
    portalRoot?: string;
    env: NodeJS.ProcessEnv;
    json: boolean;
}

export interface SelfCheck {
    id: string;
    title: string;
    cost: 'local' | 'network';
    run: (ctx: CheckContext) => CheckResult | Promise<CheckResult>;
}

export interface CheckRunItem {
    id: string;
    title: string;
    status: CheckStatus;
    message: string;
    fix?: CheckFix;
    details?: unknown;
    crashed?: boolean;
    banner?: boolean;
}
