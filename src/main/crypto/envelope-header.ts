/** Versioned envelope framing. Parsing is bounded to at most 31 bytes. */
export const ENVELOPE_FORMAT_VERSION = 2;
export const MAX_ENVELOPE_HEADER_BYTES = 31;
export const ENVELOPE_CHUNK_PREFIX_BYTES = 25;
const MAGIC = Buffer.from('OVLK', 'ascii');

export interface EnvelopeReference {
  readonly keyRef: string;
  readonly version: number;
}
export type EnvelopeHeader = {
  readonly length: number;
  readonly noncePrefix: Buffer;
  readonly identity: Buffer;
} & ({ readonly format: 1; readonly keyId: number } | { readonly format: 2; readonly reference: EnvelopeReference });

export class EnvelopeError extends Error {
  override readonly name = 'EnvelopeError';
}

export function encodeEnvelopeHeader(keyId: number, reference: EnvelopeReference | undefined, noncePrefix: Buffer): Buffer {
  if (noncePrefix.length !== 8) throw new EnvelopeError('nonce prefix must be 8 bytes');
  if (reference === undefined) {
    const header = Buffer.alloc(17);
    MAGIC.copy(header);
    header[4] = 1;
    header.writeUInt32BE(keyId, 5);
    noncePrefix.copy(header, 9);
    return header;
  }
  if (
    !/^[0-9a-f]{32}$/u.test(reference.keyRef) ||
    !Number.isInteger(reference.version) ||
    reference.version < 1 ||
    reference.version > 65535
  ) {
    throw new EnvelopeError('invalid envelope key reference or version');
  }
  const header = Buffer.alloc(MAX_ENVELOPE_HEADER_BYTES);
  MAGIC.copy(header);
  header[4] = ENVELOPE_FORMAT_VERSION;
  Buffer.from(reference.keyRef, 'hex').copy(header, 5);
  header.writeUInt16BE(reference.version, 21);
  noncePrefix.copy(header, 23);
  return header;
}

/** null means more header bytes are needed; unknown/malformed framing fails closed. */
export function parseEnvelopeHeader(bytes: Buffer): EnvelopeHeader | null {
  if (bytes.length < 5) return null;
  if (!bytes.subarray(0, 4).equals(MAGIC)) throw new EnvelopeError('not an Overlook envelope (bad magic)');
  const format = bytes[4];
  if (format !== 1 && format !== 2) throw new EnvelopeError(`unsupported envelope format version ${String(format)}`);
  const length = format === 1 ? 17 : MAX_ENVELOPE_HEADER_BYTES;
  if (bytes.length < length) return null;
  if (format === 1) {
    return {
      format,
      length,
      keyId: bytes.readUInt32BE(5),
      noncePrefix: Buffer.from(bytes.subarray(9, 17)),
      identity: Buffer.from(bytes.subarray(5, 9)),
    };
  }
  const version = bytes.readUInt16BE(21);
  if (version === 0) throw new EnvelopeError('invalid envelope key version');
  return {
    format,
    length,
    reference: { keyRef: bytes.subarray(5, 21).toString('hex'), version },
    noncePrefix: Buffer.from(bytes.subarray(23, 31)),
    // Domain separation and the complete reference/version are authenticated in every chunk.
    identity: Buffer.from(bytes.subarray(0, 23)),
  };
}
