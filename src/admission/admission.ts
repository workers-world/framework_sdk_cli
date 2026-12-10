/**
 * PR admission gate. Rules come from the `REV1_ADMISSION_RULES` Workers var
 * (`{ "rules": Rule[] }`). This module does not embed a rule table.
 * Invalid JSON/schema → caller enqueues (no admission ignore). A regex that
 * fails to compile, or a files leaf whose list is unavailable, does not match.
 */

const MAX_JSON_CHARS = 32_000;
const MAX_RULES = 50;
const MAX_NODES = 200;
const MAX_DEPTH = 12;
const MAX_CLAUSES = 30;
const MAX_STRING_VALUE = 1000;
const MAX_REGEX_SOURCE = 200;
const MAX_QUANTIFIERS = 20;
const MAX_NAME_ENTRIES = 50;
const MAX_PATH_CHARS = 512;
const MAX_SUMMARY = 160;

const STRING_FIELDS = [
    'title',
    'body',
    'base.ref',
    'head.ref',
    'author.login',
    'author.type',
    'label',
    'repo',
    'action',
] as const;

const STRING_OPS = ['eq', 'neq', 'contains', 'startsWith', 'endsWith', 'regex', 'glob'] as const;

const BOOL_FIELDS = ['draft', 'base_is_default'] as const;

const CMP_KEYS = ['eq', 'lt', 'lte', 'gt', 'gte'] as const;

const NAME_SET_KEYS = [
    'includes',
    'includesGlob',
    'only',
    'onlyGlob',
    'noneOf',
    'noneOfGlob',
] as const;

const FILE_KEYS = [
    ...NAME_SET_KEYS,
    'count',
    'additions',
    'deletions',
    'changes',
    'patchLineRegex',
] as const;

type StringField = (typeof STRING_FIELDS)[number];
type StringOp = (typeof STRING_OPS)[number];
type BoolField = (typeof BOOL_FIELDS)[number];
type FileStatKey = 'count' | 'additions' | 'deletions' | 'changes';

export interface NumericCmp {
    eq?: number;
    lt?: number;
    lte?: number;
    gt?: number;
    gte?: number;
}

interface NameSetSpec {
    includes?: string[];
    includesGlob?: string[];
    only?: string[];
    onlyGlob?: string[];
    noneOf?: string[];
    noneOfGlob?: string[];
}

interface FilesSpec extends NameSetSpec {
    count?: NumericCmp;
    additions?: NumericCmp;
    deletions?: NumericCmp;
    changes?: NumericCmp;
    /** Every `+`/`-` hunk content line in each changed file must match one pattern. */
    patchLineRegex?: string[];
}

export interface AdmissionChangedFile {
    path: string;
    additions: number;
    deletions: number;
    changes: number;
    /** GitHub unified diff when the list-files API returned it. */
    patch?: string;
}

/** Webhook metadata plus an optional changed-file list (loaded only when a leaf needs it). */
export interface AdmissionPrContext {
    title: string;
    body: string;
    baseRef: string;
    headRef: string;
    authorLogin: string;
    authorType: string;
    labels: string[];
    /** `owner/name`. */
    repo: string;
    draft: boolean;
    action: string;
    baseIsDefault: boolean;
    /** `pull_request.changed_files` when the payload has it. */
    changedFileCount?: number;
    /** `pull_request.additions` when the payload has it. */
    additions?: number;
    /** `pull_request.deletions` when the payload has it. */
    deletions?: number;
    /**
     * undefined = not loaded. null = load failed.
     * An empty array is a successful load of zero files.
     */
    files?: AdmissionChangedFile[] | null;
    filesUnavailable?: boolean;
}

type AdmissionCond =
    | { kind: 'and'; conds: AdmissionCond[] }
    | { kind: 'or'; conds: AdmissionCond[] }
    | { kind: 'not'; cond: AdmissionCond }
    | { kind: 'string'; field: StringField; op: StringOp; value: string; insensitive: boolean }
    | { kind: 'bool'; field: BoolField; op: 'eq' | 'neq'; value: boolean }
    | { kind: 'files'; spec: FilesSpec }
    | { kind: 'labels'; spec: NameSetSpec };

export interface AdmissionRule {
    id: string;
    enabled: boolean;
    when: AdmissionCond;
}

export type ParseAdmissionResult =
    | { ok: true; rules: AdmissionRule[] }
    | { ok: false; error: string };

export interface AdmissionDecision {
    ignore: boolean;
    ruleId?: string;
    summary?: string;
}

export interface AdmissionEvalHooks {
    onWarn?: (message: string) => void;
}

type Tri = { t: 'bool'; value: boolean; summary?: string } | { t: 'need' } | { t: 'unavailable' };

