import type { AdmissionChangedFile, AdmissionPrContext } from './admission.js';

/** Commit fields needed to build an admission context (local scan / Bearer enqueue). */
export interface CommitAdmissionInput {
    message: string;
    authorLogin: string;
    authorType: string;
}

/**
 * Map a local (or GitHub) commit into the same {@link AdmissionPrContext} shape
 * rev1 uses for Bearer enqueue (`admissionContextFromCommit`).
 */
export function admissionContextFromCommit(
    owner: string,
    repo: string,
    commit: CommitAdmissionInput,
    changedFiles?: AdmissionChangedFile[] | null,
): AdmissionPrContext {
    const message = commit.message;
    const title = message.split('\n')[0]?.trim() ?? '';
    return {
        title,
        body: message,
        baseRef: '',
        headRef: '',
        authorLogin: commit.authorLogin,
        authorType: commit.authorType,
        labels: [],
        repo: `${owner}/${repo}`,
        draft: false,
        action: 'enqueue',
        baseIsDefault: false,
        changedFileCount: Array.isArray(changedFiles) ? changedFiles.length : undefined,
        additions: Array.isArray(changedFiles)
            ? changedFiles.reduce((sum, file) => sum + file.additions, 0)
            : undefined,
        deletions: Array.isArray(changedFiles)
            ? changedFiles.reduce((sum, file) => sum + file.deletions, 0)
            : undefined,
        files: changedFiles === undefined ? undefined : changedFiles,
        filesUnavailable: changedFiles === null,
    };
}
