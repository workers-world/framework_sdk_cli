import { afterEach, describe, expect, it } from 'vitest';
import { clearPortalHooks, getPortalHooks, registerPortalHooks } from '../../src/portal/hooks.js';

afterEach(() => {
    clearPortalHooks();
});

describe('registerPortalHooks compose', () => {
    it('runs multiple prerun hooks in registration order', async () => {
        const order: number[] = [];
        registerPortalHooks({
            prerun: () => {
                order.push(1);
            },
        });
        registerPortalHooks({
            prerun: async () => {
                order.push(2);
            },
        });
        const prerun = getPortalHooks().prerun;
        expect(prerun).toBeTypeOf('function');
        if (!prerun) {
            throw new Error('expected prerun');
        }
        await prerun({ argv: ['list'], portal: 'ww' });
        expect(order).toEqual([1, 2]);
    });

    it('clearPortalHooks drops all composed hooks', async () => {
        registerPortalHooks({
            prerun: () => {},
        });
        clearPortalHooks();
        expect(getPortalHooks().prerun).toBeUndefined();
    });
});
