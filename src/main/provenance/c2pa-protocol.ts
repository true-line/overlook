import { z } from 'zod';
import { PROVENANCE_DEFERRAL_REASONS, type ProvenanceDeferralReason } from '../../shared/library/provenance.js';

export const C2PA_SUBJECT_LIMIT = 32 * 1024 * 1024;
export const C2PA_DEADLINE_MS = 10_000;
export interface C2paPolicy {
  readonly version: string;
  readonly signerAnchors: string;
  readonly tsaAnchors: string;
}
export const c2paResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('valid'), reason: z.literal('validated') }),
  z.object({ outcome: z.literal('invalid'), reason: z.literal('integrity') }),
  z.object({
    outcome: z.literal('unverifiable'),
    reason: z.enum(['untrusted', 'incomplete', 'unsupported', 'unavailable', 'timeout', 'revoked', 'busy']),
  }),
]);
export type C2paResult = z.output<typeof c2paResultSchema>;
export interface C2paWorkerRequest {
  readonly bytes: Uint8Array;
  readonly format: string;
  readonly policy: C2paPolicy;
}
export const c2paReasons: Readonly<Record<C2paResult['reason'], string>> = {
  validated:
    'Signature, exact-subject hard binding and certificate chain validate against the named offline trust snapshot; online revocation was not queried.',
  integrity: 'The credential signature, assertion integrity or hard-binding hash does not validate for these bytes.',
  untrusted: 'The credential cannot be verified against the named offline trust snapshot.',
  incomplete: 'The complete exact subject is unavailable within the local validation limit.',
  unsupported: 'The local validator cannot interpret a complete supported credential for these bytes; remote manifests are not fetched.',
  unavailable: 'The local credential validator is unavailable; re-check to retry.',
  timeout: 'The local validation deadline was reached; no successful validation is claimed.',
  revoked: 'Library or key authority changed before validation completed.',
  busy: 'Another local credential check is running; re-check when it completes.',
};

/** Transient checker failure must not become a fresh, durable evidence record. */
export class C2paDeferredError extends Error {
  constructor(readonly reason: ProvenanceDeferralReason) {
    super(c2paReasons[reason]);
  }
}
export function deferTransientC2pa(result: C2paResult): void {
  const reason = z.enum(PROVENANCE_DEFERRAL_REASONS).safeParse(result.reason);
  if (reason.success) throw new C2paDeferredError(reason.data);
}
