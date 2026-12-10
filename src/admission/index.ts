/**
 * Shared PR/commit admission gate (rev1 `REV1_ADMISSION_RULES` evaluator).
 * Pure functions — usable from Node CLI / local workbench without Workers.
 */
export {
    type AdmissionChangedFile,
    type AdmissionDecision,
    type AdmissionEvalHooks,
    type AdmissionPrContext,
    type AdmissionRule,
    admissionNeedsChangedFiles,
    evaluateAdmission,
    formatAdmissionIgnoreReason,
    type ParseAdmissionResult,
    parseAdmissionRules,
} from './admission.js';
export {
    admissionContextFromCommit,
    type CommitAdmissionInput,
} from './context.js';
export {
    defaultAdmissionRules,
    loadDefaultAdmissionRules,
    loadDefaultAdmissionRulesJson,
} from './rules.js';
export { DEFAULT_ADMISSION_RULES_JSON } from './rules-json.js';
