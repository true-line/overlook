import { open } from 'node:fs/promises';

import { MAX_ENVELOPE_HEADER_BYTES, ENVELOPE_CHUNK_PREFIX_BYTES, parseEnvelopeHeader, EnvelopeError } from '../crypto/envelope-header.js';

export interface LocalOriginalInspection {
  readonly bytes: number;
  readonly fingerprint: string;
}

/** A cheap observation, not an authentication claim. A changed identity or
 * timestamp forces a full authenticated hash before health can be recorded. */
export async function inspectLocalOriginal(path: string): Promise<LocalOriginalInspection> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat({ bigint: true });
    const header = Buffer.alloc(MAX_ENVELOPE_HEADER_BYTES);
    if (!info.isFile() || info.size < 42n || info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new EnvelopeError('local original is not a complete envelope');
    }
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const parsed = parseEnvelopeHeader(header.subarray(0, bytesRead));
    if (parsed === null || info.size < BigInt(parsed.length + ENVELOPE_CHUNK_PREFIX_BYTES)) {
      throw new EnvelopeError('local original has an invalid envelope header');
    }
    return {
      bytes: Number(info.size),
      fingerprint: `${String(info.dev)}:${String(info.ino)}:${String(info.size)}:${String(info.mtimeNs)}:${String(info.ctimeNs)}`,
    };
  } finally {
    await file.close();
  }
}
