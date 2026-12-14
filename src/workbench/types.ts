/** Review inbox item status (local workbench). */
export type ReviewItemStatus =
    | 'queued'
    | 'skipped'
    | 'dismissed'
    | 'approved'
    | 'reviewing'
    | 'done';

export interface ReviewInboxItem {
    /** Stable key: `${repoLabel}:${sha}` */
    id: string;
    repoLabel: string;
    repoDir: string;
    sha: string;
    shortSha: string;
    subject: string;
    author: string;
    committedAt: string;
    status: ReviewItemStatus;
    /** admission_rule:… when skipped */
    skipReason?: string;
    dismissReason?: string;
    snoozeUntil?: string;
    additions?: number;
    deletions?: number;
    filesChanged?: number;
    createdAt: string;
    updatedAt: string;
}

export interface ReviewInboxStore {
    version: 1;
    updatedAt: string;
    /** Per-repo last reviewed tip SHA (scan cursor). */
    cursors: Record<string, string>;
    items: ReviewInboxItem[];
}

export interface ScanCommitCandidate {
    repoLabel: string;
    repoDir: string;
    owner: string;
    repo: string;
    sha: string;
    subject: string;
    body: string;
    authorLogin: string;
    authorType: string;
    committedAt: string;
    files: Array<{
        path: string;
        additions: number;
        deletions: number;
        changes: number;
    }>;
}

export interface ScanResult {
    scannedRepos: number;
    considered: number;
    queued: number;
    skipped: number;
    alreadyKnown: number;
    /** Queued items dropped because SHA is already on @{upstream}. */
    prunedSynced: number;
    newQueuedIds: string[];
    items: ReviewInboxItem[];
}
