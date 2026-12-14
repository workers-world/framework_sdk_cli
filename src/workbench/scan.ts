import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import {
    type AdmissionChangedFile,
    admissionContextFromCommit,
    defaultAdmissionRules,
    evaluateAdmission,
    formatAdmissionIgnoreReason,
} from '../admission/index.js';
import { discoverWorkspaceRepos } from '../workspace/discover-repos.js';
import { gitCommitIsOnUpstream } from '../workspace/git-bump.js';
import { loadSkipFile } from '../workspace/skip-file.js';
import {
    itemId,
    listQueued,
    loadReviewInbox,
    saveReviewInbox,
    setItemStatus,
    upsertItem,
} from './inbox.js';
import type {
    ReviewInboxItem,
    ReviewInboxStore,
    ScanCommitCandidate,
    ScanResult,
} from './types.js';

const DEFAULT_CAP = 20;

function git(repoDir: string, args: string[]): string {
    return execFileSync('git', ['-C', repoDir, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 8 * 1024 * 1024,
    }).trim();
}

function gitOk(repoDir: string, args: string[]): string | null {
    try {
        return git(repoDir, args);
    } catch {
        return null;
    }
}

function resolveOwnerRepo(repoDir: string, label: string): { owner: string; repo: string } {
    const url = gitOk(repoDir, ['remote', 'get-url', 'origin']) ?? '';
    const m =
        url.match(/github\.com[:/]([^/]+)\/([^/.]+)/i) ||
        url.match(/[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/);
    if (m) {
        return { owner: m[1], repo: m[2].replace(/\.git$/, '') };
    }
    return { owner: 'local', repo: label === '.' ? basename(repoDir) : label };
}

function listShas(repoDir: string, range: string, cap: number): string[] {
    const out = gitOk(repoDir, ['rev-list', `--max-count=${cap}`, range]);
    if (!out) {
        return [];
    }
    return out.split('\n').filter(Boolean);
}

function commitMeta(
    repoDir: string,
    sha: string,
): {
    subject: string;
    body: string;
    authorLogin: string;
    committedAt: string;
} | null {
    const raw = gitOk(repoDir, ['show', '-s', '--format=%s%x00%b%x00%an%x00%aI', sha]);
    if (!raw) {
        return null;
    }
    const [subject, body, authorLogin, committedAt] = raw.split('\0');
    return {
        subject: subject ?? '',
        body: body ?? '',
        authorLogin: (authorLogin ?? 'unknown').trim() || 'unknown',
        committedAt: committedAt ?? new Date().toISOString(),
    };
}

function commitFiles(repoDir: string, sha: string): AdmissionChangedFile[] {
    // --root: first commit in a repo has no parent; without it numstat is empty → false empty_diff
    const numstat = gitOk(repoDir, [
        'diff-tree',
        '--no-commit-id',
        '--numstat',
        '-r',
        '--root',
        sha,
    ]);
    if (!numstat) {
        return [];
    }
    const files: AdmissionChangedFile[] = [];
    for (const line of numstat.split('\n')) {
        if (!line.trim()) {
            continue;
        }
        const parts = line.split('\t');
        if (parts.length < 3) {
            continue;
        }
        const [a, d, path] = parts;
        const additions = a === '-' ? 0 : Number.parseInt(a, 10) || 0;
        const deletions = d === '-' ? 0 : Number.parseInt(d, 10) || 0;
        files.push({
            path,
            additions,
            deletions,
            changes: additions + deletions,
        });
    }
    return files;
}

/**
 * Only commits not yet on the tracking remote (`@{upstream}..HEAD`).
 * No upstream / fully synced → empty (do not dump local history).
 * Optional review cursor further narrows to commits after the last reviewed tip.
 */
function resolveScanRange(repoDir: string, cursor: string | undefined, cap: number): string[] {
    const upstream = gitOk(repoDir, ['rev-parse', '--abbrev-ref', '@{upstream}']);
    if (!upstream) {
        return [];
    }
    let shas = listShas(repoDir, '@{upstream}..HEAD', cap);
    if (cursor && gitOk(repoDir, ['cat-file', '-e', `${cursor}^{commit}`]) !== null) {
        const afterCursor = new Set(listShas(repoDir, `${cursor}..HEAD`, Math.max(cap * 2, 40)));
        shas = shas.filter((sha) => afterCursor.has(sha));
    }
    return shas;
}

/** Mark queued items that are already on upstream as done (synced — hide from inbox). */
export function pruneSyncedQueued(store: ReviewInboxStore): number {
    let n = 0;
    for (const item of listQueued(store)) {
        if (!item.repoDir) {
            continue;
        }
        if (gitCommitIsOnUpstream(item.repoDir, item.sha) !== 'on-upstream') {
            continue;
        }
        setItemStatus(store, item.id, 'done');
        n += 1;
    }
    return n;
}

export function collectCommitCandidates(
    workspaceRoot: string,
    opts: {
        cursors: Record<string, string>;
        capPerRepo?: number;
        excludeNames?: string[];
    },
): ScanCommitCandidate[] {
    const cap = opts.capPerRepo ?? DEFAULT_CAP;
    const repos = discoverWorkspaceRepos(workspaceRoot, opts.excludeNames ?? []);
    const out: ScanCommitCandidate[] = [];
    for (const repo of repos) {
        if (repo.label === '.') {
            // meta root usually noisy; skip unless it has a real upstream delta
        }
        const shas = resolveScanRange(repo.dir, opts.cursors[repo.label], cap);
        const { owner, repo: name } = resolveOwnerRepo(repo.dir, repo.label);
        for (const sha of shas) {
            const meta = commitMeta(repo.dir, sha);
            if (!meta) {
                continue;
            }
            const files = commitFiles(repo.dir, sha);
            out.push({
                repoLabel: repo.label,
                repoDir: repo.dir,
                owner,
                repo: name,
                sha,
                subject: meta.subject,
                body: `${meta.subject}\n\n${meta.body}`.trim(),
                authorLogin: meta.authorLogin,
                authorType: 'User',
                committedAt: meta.committedAt,
                files,
            });
        }
    }
    return out;
}

export interface RunScanOptions {
    workspaceRoot: string;
    home?: string;
    capPerRepo?: number;
    /** When true, skip names from `.ww-workspace-skip.json` under tool id `wb` or `wt`. */
    applySkipFile?: boolean;
}

export function runReviewScan(opts: RunScanOptions): ScanResult {
    const skip = opts.applySkipFile !== false ? loadSkipFile(opts.workspaceRoot) : { skip: {} };
    const exclude = [
        ...((skip.skip?.wb as string[] | undefined) ?? []),
        ...((skip.skip?.wt as string[] | undefined) ?? []),
    ];
    const store = loadReviewInbox(opts.home);
    const prunedSynced = pruneSyncedQueued(store);
    const known = new Set(store.items.map((i) => i.id));
    const candidates = collectCommitCandidates(opts.workspaceRoot, {
        cursors: store.cursors,
        capPerRepo: opts.capPerRepo,
        excludeNames: exclude,
    });
    const rules = defaultAdmissionRules();
    const now = new Date().toISOString();
    let queued = 0;
    let skipped = 0;
    let alreadyKnown = 0;
    const newQueuedIds: string[] = [];
    const touched: ReviewInboxItem[] = [];

    for (const c of candidates) {
        const id = itemId(c.repoLabel, c.sha);
        if (known.has(id)) {
            alreadyKnown += 1;
            continue;
        }
        const ctx = admissionContextFromCommit(
            c.owner,
            c.repo,
            {
                message: c.body || c.subject,
                authorLogin: c.authorLogin,
                authorType: c.authorType,
            },
            c.files,
        );
        const decision = evaluateAdmission(ctx, rules);
        const base: ReviewInboxItem = {
            id,
            repoLabel: c.repoLabel,
            repoDir: c.repoDir,
            sha: c.sha,
            shortSha: c.sha.slice(0, 7),
            subject: c.subject,
            author: c.authorLogin,
            committedAt: c.committedAt,
            status: 'queued',
            additions: c.files.reduce((s, f) => s + f.additions, 0),
            deletions: c.files.reduce((s, f) => s + f.deletions, 0),
            filesChanged: c.files.length,
            createdAt: now,
            updatedAt: now,
        };
        if (decision.ignore && decision.ruleId) {
            base.status = 'skipped';
            base.skipReason = formatAdmissionIgnoreReason(decision.ruleId, decision.summary);
            skipped += 1;
        } else {
            queued += 1;
            newQueuedIds.push(id);
        }
        upsertItem(store, base);
        known.add(id);
        touched.push(base);
    }

    saveReviewInbox(store, opts.home);
    const repos = discoverWorkspaceRepos(opts.workspaceRoot, exclude);
    return {
        scannedRepos: repos.length,
        considered: candidates.length,
        queued,
        skipped,
        alreadyKnown,
        prunedSynced,
        newQueuedIds,
        items: touched,
    };
}
