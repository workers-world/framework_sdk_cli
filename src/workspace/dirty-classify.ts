import { execFileSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    readdirSync,
    readFileSync,
    rmdirSync,
    rmSync,
    type Stats,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { discoverWorkspaceRepos } from './discover-repos.js';

/** 脏路径分桶：junk 可自动点渲；其余只报告、不 stash、不自动 commit */
export type DirtyBucket = 'junk' | 'generated' | 'localDev' | 'realWork';

export interface PorcelainEntry {
    /** 两位 porcelain 状态，如 `??` / ` M` / `M ` */
    status: string;
    path: string;
    untracked: boolean;
}

export interface ClassifiedDirtyPath {
    path: string;
    status: string;
    untracked: boolean;
    bucket: DirtyBucket;
}

export interface DirtyInspection {
    entries: ClassifiedDirtyPath[];
    counts: Record<DirtyBucket, number>;
    /** 非 junk 仍脏 */
    dirty: boolean;
    detail: string;
}

export interface HealJunkResult {
    removed: string[];
    dryRun: boolean;
}

export interface WorkspaceHealItem {
    label: string;
    removed: string[];
}

const JUNK_DIR_NAMES = new Set([
    '__pycache__',
    '.vitest-cache',
    '.idea',
    '.wrangler',
    'coverage',
    'node_modules',
]);

const GENERATED_PATHS = new Set(['.github/workflows/ci-transient-rematch.yml']);

const FILE_SDK_RE = /file:[^"' \n]*framework_sdk_/;

function emptyCounts(): Record<DirtyBucket, number> {
    return { junk: 0, generated: 0, localDev: 0, realWork: 0 };
}

function gitStatusPorcelain(dir: string): string {
    try {
        return execFileSync('git', ['-C', dir, 'status', '--porcelain'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch {
        return '';
    }
}

/** 去掉 git 对含空格/特殊字符路径的 C 风格引号 */
export function unquoteGitPath(raw: string): string {
    const s = raw.trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
        return s
            .slice(1, -1)
            .replace(/\\([ntr"\\])/g, (_, ch: string) => {
                if (ch === 'n') {
                    return '\n';
                }
                if (ch === 't') {
                    return '\t';
                }
                if (ch === 'r') {
                    return '\r';
                }
                return ch;
            })
            .replace(/\\([0-7]{3})/g, (_, oct: string) =>
                String.fromCharCode(Number.parseInt(oct, 8)),
            );
    }
    return s;
}

export function parsePorcelainLine(line: string): PorcelainEntry | null {
    if (line.length < 4) {
        return null;
    }
    const status = line.slice(0, 2);
    let rest = line.slice(3);
    const arrow = rest.indexOf(' -> ');
    if (arrow >= 0) {
        rest = rest.slice(arrow + 4);
    }
    const path = unquoteGitPath(rest);
    if (!path) {
        return null;
    }
    return { status, path, untracked: status === '??' };
}

export function parsePorcelain(porcelain: string): PorcelainEntry[] {
    const out: PorcelainEntry[] = [];
    for (const line of porcelain.split('\n')) {
        if (!line) {
            continue;
        }
        const parsed = parsePorcelainLine(line);
        if (parsed) {
            out.push(parsed);
        }
    }
    return out;
}

function pathSegments(rel: string): string[] {
    return rel.replace(/\\/g, '/').split('/').filter(Boolean);
}

function basenameOf(rel: string): string {
    const segs = pathSegments(rel);
    return segs[segs.length - 1] ?? rel;
}

function normalizeRel(rel: string): string {
    return rel.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 路径是否命中 junk catalog（不论 tracked/untracked） */
export function isJunkPath(rel: string): boolean {
    const norm = normalizeRel(rel);
    if (!norm) {
        return false;
    }
    const segs = pathSegments(norm);
    if (segs.some((s) => JUNK_DIR_NAMES.has(s))) {
        return true;
    }
    const base = basenameOf(norm);
    if (base === '.DS_Store' || base.endsWith('.pyc') || base.endsWith('.drawio.bkp')) {
        return true;
    }
    return false;
}

function packageJsonLooksLocalDev(repoDir: string): boolean {
    const pkgPath = join(repoDir, 'package.json');
    if (!existsSync(pkgPath)) {
        return false;
    }
    try {
        return FILE_SDK_RE.test(readFileSync(pkgPath, 'utf8'));
    } catch {
        return false;
    }
}

export function classifyDirtyPath(entry: PorcelainEntry, repoDir: string): DirtyBucket {
    // 只把未跟踪 junk 当可自动点渲；tracked 改动即使路径像缓存也算真实工作
    if (entry.untracked && isJunkPath(entry.path)) {
        return 'junk';
    }
    const norm = normalizeRel(entry.path);
    if (GENERATED_PATHS.has(norm)) {
        return 'generated';
    }
    if (norm === 'package-lock.json') {
        return 'localDev';
    }
    if (norm === 'package.json' && packageJsonLooksLocalDev(repoDir)) {
        return 'localDev';
    }
    return 'realWork';
}

function isInsideRepo(repoDir: string, rel: string): boolean {
    const root = resolve(repoDir);
    const target = resolve(repoDir, rel);
    return target === root || target.startsWith(root + sep);
}

function toPosixRel(rel: string): string {
    return rel.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** git 默认把整棵未跟踪目录收成一行；展开后才能认出夹在中间的 junk */
function expandUntrackedEntries(repoDir: string, entries: PorcelainEntry[]): PorcelainEntry[] {
    const out: PorcelainEntry[] = [];
    for (const entry of entries) {
        if (!entry.untracked || isJunkPath(entry.path) || !isInsideRepo(repoDir, entry.path)) {
            out.push(entry);
            continue;
        }
        const abs = join(repoDir, entry.path);
        let isDir = false;
        try {
            isDir = lstatSync(abs).isDirectory();
        } catch {
            out.push(entry);
            continue;
        }
        if (!isDir) {
            out.push(entry);
            continue;
        }
        const nested = walkUntrackedTree(repoDir, toPosixRel(entry.path));
        if (nested.length === 0) {
            out.push(entry);
            continue;
        }
        out.push(...nested);
    }
    return out;
}

function walkUntrackedTree(repoDir: string, relDir: string): PorcelainEntry[] {
    const absDir = join(repoDir, relDir);
    const out: PorcelainEntry[] = [];
    let names: string[] = [];
    try {
        names = readdirSync(absDir);
    } catch {
        return out;
    }
    for (const name of names) {
        const rel = `${relDir}/${name}`;
        if (!isInsideRepo(repoDir, rel)) {
            continue;
        }
        const abs = join(repoDir, rel);
        let st: Stats;
        try {
            st = lstatSync(abs);
        } catch {
            continue;
        }
        if (st.isSymbolicLink()) {
            out.push({ status: '??', path: rel, untracked: true });
            continue;
        }
        if (st.isDirectory()) {
            if (isJunkPath(rel)) {
                out.push({ status: '??', path: `${rel}/`, untracked: true });
                continue;
            }
            out.push(...walkUntrackedTree(repoDir, rel));
            continue;
        }
        out.push({ status: '??', path: rel, untracked: true });
    }
    return out;
}

function listPorcelainEntries(dir: string): PorcelainEntry[] {
    return expandUntrackedEntries(dir, parsePorcelain(gitStatusPorcelain(dir)));
}

function pruneEmptyUntrackedParents(repoDir: string, relPath: string): void {
    let current = dirname(toPosixRel(relPath));
    while (current && current !== '.' && current !== '/') {
        if (!isInsideRepo(repoDir, current)) {
            break;
        }
        const abs = join(repoDir, current);
        try {
            const names = readdirSync(abs);
            if (names.length > 0) {
                break;
            }
            rmdirSync(abs);
        } catch {
            break;
        }
        current = dirname(current);
    }
}

/**
 * 删除未跟踪 junk。tracked 文件不动。dryRun 只列出、不删。
 */
export function healUntrackedJunk(dir: string, opts: { dryRun?: boolean } = {}): HealJunkResult {
    const dryRun = opts.dryRun === true;
    const removed: string[] = [];
    for (const entry of listPorcelainEntries(dir)) {
        if (!entry.untracked || !isJunkPath(entry.path)) {
            continue;
        }
        if (!isInsideRepo(dir, entry.path)) {
            continue;
        }
        const abs = join(dir, entry.path);
        if (!existsSync(abs)) {
            continue;
        }
        removed.push(entry.path);
        if (dryRun) {
            continue;
        }
        try {
            const st = lstatSync(abs);
            rmSync(abs, { recursive: st.isDirectory(), force: true });
            pruneEmptyUntrackedParents(dir, entry.path);
        } catch {
            // 删失败留给后续 porcelain 仍脏
        }
    }
    return { removed, dryRun };
}

export function inspectRepoDirty(
    dir: string,
    opts: { ignoreJunk?: boolean } = {},
): DirtyInspection {
    const ignoreJunk = opts.ignoreJunk !== false;
    const entries: ClassifiedDirtyPath[] = [];
    const counts = emptyCounts();
    for (const raw of listPorcelainEntries(dir)) {
        const bucket = classifyDirtyPath(raw, dir);
        counts[bucket] += 1;
        if (ignoreJunk && bucket === 'junk') {
            continue;
        }
        entries.push({
            path: raw.path,
            status: raw.status,
            untracked: raw.untracked,
            bucket,
        });
    }
    const dirty = entries.length > 0;
    return {
        entries,
        counts,
        dirty,
        detail: formatDirtySkipDetail(entries),
    };
}

const PATH_PREVIEW_LIMIT = 4;

export function formatDirtySkipDetail(entries: ClassifiedDirtyPath[]): string {
    const parts: string[] = [];
    for (const bucket of ['realWork', 'generated', 'localDev'] as const) {
        const n = entries.filter((e) => e.bucket === bucket).length;
        if (n > 0) {
            parts.push(`${bucket}=${n}`);
        }
    }
    const shown = entries.slice(0, PATH_PREVIEW_LIMIT).map((e) => e.path);
    const extra =
        entries.length > PATH_PREVIEW_LIMIT ? ` +${entries.length - PATH_PREVIEW_LIMIT}` : '';
    const pathBit = shown.length > 0 ? ` ${shown.join(', ')}${extra}` : '';
    const bucketBit = parts.length > 0 ? ` (${parts.join(' ')})` : '';
    return `dirty${bucketBit}${pathBit}`.trim();
}

function displayRepoLabel(label: string): string {
    return label === '.' ? 'meta-root' : label;
}

/**
 * 扫工作区各仓，点渲 untracked junk。无 junk 则静默。
 */
export function healWorkspaceJunk(
    workspaceRoot: string,
    opts: {
        dryRun?: boolean;
        excludeNames?: string[];
        write?: (line: string) => void;
    } = {},
): WorkspaceHealItem[] {
    const dryRun = opts.dryRun === true;
    const write = opts.write;
    const items: WorkspaceHealItem[] = [];
    for (const repo of discoverWorkspaceRepos(workspaceRoot, opts.excludeNames ?? [])) {
        const { removed } = healUntrackedJunk(repo.dir, { dryRun });
        if (removed.length === 0) {
            continue;
        }
        const label = displayRepoLabel(repo.label);
        items.push({ label, removed });
        if (write) {
            const verb = dryRun ? 'WOULD_HEAL' : 'heal junk';
            write(`${verb}: ${label} (${removed.join(', ')})`);
        }
    }
    return items;
}

export function stripHealFlags(args: string[]): { rest: string[]; noHeal: boolean } {
    const rest: string[] = [];
    let noHeal = false;
    for (const a of args) {
        if (a === '--no-heal') {
            noHeal = true;
            continue;
        }
        rest.push(a);
    }
    return { rest, noHeal };
}
