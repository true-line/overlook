import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { C2PA_VALIDATOR_VERSION } from '../../src/shared/library/provenance-validator.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { C2paRunner } from '../../src/main/provenance/c2pa-runner.js';
import { classifyC2paReport } from '../../src/main/provenance/c2pa-report.js';
import { PRODUCTION_C2PA_POLICY, selectC2paPolicy, provenanceEvaluatorFor } from '../../src/main/provenance/c2pa-policy.js';
import { createLocalProvenanceEvaluator } from '../../src/main/provenance/local-provenance.js';
import { SIGNER_ANCHORS, TSA_ANCHORS, SIGNER_ANCHORS_SHA256, TSA_ANCHORS_SHA256 } from '../../src/main/provenance/c2pa-trust-data.js';
import { deriveProvenanceTier, buildProvenanceEvidence, provenanceIsStale } from '../../src/shared/library/provenance.js';

const ROOT = join(import.meta.dirname, '../../../');
const fixture = (name: string) => readFileSync(join(ROOT, 'tests/fixtures/provenance', name));
const policy = selectC2paPolicy(() => '1', ROOT);
const subject = (bytes: Buffer) => ({ contentHash: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, keyId: 1 });

test('real offline SDK distinguishes signed, tampered, malformed and absent credentials (#1112)', async () => {
  const evaluate = createLocalProvenanceEvaluator(policy, () => true);
  for (const [name, outcome, tier] of [
    ['signed-valid.jpg', 'valid', 'verified'],
    ['signed-tampered.jpg', 'invalid', 'declared'],
    ['credential-stub.jpg', 'unverifiable', 'declared'],
    ['unknown.jpg', null, 'unknown'],
  ] as const) {
    const bytes = fixture(name);
    const sources = await evaluate(bytes, [], subject(bytes));
    assert.equal(sources.find((s) => s.kind === 'credential')?.outcome ?? null, outcome, name);
    assert.equal(deriveProvenanceTier(sources), tier, name);
    assert.equal(
      buildProvenanceEvidence({ subjectHash: subject(bytes).contentHash, evaluatedAt: new Date().toISOString(), sources }).network,
      false,
    );
  }
});

test('fixture signing authority is excluded from the shipped trust snapshot (#1112)', async () => {
  const result = await new C2paRunner().validate(fixture('signed-valid.jpg'), 'image/jpeg', PRODUCTION_C2PA_POLICY);
  assert.equal(result.outcome, 'unverifiable');
  assert.equal(result.reason, 'untrusted');
  assert.notEqual(provenanceEvaluatorFor(policy), provenanceEvaluatorFor(PRODUCTION_C2PA_POLICY));
  assert.equal(
    selectC2paPolicy(() => undefined, '/missing-fixtures'),
    PRODUCTION_C2PA_POLICY,
  );
  assert.equal(createHash('sha256').update(SIGNER_ANCHORS).digest('hex'), SIGNER_ANCHORS_SHA256);
  assert.equal(createHash('sha256').update(TSA_ANCHORS).digest('hex'), TSA_ANCHORS_SHA256);
  assert.ok(PRODUCTION_C2PA_POLICY.version.includes(SIGNER_ANCHORS_SHA256.slice(0, 12)));
  assert.ok(PRODUCTION_C2PA_POLICY.version.includes(TSA_ANCHORS_SHA256.slice(0, 12)));
  const sdk = z
    .object({ version: z.string() })
    .parse(JSON.parse(readFileSync(createRequire(import.meta.url).resolve('@contentauth/c2pa-web/package.json'), 'utf8')));
  assert.equal(C2PA_VALIDATOR_VERSION, `c2pa-web/${sdk.version}`);
  assert.equal(SIGNER_ANCHORS.includes(fixture('c2pa/fixture-root.pem').toString()), false);
});

