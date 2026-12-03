import { provenanceDetectorSchema, type ProvenanceSource } from '../../shared/library/provenance.js';

export interface LocalProvenanceDetector {
  readonly name: string;
  readonly version: string;
  readonly limits: string;
  readonly supports: (bytes: Uint8Array) => boolean;
  readonly detect: (
    bytes: Uint8Array,
  ) => Promise<{ readonly result: 'positive' | 'negative' | 'inconclusive'; readonly confidence: number | null }>;
}

/** Static, reviewed implementations only. No executable/model discovery or downloads. */
export class ProvenanceDetectorRegistry {
  private readonly detectors: readonly LocalProvenanceDetector[];
  constructor(detectors: readonly LocalProvenanceDetector[] = []) {
    if (detectors.length > 8 || new Set(detectors.map((detector) => detector.name)).size !== detectors.length)
      throw new Error('invalid detector registry');
    this.detectors = detectors.map((detector) => {
      provenanceDetectorSchema.parse({
        kind: 'detector',
        name: detector.name,
        version: detector.version,
        limits: detector.limits,
        result: 'inconclusive',
        confidence: null,
      });
      return Object.freeze({ ...detector });
    });
  }
  async evaluate(bytes: Uint8Array): Promise<readonly ProvenanceSource[]> {
    const results: ProvenanceSource[] = [];
    for (const detector of this.detectors) {
      try {
        if (!detector.supports(bytes)) continue;
        const detected = await detector.detect(bytes);
        results.push(
          provenanceDetectorSchema.parse({
            kind: 'detector',
            name: detector.name,
            version: detector.version,
            limits: detector.limits,
            result: detected.result,
            confidence: detected.confidence,
          }),
        );
      } catch {
        results.push({
          kind: 'detector',
          name: detector.name,
          version: detector.version,
          limits: detector.limits,
          result: 'inconclusive',
          confidence: null,
        });
      }
    }
    return results;
  }
}
