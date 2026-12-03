import { z } from 'zod';
import type { C2paResult } from './c2pa-protocol.js';

const codes = z.array(z.object({ code: z.string().max(200) })).max(4096);
const reportSchema = z.object({
  active_manifest: z.string().min(1),
  validation_state: z.string(),
  validation_status: codes.optional(),
  validation_results: z.object({ activeManifest: z.object({ success: codes, failure: codes }) }),
});
const HARD_BINDINGS = new Set(['assertion.dataHash.match', 'assertion.bmffHash.match', 'assertion.boxesHash.match']);
const INTEGRITY_FAILURES = new Set([
  'claimSignature.mismatch',
  'assertion.dataHash.mismatch',
  'assertion.bmffHash.mismatch',
  'assertion.boxesHash.mismatch',
  'assertion.hashedURI.mismatch',
]);

/** Only supported positive cryptographic evidence can promote a credential. */
export function classifyC2paReport(value: unknown): C2paResult {
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success) return { outcome: 'unverifiable', reason: 'unsupported' };
  const report = parsed.data;
  const active = report.validation_results.activeManifest;
  const failures = [...active.failure, ...(report.validation_status ?? [])];
  if (failures.some(({ code }) => INTEGRITY_FAILURES.has(code))) return { outcome: 'invalid', reason: 'integrity' };
  const success = new Set(active.success.map(({ code }) => code));
  if (
    report.validation_state === 'Trusted' &&
    failures.length === 0 &&
    success.has('signingCredential.trusted') &&
    success.has('claimSignature.validated') &&
    success.has('claimSignature.insideValidity') &&
    [...HARD_BINDINGS].some((code) => success.has(code))
  ) {
    return { outcome: 'valid', reason: 'validated' };
  }
  return { outcome: 'unverifiable', reason: 'untrusted' };
}
