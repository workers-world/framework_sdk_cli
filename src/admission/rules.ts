import { type AdmissionRule, type ParseAdmissionResult, parseAdmissionRules } from './admission.js';
import { DEFAULT_ADMISSION_RULES_JSON } from './rules-json.js';

/** Bundled snapshot of rev1 `config/rev1-admission-rules.json` (SSOT mirrored in CLI). */
export function loadDefaultAdmissionRulesJson(): string {
    return DEFAULT_ADMISSION_RULES_JSON;
}

export function loadDefaultAdmissionRules(): ParseAdmissionResult {
    return parseAdmissionRules(loadDefaultAdmissionRulesJson());
}

/** Parsed factory rules or empty when snapshot is invalid (fail-open like rev1). */
export function defaultAdmissionRules(): AdmissionRule[] {
    const parsed = loadDefaultAdmissionRules();
    return parsed.ok ? parsed.rules : [];
}
