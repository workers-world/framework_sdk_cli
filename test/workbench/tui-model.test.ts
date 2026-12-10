import { describe, expect, it } from 'vitest';
import {
    buildVisibleRows,
    groupByRepo,
    repoSelectionState,
    resolveBatch,
    toggleRowSelection,
} from '../../src/workbench/tui-model.js';
import type { ReviewInboxItem } from '../../src/workbench/types.js';

function item(
    partial: Partial<ReviewInboxItem> & Pick<ReviewInboxItem, 'id' | 'repoLabel'>,
): ReviewInboxItem {
    return {
        repoDir: `/r/${partial.repoLabel}`,
        sha: partial.id.split(':')[1] ?? 'sha',
        shortSha: 'abcdef0',
        subject: 'feat: x',
        author: 'a',
        committedAt: '2026-01-02T00:00:00Z',
        status: 'queued',
        createdAt: '',
        updatedAt: '',
        additions: 1,
        deletions: 0,
        ...partial,
    };
}

describe('tui-model progressive disclosure', () => {
    const items = [
        item({ id: 'b:2', repoLabel: 'b', committedAt: '2026-01-03T00:00:00Z' }),
        item({ id: 'a:1', repoLabel: 'a', committedAt: '2026-01-02T00:00:00Z' }),
        item({ id: 'a:2', repoLabel: 'a', committedAt: '2026-01-04T00:00:00Z' }),
    ];

    it('groups by repo and hides commits until expanded', () => {
        const groups = groupByRepo(items);
        expect(groups.map((g) => g.repoLabel)).toEqual(['a', 'b']);
        expect(groups[0]?.items.map((i) => i.id)).toEqual(['a:2', 'a:1']);

        const collapsed = buildVisibleRows(groups, new Set());
        expect(collapsed.every((r) => r.kind === 'repo')).toBe(true);
        expect(collapsed).toHaveLength(2);

        const open = buildVisibleRows(groups, new Set(['a']));
        expect(open.map((r) => r.kind)).toEqual(['repo', 'commit', 'commit', 'repo']);
        expect(open[1]?.kind === 'commit' && open[1].item.id).toBe('a:2');
    });

    it('toggles repo selection all-or-none and commit toggle', () => {
        const groups = groupByRepo(items);
        const rows = buildVisibleRows(groups, new Set(['a']));
        const repoA = rows[0];
        expect(repoA?.kind).toBe('repo');
        if (repoA?.kind !== 'repo') {
            throw new Error('expected repo row');
        }

        let selected = toggleRowSelection(new Set(), repoA);
        expect([...selected].sort()).toEqual(['a:1', 'a:2']);
        expect(repoSelectionState(['a:1', 'a:2'], selected)).toBe('all');

        selected = toggleRowSelection(selected, repoA);
        expect(selected.size).toBe(0);

        const commitRow = rows[1];
        expect(commitRow?.kind).toBe('commit');
        if (commitRow?.kind !== 'commit') {
            throw new Error('expected commit row');
        }
        selected = toggleRowSelection(selected, commitRow);
        expect(selected.has('a:2')).toBe(true);
        expect(repoSelectionState(['a:1', 'a:2'], selected)).toBe('some');
    });

    it('resolveBatch prefers selection over cursor', () => {
        const groups = groupByRepo(items);
        const rows = buildVisibleRows(groups, new Set());
        const batch = resolveBatch(items, new Set(['b:2']), rows[0]);
        expect(batch.map((i) => i.id)).toEqual(['b:2']);

        const fromCursorRepo = resolveBatch(items, new Set(), rows[0]);
        expect(fromCursorRepo.map((i) => i.id).sort()).toEqual(['a:1', 'a:2']);
    });
});