interface EvalHooks {
    onWarn?: (message: string) => void;
    warned: Set<string>;
}

type ParseState = { nodes: number };

export function formatAdmissionIgnoreReason(ruleId: string, summary?: string): string {
    const base = `admission_rule:${ruleId}`;
    if (!summary) {
        return base;
    }
    const clean = summary.replace(/[\r\n]+/g, ' ').trim();
    if (!clean) {
        return base;
    }
    return `${base}:${clean}`;
}

export function parseAdmissionRules(raw: string | undefined): ParseAdmissionResult {
    if (raw === undefined || raw.trim() === '') {
        return { ok: true, rules: [] };
    }
    if (raw.length > MAX_JSON_CHARS) {
        return { ok: false, error: `admission rules JSON exceeds ${MAX_JSON_CHARS} characters` };
    }
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `invalid JSON: ${message}` };
    }
    if (!isPlainObject(value)) {
        return { ok: false, error: 'admission rules must be an object' };
    }
    const extra = unknownKey(value, ['rules']);
    if (extra) {
        return { ok: false, error: `unknown key ${extra}` };
    }
    if (!Array.isArray(value.rules)) {
        return { ok: false, error: 'rules must be an array' };
    }
    if (value.rules.length > MAX_RULES) {
        return { ok: false, error: `at most ${MAX_RULES} rules` };
    }
    const state: ParseState = { nodes: 0 };
    const rules: AdmissionRule[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < value.rules.length; i++) {
        const parsed = parseRule(value.rules[i], state, `rules[${i}]`);
        if ('error' in parsed) {
            return { ok: false, error: parsed.error };
        }
        if (seen.has(parsed.rule.id)) {
            return { ok: false, error: `duplicate rule id ${parsed.rule.id}` };
        }
        seen.add(parsed.rule.id);
        rules.push(parsed.rule);
    }
    return { ok: true, rules };
}

/**
 * True when some enabled rule cannot be decided without the changed-file list.
 * A definite hit on an earlier rule returns false (no fetch).
 */
export function admissionNeedsChangedFiles(
    ctx: AdmissionPrContext,
    rules: readonly AdmissionRule[],
): boolean {
    for (const rule of rules) {
        if (!rule.enabled) {
            continue;
        }
        const result = evalCond(rule.when, ctx, 'probe', undefined);
        if (result.t === 'bool' && result.value) {
            return false;
        }
        if (result.t === 'need') {
            return true;
        }
    }
    return false;
}

export function evaluateAdmission(
    ctx: AdmissionPrContext,
    rules: readonly AdmissionRule[],
    hooks?: AdmissionEvalHooks,
): AdmissionDecision {
    const evalHooks: EvalHooks = { onWarn: hooks?.onWarn, warned: new Set() };
    for (const rule of rules) {
        if (!rule.enabled) {
            continue;
        }
        const probed = evalCond(rule.when, ctx, 'probe', evalHooks);
        const result = probed.t === 'need' ? evalCond(rule.when, ctx, 'final', evalHooks) : probed;
        if (result.t === 'bool' && result.value) {
            return { ignore: true, ruleId: rule.id, summary: result.summary };
        }
    }
    return { ignore: false };
}

function parseRule(
    value: unknown,
    state: ParseState,
    path: string,
): { rule: AdmissionRule } | { error: string } {
    if (!isPlainObject(value)) {
        return { error: `${path} must be an object` };
    }
    const extra = unknownKey(value, ['id', 'enabled', 'when']);
    if (extra) {
        return { error: `${path}.${extra} is not allowed` };
    }
    if (typeof value.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(value.id)) {
        return { error: `${path}.id must be a short token` };
    }
    let enabled = true;
    if ('enabled' in value) {
        if (typeof value.enabled !== 'boolean') {
            return { error: `${path}.enabled must be a boolean` };
        }
        enabled = value.enabled;
    }
    if (!('when' in value)) {
        return { error: `${path}.when is required` };
    }
    const when = parseCond(value.when, state, `${path}.when`, 0);
    if ('error' in when) {
        return when;
    }
    return { rule: { id: value.id, enabled, when: when.cond } };
}

