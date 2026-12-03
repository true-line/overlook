import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { C2PA_TRUST_POLICY_VERSION, PROVENANCE_EVALUATOR } from '../../shared/library/provenance-validator.js';
import { SIGNER_ANCHORS, TSA_ANCHORS } from './c2pa-trust-data.js';
import type { C2paPolicy } from './c2pa-protocol.js';

export const PRODUCTION_C2PA_POLICY: C2paPolicy = {
  version: C2PA_TRUST_POLICY_VERSION,
  signerAnchors: SIGNER_ANCHORS,
  tsaAnchors: TSA_ANCHORS,
};

/** Called only with the main composition root's packaged-build-gated harnessEnv. */
export function selectC2paPolicy(harnessEnv: (name: string) => string | undefined, appRoot: string): C2paPolicy {
  if (harnessEnv('OVERLOOK_C2PA_FIXTURE_TRUST') !== '1') return PRODUCTION_C2PA_POLICY;
  const signerAnchors = readFileSync(join(appRoot, 'tests/fixtures/provenance/c2pa/fixture-root.pem'), 'utf8');
  const hash = createHash('sha256').update(signerAnchors).digest('hex');
  return { version: `fixture-root-v1-${hash}`, signerAnchors, tsaAnchors: signerAnchors };
}

export function provenanceEvaluatorFor(policy: C2paPolicy): string {
  return policy.version === C2PA_TRUST_POLICY_VERSION ? PROVENANCE_EVALUATOR : `${PROVENANCE_EVALUATOR};${policy.version}`;
}
