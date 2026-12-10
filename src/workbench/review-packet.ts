import type { ReviewInboxItem } from './types.js';

/** Build the OpenCode handoff packet for a confirmed review batch. */
export function buildReviewPacket(items: ReviewInboxItem[], workspaceRoot: string | null): string {
    const byRepo = new Map<string, ReviewInboxItem[]>();
    for (const item of items) {
        const list = byRepo.get(item.repoDir) ?? [];
        list.push(item);
        byRepo.set(item.repoDir, list);
    }

    const lines: string[] = [];
    lines.push('# ww workbench — review batch');
    lines.push('');
    lines.push('You are reviewing local commits the human just approved.');
    lines.push(
        'For **each** SHA below, run OpenCode built-in `/review <sha>` (commit-hash mode → `git show`).',
    );
    lines.push('Work in the listed repo directory (`cd` first). Do not review unrelated commits.');
    lines.push('After each review, summarize findings briefly. Do not push or deploy.');
    lines.push('');
    if (workspaceRoot) {
        lines.push(`Workspace root: \`${workspaceRoot}\``);
        lines.push('');
    }
    lines.push('## Commits');
    lines.push('');
    for (const [repoDir, repoItems] of byRepo) {
        lines.push(`### ${repoItems[0]?.repoLabel ?? repoDir}`);
        lines.push(`- directory: \`${repoDir}\``);
        for (const item of repoItems) {
            lines.push(
                `- \`${item.sha}\` — ${item.subject} (${item.author}, ${item.filesChanged ?? '?'} files, +${item.additions ?? 0}/-${item.deletions ?? 0})`,
            );
        }
        lines.push('');
    }
    lines.push('## Checklist');
    lines.push('');
    lines.push('1. `cd` into each directory');
    lines.push('2. `/review <full-sha>` for every SHA in that repo');
    lines.push('3. Report bugs/structure issues only; skip speculative noise');
    lines.push('');
    return lines.join('\n');
}