function parseCond(
    value: unknown,
    state: ParseState,
    path: string,
    depth: number,
): { cond: AdmissionCond } | { error: string } {
    state.nodes += 1;
    if (state.nodes > MAX_NODES) {
        return { error: `${path}: too many condition nodes` };
    }
    if (depth > MAX_DEPTH) {
        return { error: `${path}: condition tree too deep` };
    }
    if (!isPlainObject(value)) {
        return { error: `${path} must be an object` };
    }
    if ('and' in value) {
        return parseGroup('and', value, state, path, depth);
    }
    if ('or' in value) {
        return parseGroup('or', value, state, path, depth);
    }
    if ('not' in value) {
        if (unknownKey(value, ['not'])) {
            return { error: `${path} not-node has extra keys` };
        }
        const inner = parseCond(value.not, state, `${path}.not`, depth + 1);
        if ('error' in inner) {
            return inner;
        }
        return { cond: { kind: 'not', cond: inner.cond } };
    }
    if ('field' in value) {
        return parseField(value, path);
    }
    if ('files' in value) {
        if (unknownKey(value, ['files'])) {
            return { error: `${path} files-node has extra keys` };
        }
        const spec = parseFiles(value.files, `${path}.files`);
        if ('error' in spec) {
            return spec;
        }
        return { cond: { kind: 'files', spec: spec.spec } };
    }
    if ('labels' in value) {
        if (unknownKey(value, ['labels'])) {
            return { error: `${path} labels-node has extra keys` };
        }
        const spec = parseNameSet(value.labels, `${path}.labels`);
        if ('error' in spec) {
            return spec;
        }
        return { cond: { kind: 'labels', spec: spec.spec } };
    }
    return { error: `${path} is not a condition` };
}

function parseGroup(
    kind: 'and' | 'or',
    value: Record<string, unknown>,
    state: ParseState,
    path: string,
    depth: number,
): { cond: AdmissionCond } | { error: string } {
    if (unknownKey(value, [kind])) {
        return { error: `${path} ${kind}-node has extra keys` };
    }
    const list = value[kind];
    if (!Array.isArray(list) || list.length === 0) {
        return { error: `${path}.${kind} must be a non-empty array` };
    }
    if (list.length > MAX_CLAUSES) {
        return { error: `${path}.${kind} has too many clauses` };
    }
    const conds: AdmissionCond[] = [];
    for (let i = 0; i < list.length; i++) {
        const parsed = parseCond(list[i], state, `${path}.${kind}[${i}]`, depth + 1);
        if ('error' in parsed) {
            return parsed;
        }
        conds.push(parsed.cond);
    }
    return { cond: { kind, conds } };
}

function parseField(
    value: Record<string, unknown>,
    path: string,
): { cond: AdmissionCond } | { error: string } {
    const extra = unknownKey(value, ['field', 'op', 'value', 'i']);
    if (extra) {
        return { error: `${path}.${extra} is not allowed` };
    }
    if (typeof value.field !== 'string') {
        return { error: `${path}.field must be a string` };
    }
    if (isBoolField(value.field)) {
        return parseBoolField(value, value.field, path);
    }
    if (!isStringField(value.field)) {
        return { error: `${path}.field is not supported` };
    }
    if (typeof value.op !== 'string' || !isStringOp(value.op)) {
        return { error: `${path}.op is not supported` };
    }
    if (typeof value.value !== 'string' || value.value.length > MAX_STRING_VALUE) {
        return { error: `${path}.value must be a string` };
    }
    let insensitive = false;
    if ('i' in value) {
        if (typeof value.i !== 'boolean') {
            return { error: `${path}.i must be a boolean` };
        }
        insensitive = value.i;
    }
    return {
        cond: {
            kind: 'string',
            field: value.field,
            op: value.op,
            value: value.value,
            insensitive,
        },
    };
}

function parseBoolField(
    value: Record<string, unknown>,
    field: BoolField,
    path: string,
): { cond: AdmissionCond } | { error: string } {
    if ('i' in value) {
        return { error: `${path}.i is not valid for ${field}` };
    }
    if (value.op !== 'eq' && value.op !== 'neq') {
        return { error: `${path}.op is not supported for ${field}` };
    }
    if (typeof value.value !== 'boolean') {
        return { error: `${path}.value must be a boolean` };
    }
    return { cond: { kind: 'bool', field, op: value.op, value: value.value } };
}

function parseFiles(value: unknown, path: string): { spec: FilesSpec } | { error: string } {
    if (!isPlainObject(value)) {
        return { error: `${path} must be an object` };
    }
    const extra = unknownKey(value, FILE_KEYS);
    if (extra) {
        return { error: `${path}.${extra} is not supported` };
    }
    const names = parseNameSetKeys(value, path);
    if ('error' in names) {
        return names;
    }
    const spec: FilesSpec = { ...names.spec };
    for (const key of ['count', 'additions', 'deletions', 'changes'] as const) {
        if (!(key in value)) {
            continue;
        }
        const cmp = parseCmp(value[key], `${path}.${key}`);
        if ('error' in cmp) {
            return cmp;
        }
        spec[key] = cmp.cmp;
    }
    if ('patchLineRegex' in value) {
        const patterns = parseRegexList(value.patchLineRegex, `${path}.patchLineRegex`);
        if ('error' in patterns) {
            return patterns;
        }
        spec.patchLineRegex = patterns.patterns;
    }
    if (
        !hasNameSet(spec) &&
        !spec.count &&
        !spec.additions &&
        !spec.deletions &&
        !spec.changes &&
        !(spec.patchLineRegex?.length ?? 0)
    ) {
        return { error: `${path} must set a path, numeric, or patchLineRegex matcher` };
    }
    return { spec };
}

