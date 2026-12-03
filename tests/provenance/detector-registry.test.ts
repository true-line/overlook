import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProvenanceDetectorRegistry, type LocalProvenanceDetector } from '../../src/main/provenance/detector-registry.js';
import { deriveProvenanceTier } from '../../src/shared/library/provenance.js';
const detector: LocalProvenanceDetector = {
  name: 'test-only',
  version: '1',
  limits: 'Synthetic test detector; no production model.',
  supports: () => true,
  detect: () => Promise.resolve({ result: 'positive', confidence: 0.75 }),
};
test('registry is empty by default and preserves reviewed detector identity and limits (#1112)', async () => {
  assert.deepEqual(await new ProvenanceDetectorRegistry().evaluate(Buffer.alloc(0)), []);
  const results = await new ProvenanceDetectorRegistry([detector]).evaluate(Buffer.alloc(0));
  assert.deepEqual(results, [
    { kind: 'detector', name: detector.name, version: detector.version, limits: detector.limits, result: 'positive', confidence: 0.75 },
  ]);
  assert.equal(deriveProvenanceTier(results), 'detected');
  assert.deepEqual(await new ProvenanceDetectorRegistry([{ ...detector, supports: () => false }]).evaluate(Buffer.alloc(0)), []);
  assert.throws(() => new ProvenanceDetectorRegistry([detector, detector]));
  assert.throws(() => new ProvenanceDetectorRegistry([{ ...detector, limits: '' }]));
});
test('detector exceptions and invalid output remain inconclusive, never cryptographic evidence (#1112)', async () => {
  for (const failed of [
    {
      ...detector,
      supports: () => {
        throw new Error('unsupported');
      },
    },
    { ...detector, detect: () => Promise.reject(new Error('failed')) },
    { ...detector, detect: () => Promise.resolve({ result: 'positive' as const, confidence: 5 }) },
  ]) {
    const result = await new ProvenanceDetectorRegistry([failed]).evaluate(Buffer.alloc(0));
    assert.equal(result[0]?.kind === 'detector' && result[0].result, 'inconclusive');
    assert.notEqual(deriveProvenanceTier(result), 'verified');
  }
});

test('detector output cannot replace registered identity or documented limits (#1112)', async () => {
  const registry = new ProvenanceDetectorRegistry([
    {
      ...detector,
      detect: () => Promise.resolve({ result: 'positive', confidence: 0.5, name: 'forged', version: 'forged', limits: 'forged' }),
    },
  ]);
  const [result] = await registry.evaluate(Buffer.alloc(0));
  assert.ok(result?.kind === 'detector');
  assert.equal(result.name, detector.name);
  assert.equal(result.version, detector.version);
  assert.equal(result.limits, detector.limits);
});
