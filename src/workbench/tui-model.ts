import type { ReviewInboxItem } from './types.js';

/** Progressive-disclosure row: repo summary or a commit under an expanded repo. */
export type TuiRow =
    | {
          kind: 'repo';
          repoLabel: string;
          count: number;
          additions: number;
          deletions: number;
          itemIds: string[];
      }
    | {
          kind: 'commit';
          repoLabel: string;
          item: ReviewInboxItem;
      };

export interface RepoGroup {
    repoLabel: string;
    items: ReviewInboxItem[];
    additions: number;
    deletions: number;
}

/** Group queued items by repo (stable label order, commits newest-first if committedAt set). */
export function groupByRepo(items: ReviewInboxItem[]): RepoGroup[] {
    const map = new Map<string, ReviewInboxItem[]>();
    for (const item of items) {
        const list = map.get(item.repoLabel) ?? [];
        list.push(item);
        map.set(item.repoLabel, list);
    }
    const labels = [...map.keys()].sort((a, b) => a.localeCompare(b));
    return labels.map((repoLabel) => {
        const groupItems = [...(map.get(repoLabel) ?? [])].sort((a, b) =>
            (b.committedAt || '').localeCompare(a.committedAt || ''),
        );
        return {
            repoLabel,
            items: groupItems,
            additions: groupItems.reduce((s, i) => s + (i.additions ?? 0), 0),
            deletions: groupItems.reduce((s, i) => s + (i.deletions ?? 0), 0),
        };
    });
}

/** Flatten groups into visible rows; only expanded repos show commit children. */
export function buildVisibleRows(groups: RepoGroup[], expanded: ReadonlySet<string>): TuiRow[] {
    const rows: TuiRow[] = [];
    for (const g of groups) {
        rows.push({
            kind: 'repo',
            repoLabel: g.repoLabel,
            count: g.items.length,
            additions: g.additions,
            deletions: g.deletions,
            itemIds: g.items.map((i) => i.id),
        });
        if (expanded.has(g.repoLabel)) {
            for (const item of g.items) {
                rows.push({ kind: 'commit', repoLabel: g.repoLabel, item });
            }
        }
    }
    return rows;
}

/** Toggle one id in a selection set (returns new set). */
export function toggleId(selected: ReadonlySet<string>, id: string): Set<string> {
    const next = new Set(selected);
    if (next.has(id)) {
        next.delete(id);
    } else {
        next.add(id);
    }
    return next;
}

/**
 * Space on a repo row: if every commit selected → clear all; else select all.
 * Space on a commit row: toggle that id.
 */
export function toggleRowSelection(selected: ReadonlySet<string>, row: TuiRow): Set<string> {
    if (row.kind === 'commit') {
        return toggleId(selected, row.item.id);
    }
    const next = new Set(selected);
    const allOn = row.itemIds.length > 0 && row.itemIds.every((id) => next.has(id));
    if (allOn) {
        for (const id of row.itemIds) {
            next.delete(id);
        }
    } else {
        for (const id of row.itemIds) {
            next.add(id);
        }
    }
    return next;
}

/** Resolve batch: explicit selection, else cursor repo (all) / cursor commit. */
export function resolveBatch(
    items: ReviewInboxItem[],
    selected: ReadonlySet<string>,
    cursorRow: TuiRow | undefined,
): ReviewInboxItem[] {
    if (selected.size > 0) {
        const byId = new Map(items.map((i) => [i.id, i]));
        return [...selected]
            .map((id) => byId.get(id))
            .filter((i): i is ReviewInboxItem => Boolean(i));
    }
    if (!cursorRow) {
        return [];
    }
    if (cursorRow.kind === 'commit') {
        return [cursorRow.item];
    }
    const want = new Set(cursorRow.itemIds);
    return items.filter((i) => want.has(i.id));
}

export function repoSelectionState(
    itemIds: string[],
    selected: ReadonlySet<string>,
): 'none' | 'some' | 'all' {
    if (itemIds.length === 0) {
        return 'none';
    }
    const n = itemIds.filter((id) => selected.has(id)).length;
    if (n === 0) {
        return 'none';
    }
    if (n === itemIds.length) {
        return 'all';
    }
    return 'some';
}
