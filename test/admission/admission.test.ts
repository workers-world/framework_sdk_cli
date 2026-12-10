import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    type AdmissionChangedFile,
    type AdmissionPrContext,
    admissionContextFromCommit,
    DEFAULT_ADMISSION_RULES_JSON,
    defaultAdmissionRules,
    evaluateAdmission,
    formatAdmissionIgnoreReason,
    loadDefaultAdmissionRules,
    parseAdmissionRules,
} from '../../src/admission/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKSPACE = join(HERE, '..', '..', '..');
const SIBLING_REV1_RULES = join(WORKSPACE, 'rev1', 'config', 'rev1-admission-rules.json');

function baseCtx(partial: Partial<AdmissionPrContext> = {}): AdmissionPrContext {
    return {
        title: 'feat: something',
        body: 'feat: something\n\nbody',
        baseRef: 'dev_00_01_00',
        headRef: 'cursor/feat',
        authorLogin: 'alice',
        authorType: 'User',
        labels: [],
        repo: 'workers-world/example',
        draft: false,
        action: 'opened',
        baseIsDefault: false,
        ...partial,
    };
}

describe('admission parse + evaluate', () => {
    it('parses bundled default rules', () => {
        const parsed = loadDefaultAdmissionRules();
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.rules.length).toBeGreaterThan(0);
        expect(parsed.rules.some((r) => r.id === 'empty_diff')).toBe(true);
    });

    it('ignores empty_diff', () => {
        const rules = defaultAdmissionRules();
        const decision = evaluateAdmission(
            baseCtx({
                title: 'chore: retrigger',
                changedFileCount: 0,
                additions: 0,
                deletions: 0,
                files: [],
            }),
            rules,
        );
        expect(decision).toMatchObject({ ignore: true, ruleId: 'empty_diff' });
        expect(
            formatAdmissionIgnoreReason(decision.ruleId ?? '').startsWith(
                'admission_rule:empty_diff',
            ),
        ).toBe(true);
    });

    it('ignores workflow_only_tiny', () => {
        const files: AdmissionChangedFile[] = [
            { path: '.github/CODEOWNERS', additions: 2, deletions: 1, changes: 3 },
        ];
        const decision = evaluateAdmission(
            baseCtx({
                title: 'ci: note',
                changedFileCount: 1,
                additions: 2,
                deletions: 1,
                files,
            }),
            defaultAdmissionRules(),
        );
        expect(decision.ruleId).toBe('workflow_only_tiny');
    });

    it('ignores npm_manifest_lock_only', () => {
        const files: AdmissionChangedFile[] = [
            { path: 'package.json', additions: 1, deletions: 1, changes: 2 },
            { path: 'package-lock.json', additions: 10, deletions: 8, changes: 18 },
        ];
        const decision = evaluateAdmission(
            baseCtx({
                title: 'chore(deps): bump something',
                changedFileCount: 2,
                files,
            }),
            defaultAdmissionRules(),
        );
        expect(decision.ignore).toBe(true);
        expect(['npm_manifest_lock_only', 'auto_version_bump']).toContain(decision.ruleId);
    });

    it('does not ignore a normal source change', () => {
        const files: AdmissionChangedFile[] = [
            { path: 'src/index.ts', additions: 20, deletions: 5, changes: 25 },
        ];
        const decision = evaluateAdmission(
            baseCtx({ changedFileCount: 1, files }),
            defaultAdmissionRules(),
        );
        expect(decision.ignore).toBe(false);
    });

    it('admissionContextFromCommit maps message + files', () => {
        const files: AdmissionChangedFile[] = [
            { path: 'a.ts', additions: 3, deletions: 1, changes: 4 },
        ];
        const ctx = admissionContextFromCommit(
            'workers-world',
            'ww',
            { message: 'fix: bug\n\ndetail', authorLogin: 'bob', authorType: 'User' },
            files,
        );
        expect(ctx.title).toBe('fix: bug');
        expect(ctx.repo).toBe('workers-world/ww');
        expect(ctx.changedFileCount).toBe(1);
        expect(ctx.additions).toBe(3);
        expect(ctx.deletions).toBe(1);
        expect(ctx.draft).toBe(false);
    });

    it('invalid JSON fails parse without throwing', () => {
        expect(parseAdmissionRules('{').ok).toBe(false);
    });
});

describe('admission rules drift vs sibling rev1', () => {
    it('DEFAULT_ADMISSION_RULES_JSON matches rev1/config when sibling present', () => {
        if (!existsSync(SIBLING_REV1_RULES)) {
            // Packaged / isolated checkout — skip rather than fail CI without monorepo.
            return;
        }
        const sibling = readFileSync(SIBLING_REV1_RULES, 'utf8');
        expect(JSON.parse(DEFAULT_ADMISSION_RULES_JSON)).toEqual(JSON.parse(sibling));
    });
});