test('full-subject byte count and SHA must match before cryptographic validation (#1112)', async () => {
  const bytes = fixture('signed-valid.jpg');
  const evaluate = createLocalProvenanceEvaluator(policy, () => true);
  for (const photo of [
    { ...subject(bytes), bytes: bytes.length + 1 },
    { ...subject(bytes), contentHash: 'a'.repeat(64) },
  ]) {
    const credential = (await evaluate(bytes, [], photo)).find((s) => s.kind === 'credential');
    assert.equal(credential?.outcome, 'unverifiable');
    assert.match(credential?.reason ?? '', /complete exact subject/u);
  }
  const partial = bytes.subarray(0, bytes.length - 20);
  assert.equal((await evaluate(partial, [], subject(bytes))).find((s) => s.kind === 'credential')?.outcome, 'unverifiable');
  assert.equal((await new C2paRunner().validate(bytes.subarray(0, 20), 'image/jpeg', policy)).outcome, 'unverifiable');
});

test('remote manifest references never contact even a reachable local server (#1112)', async (t) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.end('not a manifest');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const sidecar = Buffer.from(
    `<x:xmpmeta><rdf:RDF><rdf:Description xmlns:dcterms="http://purl.org/dc/terms/" dcterms:provenance="http://127.0.0.1:${address.port}/manifest"/></rdf:RDF></x:xmpmeta>`,
  );
  const bytes = fixture('unknown.jpg');
  const sources = await createLocalProvenanceEvaluator(policy, () => true)(bytes, [sidecar], subject(bytes));
  assert.ok(sources.some((s) => s.kind === 'credential' && s.container === 'xmp-reference' && s.outcome === 'unverifiable'));
  assert.equal(requests, 0);
});

const success = ['signingCredential.trusted', 'claimSignature.validated', 'claimSignature.insideValidity', 'assertion.dataHash.match'];
function report(good = success, failure: string[] = [], state = 'Trusted') {
  return {
    active_manifest: 'manifest',
    validation_state: state,
    validation_results: {
      activeManifest: { success: good.map((code) => ({ code })), failure: failure.map((code) => ({ code })) },
    },
  };
}
test('only complete positive reports promote; integrity failures and unknown reports fail closed (#1112)', () => {
  assert.equal(classifyC2paReport(report()).outcome, 'valid');
  for (const missing of success) assert.equal(classifyC2paReport(report(success.filter((s) => s !== missing))).outcome, 'unverifiable');
  for (const code of [
    'claimSignature.mismatch',
    'assertion.dataHash.mismatch',
    'assertion.bmffHash.mismatch',
    'assertion.boxesHash.mismatch',
    'assertion.hashedURI.mismatch',
  ])
    assert.equal(classifyC2paReport(report([], [code], 'Invalid')).outcome, 'invalid');
  for (const value of [null, {}, report(success, ['new.unknown.failure']), report(success, [], 'Valid')])
    assert.equal(classifyC2paReport(value).outcome, 'unverifiable');
  const evidence = buildProvenanceEvidence({
    subjectHash: 'a'.repeat(64),
    evaluatedAt: new Date().toISOString(),
    sources: [],
    evaluator: 'old-policy',
  });
  assert.equal(provenanceIsStale(evidence, evidence.subjectHash, 'new-policy'), true);
});

test('signed fixture pair differs in exactly one image byte and still carries identical credentials (#1112)', () => {
  const valid = fixture('signed-valid.jpg');
  const tampered = fixture('signed-tampered.jpg');
  assert.equal(valid.length, tampered.length);
  const differences = [...valid.keys()].filter((i) => valid[i] !== tampered[i]);
  assert.equal(differences.length, 1);
  const marker = valid.indexOf('overlook-c2pa-subject-marker');
  assert.ok(marker > 0);
  assert.equal(differences[0], marker);
});

test('an actual worker deadline disposes the worker and releases admission for a later check (#1112)', { timeout: 10_000 }, async () => {
  const bytes = fixture('signed-valid.jpg');
  const timed = await new C2paRunner({ deadlineMs: 1 }).validate(bytes, 'image/jpeg', policy);
  assert.equal(timed.reason, 'timeout');
  assert.equal((await new C2paRunner().validate(bytes, 'image/jpeg', policy)).outcome, 'valid');
});