function parseNameSet(value: unknown, path: string): { spec: NameSetSpec } | { error: string } {
    if (!isPlainObject(value)) {
        return { error: `${path} must be an object` };
    }
    const extra = unknownKey(value, NAME_SET_KEYS);
    if (extra) {
        return { error: `${path}.${extra} is not supported` };
    }
    const names = parseNameSetKeys(value, path);
    if ('error' in names) {
        return names;
    }
    if (!hasNameSet(names.spec)) {
        return { error: `${path} must set a label matcher` };
    }
    return names;
}

function parseNameSetKeys(
    value: Record<string, unknown>,
    path: string,
): { spec: NameSetSpec } | { error: string } {
    const spec: NameSetSpec = {};
    for (const key of NAME_SET_KEYS) {
        if (!(key in value)) {
            continue;
        }
        const items = parseStringList(value[key], `${path}.${key}`);
        if ('error' in items) {
            return items;
        }
        spec[key] = items.items;
    }
    return { spec };
}

function parseStringList(value: unknown, path: string): { items: string[] } | { error: string } {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_NAME_ENTRIES) {
        return { error: `${path} must be a non-empty string array` };
    }
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item !== 'string' || item.length === 0 || item.length > MAX_PATH_CHARS) {
            return { error: `${path}[${i}] must be a non-empty string` };
        }
        items.push(item);
    }
    return { items };
}

function parseRegexList(value: unknown, path: string): { patterns: string[] } | { error: string } {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_NAME_ENTRIES) {
        return { error: `${path} must be a non-empty string array` };
    }
    const patterns: string[] = [];
    for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item !== 'string' || item.length === 0 || item.length > MAX_REGEX_SOURCE) {
            return { error: `${path}[${i}] must be a non-empty regex string` };
        }
        patterns.push(item);
    }
    return { patterns };
}

function parseCmp(value: unknown, path: string): { cmp: NumericCmp } | { error: string } {
    if (!isPlainObject(value)) {
        return { error: `${path} must be an object` };
    }
    const extra = unknownKey(value, CMP_KEYS);
    if (extra) {
        return { error: `${path}.${extra} is not a comparator` };
    }
    const cmp: NumericCmp = {};
    let any = false;
    for (const key of CMP_KEYS) {
        if (!(key in value)) {
            continue;
        }
        const n = value[key];
        if (typeof n !== 'number' || !Number.isFinite(n)) {
            return { error: `${path}.${key} must be a finite number` };
        }
        cmp[key] = n;
        any = true;
    }
    if (!any) {
        return { error: `${path} needs a comparator` };
    }
    return { cmp };
}

function evalCond(
    cond: AdmissionCond,
    ctx: AdmissionPrContext,
    mode: 'probe' | 'final',
    hooks: EvalHooks | undefined,
): Tri {
    switch (cond.kind) {
        case 'and':
            return evalAnd(cond.conds, ctx, mode, hooks);
        case 'or':
            return evalOr(cond.conds, ctx, mode, hooks);
        case 'not':
            return evalNot(cond.cond, ctx, mode, hooks);
        case 'string':
            return evalString(cond, ctx, hooks);
        case 'bool':
            return evalBool(cond, ctx);
        case 'files':
            return evalFiles(cond.spec, ctx, mode, hooks);
        case 'labels':
            return evalLabels(cond.spec, ctx, hooks);
        default:
            return { t: 'bool', value: false };
    }
}

function evalAnd(
    conds: AdmissionCond[],
    ctx: AdmissionPrContext,
    mode: 'probe' | 'final',
    hooks: EvalHooks | undefined,
): Tri {
    const parts: Tri[] = [];
    for (const cond of conds) {
        const result = evalCond(cond, ctx, 'probe', hooks);
        if (result.t === 'bool' && !result.value) {
            return result;
        }
        parts.push(result);
    }
    if (parts.some((part) => part.t === 'need')) {
        if (mode === 'probe') {
            return { t: 'need' };
        }
        const summaries: string[] = [];
        for (let i = 0; i < conds.length; i++) {
            const result =
                parts[i]?.t === 'need' ? evalCond(conds[i], ctx, 'final', hooks) : parts[i];
            if (result?.t !== 'bool') {
                return { t: 'unavailable' };
            }
            if (!result.value) {
                return { t: 'bool', value: false };
            }
            if (result.summary) {
                summaries.push(result.summary);
            }
        }
        return { t: 'bool', value: true, summary: joinSummaries(summaries) };
    }
    if (parts.some((part) => part.t === 'unavailable')) {
        return { t: 'unavailable' };
    }
    const summaries = parts.flatMap((part) =>
        part.t === 'bool' && part.summary ? [part.summary] : [],
    );
    return { t: 'bool', value: true, summary: joinSummaries(summaries) };
}

