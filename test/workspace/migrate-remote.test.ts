import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    hasLocalMigrationSql,
    listLocalMigrationSql,
    listOutputMeansNonePending,
    parseMigrateTarget,
    parsePendingMigrationNames,
    pickMigrateDiagnosticLines,
    resolveMigrationsDir,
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

describe('local migration sql gate', () => {
    it('defaults to migrations dir', () => {
        expect(resolveMigrationsDir('wrangler d1 migrations apply schmng01 --remote')).toBe(
            'migrations',
        );
        expect(resolveMigrationsDir('cf d1 migrations apply db --dir ./sql')).toBe('sql');
    });

    it('skips when the migrations dir has no sql', () => {
        const root = mkdtempSync(path.join(tmpdir(), 'migrate-sql-'));
        mkdirSync(path.join(root, 'migrations'));
        writeFileSync(path.join(root, 'migrations', 'README.md'), 'no sql');
        expect(listLocalMigrationSql(root)).toEqual([]);
        expect(hasLocalMigrationSql(root)).toBe(false);
    });

    it('finds top-level and nested sql files', () => {
        const root = mkdtempSync(path.join(tmpdir(), 'migrate-sql-'));
        mkdirSync(path.join(root, 'migrations', '0002_next'), { recursive: true });
        writeFileSync(path.join(root, 'migrations', '0001_init.sql'), 'select 1;');
        writeFileSync(path.join(root, 'migrations', '0002_next', 'migration.sql'), 'select 2;');
        expect(listLocalMigrationSql(root)).toEqual(['0001_init.sql', '0002_next/migration.sql']);
        expect(hasLocalMigrationSql(root)).toBe(true);
    });
});

describe('pickMigrateDiagnosticLines', () => {
    it('drops wrangler banners and keeps the actual error', () => {
        const noisy = `
 ⛅️ wrangler 4.170.0 (update available 4.177.0)
▲ [WARNING] Processing wrangler.toml configuration:
    - Unexpected fields found in previews field: "assets"
There is a newer version of Wrangler available
✘ [ERROR] The database 00000000-0000-0000-0000-000000000000 could not be found [code: 7404]
`;
        expect(pickMigrateDiagnosticLines(noisy)).toContain('could not be found');
        expect(pickMigrateDiagnosticLines(noisy)).not.toContain('newer version of Wrangler');
        expect(pickMigrateDiagnosticLines(noisy)).not.toContain('Unexpected fields');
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
        expect(listOutputMeansNonePending('npm warn x\n[]\n')).toBe(true);
    });
});
