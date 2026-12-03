import { createHash } from 'node:crypto';
import { C2PA_VALIDATOR_VERSION } from '../../shared/library/provenance-validator.js';
import { PROVENANCE_SOURCE_LIMIT, type ProvenanceSource } from '../../shared/library/provenance.js';
import type { PhotoRecord } from '../../shared/library/types.js';
import { extractProvenanceSources } from '../import/provenance-extractor.js';
import { C2paRunner } from './c2pa-runner.js';
import { deferTransientC2pa, c2paReasons, type C2paPolicy, type C2paResult } from './c2pa-protocol.js';
import { ProvenanceDetectorRegistry } from './detector-registry.js';

function formatOf(bytes: Buffer): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (bytes.subarray(4, 8).toString() === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString();
    return brand.startsWith('avi') ? 'image/avif' : /^(heic|heix|mif1)$/u.test(brand) ? 'image/heic' : 'video/mp4';
  }
  return null;
}

export function createLocalProvenanceEvaluator(
  policy: C2paPolicy,
  authorized: (photo: Pick<PhotoRecord, 'keyId'>) => boolean,
  runner = new C2paRunner(),
  detectors = new ProvenanceDetectorRegistry(),
) {
  return async (
    bytes: Buffer,
    sidecars: readonly Buffer[],
    photo: Pick<PhotoRecord, 'contentHash' | 'bytes' | 'keyId'>,
  ): Promise<readonly ProvenanceSource[]> => {
    const sources = await extractProvenanceSources(bytes, sidecars);
    const embedded = sources.some((source) => source.kind === 'credential' && source.container !== 'xmp-reference');
    const complete = bytes.length === photo.bytes && createHash('sha256').update(bytes).digest('hex') === photo.contentHash;
    const format = formatOf(bytes);
    let result: C2paResult = { outcome: 'unverifiable', reason: 'unsupported' };
    if (!complete) result = { outcome: 'unverifiable', reason: 'incomplete' };
    else if (embedded && format !== null) result = await runner.validate(bytes, format, policy, () => authorized(photo));
    deferTransientC2pa(result);
    const classified: ProvenanceSource[] = sources.map((source) =>
      source.kind !== 'credential'
        ? source
        : {
            ...source,
            ...(source.container === 'xmp-reference'
              ? { outcome: 'unverifiable' as const, reason: c2paReasons.unsupported }
              : { outcome: result.outcome, reason: c2paReasons[result.reason] }),
            validator: `${C2PA_VALIDATOR_VERSION};${policy.version}`,
          },
    );
    const detected = complete && authorized(photo) ? await detectors.evaluate(bytes) : [];
    // Retain cryptographic evidence and reviewed detectors before verbose declarations.
    return [
      ...classified.filter((source) => source.kind === 'credential'),
      ...detected,
      ...classified.filter((source) => source.kind !== 'credential'),
    ].slice(0, PROVENANCE_SOURCE_LIMIT);
  };
}