function evalOr(
    conds: AdmissionCond[],
    ctx: AdmissionPrContext,
    mode: 'probe' | 'final',
    hooks: EvalHooks | undefined,
): Tri {
    const parts: Tri[] = [];
    for (const cond of conds) {
        const result = evalCond(cond, ctx, 'probe', hooks);
        if (result.t === 'bool' && result.value) {
            return result;
        }
        parts.push(result);
    }
    const needIdx = parts.flatMap((part, index) => (part.t === 'need' ? [index] : []));
    if (needIdx.length > 0) {
        if (mode === 'probe') {
            return { t: 'need' };
        }
        let unavailable = parts.some((part) => part.t === 'unavailable');
        for (const index of needIdx) {
            const result = evalCond(conds[index], ctx, 'final', hooks);
            if (result.t === 'bool' && result.value) {
                return result;
            }
            if (result.t !== 'bool') {
                unavailable = true;
            }
        }
        if (unavailable) {
            return { t: 'unavailable' };
        }
        return { t: 'bool', value: false };
    }
    if (parts.some((part) => part.t === 'unavailable')) {
        return { t: 'unavailable' };
    }
    return { t: 'bool', value: false };
}

function evalNot(
    cond: AdmissionCond,
    ctx: AdmissionPrContext,
    mode: 'probe' | 'final',
    hooks: EvalHooks | undefined,
): Tri {
    const result = evalCond(cond, ctx, mode, hooks);
    if (result.t !== 'bool') {
        return result;
    }
    if (result.value) {
        return { t: 'bool', value: false };
    }
    return { t: 'bool', value: true, summary: 'not' };
}

function evalString(
    cond: Extract<AdmissionCond, { kind: 'string' }>,
    ctx: AdmissionPrContext,
    hooks: EvalHooks | undefined,
): Tri {
    const summary = `${cond.field} ${cond.op} ${showValue(cond.value)}`;
    if (cond.field === 'label') {
        if (ctx.labels.length === 0) {
            return { t: 'bool', value: false };
        }
        for (const label of ctx.labels) {
            const matched = matchString(label, cond.op, cond.value, cond.insensitive, hooks);
            if (matched) {
                return { t: 'bool', value: true, summary };
            }
        }
        return { t: 'bool', value: false };
    }
    const matched = matchString(
        readStringField(ctx, cond.field),
        cond.op,
        cond.value,
        cond.insensitive,
        hooks,
    );
    if (matched) {
        return { t: 'bool', value: true, summary };
    }
    return { t: 'bool', value: false };
}

function evalBool(cond: Extract<AdmissionCond, { kind: 'bool' }>, ctx: AdmissionPrContext): Tri {
    const actual = cond.field === 'draft' ? ctx.draft : ctx.baseIsDefault;
    const same = actual === cond.value;
    const value = cond.op === 'eq' ? same : !same;
    if (!value) {
        return { t: 'bool', value: false };
    }
    return { t: 'bool', value: true, summary: `${cond.field} ${cond.op} ${cond.value}` };
}

function evalLabels(spec: NameSetSpec, ctx: AdmissionPrContext, hooks: EvalHooks | undefined): Tri {
    if (!matchNameSet(ctx.labels, spec, hooks)) {
        return { t: 'bool', value: false };
    }
    return { t: 'bool', value: true, summary: nameSetSummary('labels', spec) };
}

function evalFiles(
    spec: FilesSpec,
    ctx: AdmissionPrContext,
    mode: 'probe' | 'final',
    hooks: EvalHooks | undefined,
): Tri {
    const summaries: string[] = [];
    let needsList = false;
    for (const key of ['count', 'additions', 'deletions', 'changes'] as const) {
        const cmp = spec[key];
        if (!cmp) {
            continue;
        }
        const actual = resolveStat(ctx, key);
        if (actual === undefined) {
            needsList = true;
            continue;
        }
        if (!matchCmp(actual, cmp)) {
            return { t: 'bool', value: false };
        }
        summaries.push(`files.${key} ${formatCmp(cmp)}`);
    }
    const pathsKnown = Array.isArray(ctx.files);
    if ((hasNameSet(spec) || (spec.patchLineRegex?.length ?? 0) > 0) && !pathsKnown) {
        needsList = true;
    }
    if (needsList) {
        return unresolvedFiles(ctx, mode, hooks);
    }
    if (hasNameSet(spec) && pathsKnown) {
        const paths = ctx.files?.map((file) => file.path) ?? [];
        if (!matchNameSet(paths, spec, hooks)) {
            return { t: 'bool', value: false };
        }
        const pathSummary = nameSetSummary('files', spec);
        if (pathSummary) {
            summaries.push(pathSummary);
        }
    }
    if (spec.patchLineRegex?.length) {
        const patterns = compilePatchLineRegexList(spec.patchLineRegex, hooks);
        if (patterns.length === 0) {
            return { t: 'bool', value: false };
        }
        if (!matchPatchContentLines(ctx.files ?? [], patterns)) {
            return { t: 'bool', value: false };
        }
        summaries.push('files.patchLineRegex');
    }
    return { t: 'bool', value: true, summary: joinSummaries(summaries) };
}

