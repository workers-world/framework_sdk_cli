import { describe, expect, it } from 'vitest';
import {
    listOutputMeansNonePending,
    parseMigrateTarget,
    parsePendingMigrationNames,
} from '../../src/workspace/migrate-remote.js';

describe('parseMigrateTarget', () => {
    it('parses wrangler apply', () => {
        expect(parseMigrateTarget('wrangler d1 migrations apply schmng01 --remote')).toEqual({
            tool: 'wrangler',
            database: 'schmng01',
            extraArgs: [],
        });
    });

    it('parses tracker script that prefixes ensure', () => {
        expect(
            parseMigrateTarget(
                'node scripts/d1-ensure-gha-jobs-repo.mjs --remote && wrangler d1 migrations apply deploy-tracker --remote',
            ),
        ).toEqual({
            tool: 'wrangler',
            database: 'deploy-tracker',
            extraArgs: [],
        });
    });

    it('parses cf apply with --dir', () => {
        expect(parseMigrateTarget('cf d1 migrations apply emb1 --dir ./migrations')).toEqual({
            tool: 'cf',
            database: 'emb1',
            extraArgs: ['--dir', './migrations'],
        });
    });
});

describe('parsePendingMigrationNames', () => {
    const sample = `
Migrations to be applied:
┌───────────────────────────────────┐
│ Name                              │
├───────────────────────────────────┤
│ 0035_dsp_draft_decision_audit.sql │
├───────────────────────────────────┤
│ 0036_dsp_case_no.sql              │
└───────────────────────────────────┘
`;

    it('reads sql names from wrangler table', () => {
        expect(parsePendingMigrationNames(sample)).toEqual([
            '0035_dsp_draft_decision_audit.sql',
            '0036_dsp_case_no.sql',
        ]);
        expect(listOutputMeansNonePending(sample)).toBe(false);
    });

    it('recognizes empty remote list', () => {
        const empty = '✅ No migrations to apply!';
        expect(parsePendingMigrationNames(empty)).toEqual([]);
        expect(listOutputMeansNonePending(empty)).toBe(true);
    });
});
