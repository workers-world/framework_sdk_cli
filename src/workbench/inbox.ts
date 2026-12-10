import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { reviewInboxPath } from './paths.js';
import type { ReviewInboxItem, ReviewInboxStore, ReviewItemStatus } from './types.js';

function emptyStore(): ReviewInboxStore {
    return {
        version: 1,
        updatedAt: new Date().toISOString(),
        cursors: {},
        items: [],
    };
}

export function loadReviewInbox(home?: string): ReviewInboxStore {
    const path = reviewInboxPath(home);
    if (!existsSync(path)) {
        return emptyStore();
    }
    try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as ReviewInboxStore;
        if (raw?.version !== 1 || !Array.isArray(raw.items) || typeof raw.cursors !== 'object') {
            return emptyStore();
        }
        return raw;
    } catch {
        return emptyStore();
    }
}

export function saveReviewInbox(store: ReviewInboxStore, home?: string): void {
    const path = reviewInboxPath(home);
    mkdirSync(dirname(path), { recursive: true });
    store.updatedAt = new Date().toISOString();
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
}

export function itemId(repoLabel: string, sha: string): string {
    return `${repoLabel}:${sha}`;
}

export function listQueued(store: ReviewInboxStore, now = new Date()): ReviewInboxItem[] {
    const nowMs = now.getTime();
    return store.items.filter((item) => {
        if (item.status !== 'queued') {
            return false;
        }
        if (item.snoozeUntil) {
            const until = Date.parse(item.snoozeUntil);
            if (Number.isFinite(until) && until > nowMs) {
                return false;
            }
        }
        return true;
    });
}

export function upsertItem(store: ReviewInboxStore, item: ReviewInboxItem): void {
    const idx = store.items.findIndex((x) => x.id === item.id);
    if (idx >= 0) {
        store.items[idx] = item;
    } else {
        store.items.push(item);
    }
}

export function setItemStatus(
    store: ReviewInboxStore,
    id: string,
    status: ReviewItemStatus,
    extra: Partial<ReviewInboxItem> = {},
): ReviewInboxItem | null {
    const item = store.items.find((x) => x.id === id);
    if (!item) {
        return null;
    }
    item.status = status;
    item.updatedAt = new Date().toISOString();
    Object.assign(item, extra);
    return item;
}

export function markApproved(store: ReviewInboxStore, ids: string[]): ReviewInboxItem[] {
    const out: ReviewInboxItem[] = [];
    for (const id of ids) {
        const item = setItemStatus(store, id, 'approved');
        if (item) {
            out.push(item);
        }
    }
    return out;
}

export function markDoneAndAdvanceCursor(store: ReviewInboxStore, items: ReviewInboxItem[]): void {
    for (const item of items) {
        setItemStatus(store, item.id, 'done');
        const prev = store.cursors[item.repoLabel];
        // Advance cursor to newest done tip per repo (lexicographic of committedAt+sha is weak;
        // keep the SHA we just reviewed when it is the tip we chose).
        if (!prev || prev === item.sha || item.sha.length >= 7) {
            store.cursors[item.repoLabel] = item.sha;
        }
    }
}