function unresolvedFiles(
    ctx: AdmissionPrContext,
    mode: 'probe' | 'final',
    hooks: EvalHooks | undefined,
): Tri {
    if (ctx.files === undefined && !ctx.filesUnavailable) {
        if (mode === 'probe') {
            return { t: 'need' };
        }
        warn(hooks, 'changed files not loaded; file leaf inconclusive');
        return { t: 'unavailable' };
    }
    warn(hooks, 'changed files unavailable; file leaf inconclusive');
    return { t: 'unavailable' };
}

function resolveStat(ctx: AdmissionPrContext, key: FileStatKey): number | undefined {
    if (key === 'count') {
        if (typeof ctx.changedFileCount === 'number') {
            return ctx.changedFileCount;
        }
        return Array.isArray(ctx.files) ? ctx.files.length : undefined;
    }
    if (key === 'additions') {
        if (typeof ctx.additions === 'number') {
            return ctx.additions;
        }
        return Array.isArray(ctx.files) ? sumFiles(ctx.files, 'additions') : undefined;
    }
    if (key === 'deletions') {
        if (typeof ctx.deletions === 'number') {
            return ctx.deletions;
        }
        return Array.isArray(ctx.files) ? sumFiles(ctx.files, 'deletions') : undefined;
    }
    if (typeof ctx.additions === 'number' && typeof ctx.deletions === 'number') {
        return ctx.additions + ctx.deletions;
    }
    return Array.isArray(ctx.files) ? sumFiles(ctx.files, 'changes') : undefined;
}

function sumFiles(
    files: AdmissionChangedFile[],
    key: 'additions' | 'deletions' | 'changes',
): number {
    let total = 0;
    for (const file of files) {
        total += file[key];
    }
    return total;
}

function compilePatchLineRegexList(
    sources: readonly string[],
    hooks: EvalHooks | undefined,
): RegExp[] {
    const patterns: RegExp[] = [];
    for (const source of sources) {
        const re = compileUserRegex(source, false, hooks);
        if (!re) {
            return [];
        }
        patterns.push(re);
    }
    return patterns;
}

function patchChangedContentLines(patch: string): string[] {
    const lines: string[] = [];
    for (const line of patch.split('\n')) {
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
            continue;
        }
        if (line.startsWith('+') || line.startsWith('-')) {
            lines.push(line.slice(1));
        }
    }
    return lines;
}

function matchPatchContentLines(files: AdmissionChangedFile[], patterns: RegExp[]): boolean {
    for (const file of files) {
        if (!file.patch?.trim()) {
            return false;
        }
        const changed = patchChangedContentLines(file.patch);
        if (changed.length === 0) {
            return false;
        }
        for (const line of changed) {
            const trimmed = line.trimEnd();
            if (!patterns.some((pattern) => pattern.test(trimmed))) {
                return false;
            }
        }
    }
    return true;
}

function matchCmp(actual: number, cmp: NumericCmp): boolean {
    if (cmp.eq !== undefined && actual !== cmp.eq) {
        return false;
    }
    if (cmp.lt !== undefined && !(actual < cmp.lt)) {
        return false;
    }
    if (cmp.lte !== undefined && !(actual <= cmp.lte)) {
        return false;
    }
    if (cmp.gt !== undefined && !(actual > cmp.gt)) {
        return false;
    }
    if (cmp.gte !== undefined && !(actual >= cmp.gte)) {
        return false;
    }
    return true;
}

function formatCmp(cmp: NumericCmp): string {
    const parts: string[] = [];
    for (const key of CMP_KEYS) {
        if (cmp[key] !== undefined) {
            parts.push(`${key} ${cmp[key]}`);
        }
    }
    return parts.join(' ');
}

