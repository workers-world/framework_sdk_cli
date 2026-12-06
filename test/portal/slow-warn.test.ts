import { describe, expect, it } from 'vitest';
import { okEnvelope } from '../../src/envelope/index.js';
import { shouldPromptAgent } from '../../src/portal/agent-packet.js';
import {
    applySlowWarn,
    DEFAULT_SLOW_WARN_MS,
    hasSlowCommandWarning,
    resolveSlowWarnMs,
    SLOW_COMMAND_PREFIX,
    SLOW_WARN_ENV,
} from '../../src/portal/slow-warn.js';

describe('slow-warn budgets', () => {
    it('default is 15s', () => {
        expect(resolveSlowWarnMs('ww list', {})).toBe(DEFAULT_SLOW_WARN_MS);
        expect(resolveSlowWarnMs('ww pgreq create', {})).toBe(15_000);
    });

    it('catalog overrides for wt tools', () => {
        expect(resolveSlowWarnMs('ww wt pull', {})).toBe(120_000);
        expect(resolveSlowWarnMs('ww wt run pull', {})).toBe(120_000);
        expect(resolveSlowWarnMs('ww wt push --dry-run', {})).toBe(120_000);
        expect(resolveSlowWarnMs('ww wt cloc', {})).toBe(30_000);
        expect(resolveSlowWarnMs('ww wt bump-sdk', {})).toBe(60_000);
        expect(resolveSlowWarnMs('ww wt remote cursor', {})).toBe(60_000);
        expect(resolveSlowWarnMs('ww wt here-push', {})).toBe(180_000);
        expect(resolveSlowWarnMs('ww wt bench', {})).toBeNull();
        expect(resolveSlowWarnMs('ww wt run bench --all', {})).toBeNull();
    });

    it('WW_SLOW_WARN_MS=0 disables; positive overrides catalog', () => {
        expect(resolveSlowWarnMs('ww wt pull', { [SLOW_WARN_ENV]: '0' })).toBeNull();
        expect(resolveSlowWarnMs('ww wt pull', { [SLOW_WARN_ENV]: '5000' })).toBe(5000);
        expect(resolveSlowWarnMs('ww list', { [SLOW_WARN_ENV]: '100' })).toBe(100);
    });
});

describe('applySlowWarn', () => {
    it('always writes timing meta; under budget no warning', () => {
        const env = okEnvelope('ww list', { ok: true });
        applySlowWarn(env, {
            timing: { durationMs: 100, prerunMs: 20, handlerMs: 80 },
            env: {},
        });
        expect(env.meta.duration_ms).toBe(100);
        expect(env.meta.prerun_ms).toBe(20);
        expect(env.meta.handler_ms).toBe(80);
        expect(env.meta.slow_warn_ms).toBe(DEFAULT_SLOW_WARN_MS);
        expect(env.warnings).toEqual([]);
        expect(env.ok).toBe(true);
        expect(env.meta.exit_code).toBe(0);
        expect(shouldPromptAgent(env)).toBe(false);
    });

    it('over budget: exit 0 + SLOW_COMMAND warning triggers shouldPromptAgent', () => {
        const env = okEnvelope('ww list', { ok: true });
        applySlowWarn(env, {
            timing: { durationMs: 20_000, prerunMs: 100, handlerMs: 19_900 },
            env: {},
        });
        expect(env.ok).toBe(true);
        expect(env.meta.exit_code).toBe(0);
        expect(hasSlowCommandWarning(env)).toBe(true);
        expect(env.warnings[0]).toMatch(new RegExp(`^${SLOW_COMMAND_PREFIX}`));
        expect(env.warnings[0]).toContain('超过预算');
        expect(shouldPromptAgent(env)).toBe(true);
    });

    it('disabled budget writes meta but no warning', () => {
        const env = okEnvelope('ww wt bench', { ok: true });
        applySlowWarn(env, {
            timing: { durationMs: 120_000, prerunMs: 0, handlerMs: 120_000 },
            env: {},
        });
        expect(env.meta.slow_warn_ms).toBeNull();
        expect(env.warnings).toEqual([]);
        expect(shouldPromptAgent(env)).toBe(false);
    });

    it('pull budget 120s: 30s ok, 130s warns', () => {
        const ok = okEnvelope('ww wt pull', {});
        applySlowWarn(ok, {
            timing: { durationMs: 30_000, prerunMs: 0, handlerMs: 30_000 },
            env: {},
        });
        expect(ok.warnings).toEqual([]);

        const slow = okEnvelope('ww wt pull', {});
        applySlowWarn(slow, {
            timing: { durationMs: 130_000, prerunMs: 0, handlerMs: 130_000 },
            env: {},
        });
        expect(hasSlowCommandWarning(slow)).toBe(true);
    });
});
