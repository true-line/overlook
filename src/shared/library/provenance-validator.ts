/** Exact validator/trust identity: changes invalidate stored provenance evidence. */
export const C2PA_VALIDATOR_VERSION = 'c2pa-web/0.17.3';
export const C2PA_TRUST_POLICY_VERSION = 'c2pa-official-2026-12-02-62673a9e68e3-eca8347ee71e';
export const PROVENANCE_EVALUATOR = `overlook-provenance/2;${C2PA_VALIDATOR_VERSION};${C2PA_TRUST_POLICY_VERSION};detectors/1`;