function matchNameSet(
    names: readonly string[],
    spec: NameSetSpec,
    hooks: EvalHooks | undefined,
): boolean {
    if (spec.includes && !names.some((name) => spec.includes?.includes(name))) {
        return false;
    }
    if (
        spec.includesGlob &&
        !names.some((name) => globsMatch(name, spec.includesGlob ?? [], hooks))
    ) {
        return false;
    }
    if (spec.only && !names.every((name) => spec.only?.includes(name))) {
        return false;
    }
    if (spec.onlyGlob && !names.every((name) => globsMatch(name, spec.onlyGlob ?? [], hooks))) {
        return false;
    }
    if (spec.noneOf && names.some((name) => spec.noneOf?.includes(name))) {
        return false;
    }
    if (spec.noneOfGlob && names.some((name) => globsMatch(name, spec.noneOfGlob ?? [], hooks))) {
        return false;
    }
    return true;
}

function globsMatch(name: string, globs: readonly string[], hooks: EvalHooks | undefined): boolean {
    for (const glob of globs) {
        const re = compileGlob(glob, false, hooks);
        if (re?.test(name)) {
            return true;
        }
    }
    return false;
}

function nameSetSummary(prefix: 'files' | 'labels', spec: NameSetSpec): string | undefined {
    const keys = NAME_SET_KEYS.filter((key) => spec[key]?.length);
    if (keys.length === 0) {
        return undefined;
    }
    return keys.map((key) => `${prefix}.${key}`).join(' & ');
}

function hasNameSet(spec: NameSetSpec): boolean {
    return NAME_SET_KEYS.some((key) => (spec[key]?.length ?? 0) > 0);
}

function matchString(
    haystack: string,
    op: StringOp,
    needle: string,
    insensitive: boolean,
    hooks: EvalHooks | undefined,
): boolean {
    if (
        (op === 'contains' ||
            op === 'startsWith' ||
            op === 'endsWith' ||
            op === 'regex' ||
            op === 'glob') &&
        needle.length === 0
    ) {
        warn(hooks, `empty ${op} pattern; leaf false`);
        return false;
    }
    const left = insensitive ? haystack.toLowerCase() : haystack;
    const right = insensitive ? needle.toLowerCase() : needle;
    switch (op) {
        case 'eq':
            return left === right;
        case 'neq':
            return left !== right;
        case 'contains':
            return left.includes(right);
        case 'startsWith':
            return left.startsWith(right);
        case 'endsWith':
            return left.endsWith(right);
        case 'regex':
            return testPattern(compileUserRegex(needle, insensitive, hooks), haystack);
        case 'glob':
            return testPattern(compileGlob(needle, insensitive, hooks), haystack);
        default:
            return false;
    }
}

function testPattern(re: RegExp | undefined, haystack: string): boolean {
    if (!re) {
        return false;
    }
    return re.test(haystack);
}

function compileUserRegex(
    source: string,
    insensitive: boolean,
    hooks: EvalHooks | undefined,
): RegExp | undefined {
    const rejection = regexRejection(source);
    if (rejection) {
        warn(hooks, `regex rejected (${rejection}); leaf false`);
        return undefined;
    }
    try {
        return new RegExp(source, insensitive ? 'i' : '');
    } catch {
        warn(hooks, 'regex failed to compile; leaf false');
        return undefined;
    }
}

function compileGlob(
    glob: string,
    insensitive: boolean,
    hooks: EvalHooks | undefined,
): RegExp | undefined {
    if (glob.length === 0 || glob.length > MAX_REGEX_SOURCE) {
        warn(hooks, 'glob rejected (length); leaf false');
        return undefined;
    }
    if (glob.includes('/')) {
        return compilePathGlob(glob, insensitive, hooks);
    }
    return compileFlatGlob(glob, insensitive, hooks);
}

function compilePathGlob(
    glob: string,
    insensitive: boolean,
    hooks: EvalHooks | undefined,
): RegExp | undefined {
    const parts = glob.split('/');
    let stars = 0;
    let source = '^';
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part === '**') {
            stars += 2;
            if (stars > MAX_QUANTIFIERS) {
                warn(hooks, 'glob rejected (too many stars); leaf false');
                return undefined;
            }
            if (i === parts.length - 1) {
                source += source.endsWith('/') ? '.*' : '(?:/.*)?';
            } else {
                source += '(?:(?:[^/]+/)*|)';
            }
            continue;
        }
        const partStars = countGlobStars(part);
        stars += partStars;
        if (stars > MAX_QUANTIFIERS) {
            warn(hooks, 'glob rejected (too many stars); leaf false');
            return undefined;
        }
        source += compileFlatGlobSegment(part);
        if (i < parts.length - 1) {
            source += '/';
        }
    }
    source += '$';
    try {
        return new RegExp(source, insensitive ? 'i' : '');
    } catch {
        warn(hooks, 'glob failed to compile; leaf false');
        return undefined;
    }
}

