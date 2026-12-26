import { describe, expect, it } from 'vitest';
import { EXIT } from '../../src/envelope/index.js';
import {
    envelopeFromSelfUpdate,
    summarizeSelfUpdateFailure,
} from '../../src/update/portal-update.js';

describe('envelopeFromSelfUpdate', () => {
    it('失败时把 FAIL 步骤写进 error.message 与 details', () => {
        const steps = [
            { level: 'OK' as const, message: 'node ok' },
            { level: 'FAIL' as const, message: 'FAIL: R2 升级失败（fetch failed | EBADF）' },
        ];
        expect(summarizeSelfUpdateFailure(steps)).toContain('fetch failed');
        const env = envelopeFromSelfUpdate('ww', steps, EXIT.UNKNOWN);
        expect(env.ok).toBe(false);
        expect(env.error?.code).toBe('UPDATE_FAILED');
        expect(env.error?.message).toContain('R2 升级失败');
        expect(env.error?.message).not.toBe('update had failures');
        expect(env.data).toEqual({ steps });
        expect(env.error?.details).toEqual({
            fails: [{ level: 'FAIL', message: 'FAIL: R2 升级失败（fetch failed | EBADF）' }],
        });
    });

    it('成功仍返回 steps', () => {
        const steps = [{ level: 'OK' as const, message: 'done' }];
        const env = envelopeFromSelfUpdate('ww', steps, EXIT.OK);
        expect(env.ok).toBe(true);
        expect(env.data).toEqual({ steps });
    });
});