function compileFlatGlob(
    glob: string,
    insensitive: boolean,
    hooks: EvalHooks | undefined,
): RegExp | undefined {
    const stars = countGlobStars(glob);
    if (stars > MAX_QUANTIFIERS) {
        warn(hooks, 'glob rejected (too many stars); leaf false');
        return undefined;
    }
    let source = '^';
    for (const ch of glob) {
        if (ch === '*') {
            source += '.*';
            continue;
        }
        if (ch === '?') {
            source += '.';
            continue;
        }
        source += escapeRegExpChar(ch);
    }
    source += '$';
    try {
        return new RegExp(source, insensitive ? 'i' : '');
    } catch {
        warn(hooks, 'glob failed to compile; leaf false');
        return undefined;
    }
}

function compileFlatGlobSegment(part: string): string {
    let source = '';
    for (const ch of part) {
        if (ch === '*') {
            source += '[^/]*';
            continue;
        }
        if (ch === '?') {
            source += '[^/]';
            continue;
        }
        source += escapeRegExpChar(ch);
    }
    return source;
}

function countGlobStars(text: string): number {
    let stars = 0;
    for (const ch of text) {
        if (ch === '*') {
            stars += 1;
        }
    }
    return stars;
}

/** Length, quantifier count, and quantified groups that contain quantifiers or alternation. */
function regexRejection(source: string): string | undefined {
    if (source.length > MAX_REGEX_SOURCE) {
        return 'length';
    }
    let quantifiers = 0;
    let escaped = false;
    let inClass = false;
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (inClass) {
            if (ch === ']') {
                inClass = false;
            }
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
            quantifiers += 1;
        }
    }
    if (quantifiers > MAX_QUANTIFIERS) {
        return 'quantifiers';
    }
    if (hasUnsafeQuantifiedGroup(source)) {
        return 'nested quantifier';
    }
    return undefined;
}

function hasUnsafeQuantifiedGroup(source: string): boolean {
    const stack: Array<{ risky: boolean }> = [];
    let escaped = false;
    let inClass = false;
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (inClass) {
            if (ch === ']') {
                inClass = false;
            }
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '(') {
            stack.push({ risky: false });
            continue;
        }
        if (ch === '|') {
            if (stack.length > 0) {
                stack[stack.length - 1].risky = true;
            }
            continue;
        }
        if (ch === ')') {
            const group = stack.pop();
            const next = source[i + 1];
            const quantified = next === '*' || next === '+' || next === '?' || next === '{';
            if (group?.risky && quantified) {
                return true;
            }
            if (stack.length > 0 && (group?.risky || quantified)) {
                stack[stack.length - 1].risky = true;
            }
            continue;
        }
        if ((ch === '*' || ch === '+' || ch === '?' || ch === '{') && stack.length > 0) {
            stack[stack.length - 1].risky = true;
        }
    }
    return false;
}

function escapeRegExpChar(ch: string): string {
    if ('\\^$.*+?()[]{}|'.includes(ch)) {
        return `\\${ch}`;
    }
    return ch;
}

function readStringField(ctx: AdmissionPrContext, field: StringField): string {
    switch (field) {
        case 'title':
            return ctx.title;
        case 'body':
            return ctx.body;
        case 'base.ref':
            return ctx.baseRef;
        case 'head.ref':
            return ctx.headRef;
        case 'author.login':
            return ctx.authorLogin;
        case 'author.type':
            return ctx.authorType;
        case 'repo':
            return ctx.repo;
        case 'action':
            return ctx.action;
        case 'label':
            return '';
        default:
            return '';
    }
}

function warn(hooks: EvalHooks | undefined, message: string): void {
    if (!hooks?.onWarn || hooks.warned.has(message)) {
        return;
    }
    hooks.warned.add(message);
    hooks.onWarn(message);
}

function joinSummaries(parts: string[]): string | undefined {
    const text = parts.filter((part) => part.length > 0).join(' & ');
    if (!text) {
        return undefined;
    }
    if (text.length <= MAX_SUMMARY) {
        return text;
    }
    return `${text.slice(0, MAX_SUMMARY - 1)}…`;
}

function showValue(value: string): string {
    const flat = value.replace(/[\r\n\t]+/g, ' ');
    if (flat.length <= 48) {
        return flat;
    }
    return `${flat.slice(0, 47)}…`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unknownKey(
    value: Record<string, unknown>,
    allowed: readonly string[],
): string | undefined {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) {
            return key;
        }
    }
    return undefined;
}

function isStringField(value: string): value is StringField {
    return (STRING_FIELDS as readonly string[]).includes(value);
}

function isStringOp(value: string): value is StringOp {
    return (STRING_OPS as readonly string[]).includes(value);
}

function isBoolField(value: string): value is BoolField {
    return (BOOL_FIELDS as readonly string[]).includes(value);
}
