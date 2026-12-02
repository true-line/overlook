import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';
import { encodeEnvelopeHeader, parseEnvelopeHeader, EnvelopeError, type EnvelopeReference } from './envelope-header.js';
export { ENVELOPE_FORMAT_VERSION, EnvelopeError } from './envelope-header.js';
export type { EnvelopeReference } from './envelope-header.js';

// Streaming AES-256-GCM envelopes per ADR-0004 §cipher/envelope (#67).
// Pure Node — no Electron imports — so node:test exercises every branch.
//
// Envelope layout:
//   v1 header: "OVLK" | 1 u8 | key id u32be | nonce prefix (8 bytes)
//   v2 header: "OVLK" | 2 u8 | key_ref (16 bytes) | version u16be | nonce prefix (8 bytes)
//   chunk  : flags u8 (bit0 = final) | total chunks u32be (0 unless final) |
//            ciphertext length u32be | GCM tag (16) | ciphertext
//
// Nonce = per-blob random 64-bit prefix + 32-bit chunk counter (never reused
// within a key at our volumes). AAD binds photo id, key identity, chunk index, the
// final flag, and the declared total — so reordering, substitution, and
// truncation all fail authentication loudly.

export const CHUNK_SIZE = 4 * 1024 * 1024;

const AUTH_TAG_BYTES = 16;
const CHUNK_PREFIX_LENGTH = 1 + 4 + 4 + AUTH_TAG_BYTES;
const FLAG_FINAL = 0b0000_0001;
// Decrypt-side guard: a forged length cannot make us buffer unbounded input.
const MAX_CHUNK_LENGTH = 2 * CHUNK_SIZE;

export interface EnvelopeKey {
  /** Registry-backed keys emit v2; isolated/pre-migration keys retain v1. */
  readonly reference?: EnvelopeReference | undefined;
  /** ADR-0004 versioned library key id (the Inspector's "KEY #N"). */
  readonly id: number;
  /** 32-byte AES-256 key. */
  readonly key: Buffer;
  /**
   * Reserves a unique 64-bit prefix before an envelope is written. Production
   * library keys provide this through KeyStore; isolated keys retain the
   * legacy random-prefix behavior for compatibility.
   */
  readonly reserveNoncePrefix?: () => Buffer;
}

export interface EnvelopeContext {
  /** Photo id bound into every chunk's AAD. */
  readonly photoId: string;
}

/** Main-memory material and the local custody ID that resolved its identity. */
export interface ResolvedEnvelopeKey {
  readonly id: number;
  readonly key: Buffer;
}
/** Legacy numeric lookup plus reference-only v2 lookup. */
export interface KeyResolver {
  (keyId: number): Buffer | undefined;
  /** v2 never falls back to a numeric id. */
  readonly byReference?: ((reference: EnvelopeReference) => ResolvedEnvelopeKey | undefined) | undefined;
}

function assertKeyBytes(key: Buffer): void {
  if (key.length !== 32) {
    throw new EnvelopeError(`AES-256 key must be 32 bytes, got ${String(key.length)}`);
  }
}

function nonceFor(prefix: Buffer, chunkIndex: number): Buffer {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0);
  nonce.writeUInt32BE(chunkIndex, 8);
  return nonce;
}

function aadFor(context: EnvelopeContext, identity: Buffer, chunkIndex: number, flags: number, totalChunks: number): Buffer {
  const photoId = Buffer.from(context.photoId, 'utf8');
  const fixed = Buffer.alloc(9);
  fixed.writeUInt32BE(chunkIndex, 0);
  fixed.writeUInt8(flags, 4);
  fixed.writeUInt32BE(totalChunks, 5);
  if (identity.length === 4) return Buffer.concat([photoId, identity, fixed]);
  const contextLength = Buffer.alloc(4);
  contextLength.writeUInt32BE(photoId.length);
  // 0xff cannot start a UTF-8 v1 photo context. The length also separates
  // the variable context from v2 identity, even for adversarial contexts.
  return Buffer.concat([Buffer.from([0xff, 2]), contextLength, photoId, identity, fixed]);
}

function sealChunk(
  key: EnvelopeKey,
  noncePrefix: Buffer,
  identity: Buffer,
  context: EnvelopeContext,
  chunkIndex: number,
  plaintext: Buffer,
  final: boolean,
  totalChunks: number,
): Buffer {
  const flags = final ? FLAG_FINAL : 0;
  const cipher = createCipheriv('aes-256-gcm', key.key, nonceFor(noncePrefix, chunkIndex), { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(aadFor(context, identity, chunkIndex, flags, totalChunks));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const prefix = Buffer.alloc(CHUNK_PREFIX_LENGTH);
  prefix.writeUInt8(flags, 0);
  prefix.writeUInt32BE(totalChunks, 1);
  prefix.writeUInt32BE(ciphertext.length, 5);
  cipher.getAuthTag().copy(prefix, 9);
  return Buffer.concat([prefix, ciphertext]);
}

/** Encrypts a plaintext stream into an envelope. */
export function createEncryptStream(key: EnvelopeKey, context: EnvelopeContext, options: { readonly chunkSize?: number } = {}): Transform {
  assertKeyBytes(key.key);
  const chunkSize = options.chunkSize ?? CHUNK_SIZE;
  if (chunkSize <= 0) {
    throw new EnvelopeError('chunkSize must be positive');
  }
  if (chunkSize > MAX_CHUNK_LENGTH) {
    throw new EnvelopeError(`chunkSize ${String(chunkSize)} exceeds the decryptable maximum of ${String(MAX_CHUNK_LENGTH)}`);
  }
  const noncePrefix = key.reserveNoncePrefix?.() ?? randomBytes(8);
  if (noncePrefix.length !== 8) {
    throw new EnvelopeError(`nonce prefix must be 8 bytes, got ${String(noncePrefix.length)}`);
  }
  let pending: Buffer[] = [];
  let pendingLength = 0;
  let chunkIndex = 0;
  let headerWritten = false;

  const header = encodeEnvelopeHeader(key.id, key.reference, noncePrefix);
  const parsedHeader = parseEnvelopeHeader(header);
  if (parsedHeader === null) throw new EnvelopeError('incomplete write header');
  const identity = parsedHeader.identity;
  const writeHeader = (push: (data: Buffer) => void): void => {
    push(header);
    headerWritten = true;
  };

  return new Transform({
    transform(data: Buffer, _encoding, callback): void {
      try {
        if (!headerWritten) {
          writeHeader((b) => this.push(b));
        }
        pending.push(data);
        pendingLength += data.length;
        while (pendingLength >= chunkSize) {
          const joined = Buffer.concat(pending, pendingLength);
          const plaintext = joined.subarray(0, chunkSize);
          const rest = joined.subarray(chunkSize);
          pending = rest.length > 0 ? [Buffer.from(rest)] : [];
          pendingLength = rest.length;
          this.push(sealChunk(key, noncePrefix, identity, context, chunkIndex, Buffer.from(plaintext), false, 0));
          chunkIndex += 1;
        }
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new EnvelopeError(String(error)));
      }
    },
    flush(callback): void {
      try {
        if (!headerWritten) {
          writeHeader((b) => this.push(b));
        }
        const plaintext = Buffer.concat(pending, pendingLength);
        const totalChunks = chunkIndex + 1;
        this.push(sealChunk(key, noncePrefix, identity, context, chunkIndex, plaintext, true, totalChunks));
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new EnvelopeError(String(error)));
      }
    },
  });
}

/** Decrypts an envelope stream; resolveKey supports cross-key-version reads. */
export function createDecryptStream(resolveKey: KeyResolver, context: EnvelopeContext): Transform {
  let buffered = Buffer.alloc(0);
  let headerParsed = false;
  let key: Buffer | undefined;
  let identity: Buffer = Buffer.alloc(0);
  let noncePrefix: Buffer = Buffer.alloc(0);
  let chunkIndex = 0;
  let finalSeen = false;

  const parseHeader = (): boolean => {
    const header = parseEnvelopeHeader(buffered);
    if (header === null) return false;
    key = header.format === 1 ? resolveKey(header.keyId) : resolveKey.byReference?.(header.reference)?.key;
    if (key === undefined) {
      throw new EnvelopeError(
        header.format === 1 ? `no key available for key id ${String(header.keyId)}` : 'no key available for envelope reference',
      );
    }
    assertKeyBytes(key);
    identity = header.identity;
    noncePrefix = header.noncePrefix;
    buffered = Buffer.from(buffered.subarray(header.length));
    headerParsed = true;
    return true;
  };

  const openChunk = (push: (data: Buffer) => void): boolean => {
    if (buffered.length < CHUNK_PREFIX_LENGTH) {
      return false;
    }
    const flags = buffered.readUInt8(0);
    const totalChunks = buffered.readUInt32BE(1);
    const length = buffered.readUInt32BE(5);
    if (length > MAX_CHUNK_LENGTH) {
      throw new EnvelopeError(`chunk length ${String(length)} exceeds the envelope maximum`);
    }
    if (buffered.length < CHUNK_PREFIX_LENGTH + length) {
      return false;
    }
    if (finalSeen) {
      throw new EnvelopeError('data after the final chunk');
    }
    const tag = buffered.subarray(9, 25);
    const ciphertext = buffered.subarray(CHUNK_PREFIX_LENGTH, CHUNK_PREFIX_LENGTH + length);
    const final = (flags & FLAG_FINAL) !== 0;
    if (key === undefined) {
      throw new EnvelopeError('decrypt reached a chunk before the header');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, nonceFor(noncePrefix, chunkIndex), { authTagLength: AUTH_TAG_BYTES });
    decipher.setAAD(aadFor(context, identity, chunkIndex, flags, totalChunks));
    decipher.setAuthTag(tag);
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new EnvelopeError(`chunk ${String(chunkIndex)} failed authentication (tampered, reordered, or wrong context)`);
    }
    if (final) {
      if (totalChunks !== chunkIndex + 1) {
        throw new EnvelopeError(`final chunk declares ${String(totalChunks)} chunks but ${String(chunkIndex + 1)} arrived`);
      }
      finalSeen = true;
    }
    buffered = Buffer.from(buffered.subarray(CHUNK_PREFIX_LENGTH + length));
    chunkIndex += 1;
    if (plaintext.length > 0) {
      push(plaintext);
    }
    return true;
  };

  return new Transform({
    transform(data: Buffer, _encoding, callback): void {
      try {
        buffered = buffered.length === 0 ? Buffer.from(data) : Buffer.concat([buffered, data]);
        if (!headerParsed && !parseHeader()) {
          callback();
          return;
        }
        while (openChunk((b) => this.push(b))) {
          // keep draining complete chunks
        }
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new EnvelopeError(String(error)));
      }
    },
    flush(callback): void {
      if (!headerParsed || !finalSeen || buffered.length > 0) {
        callback(new EnvelopeError('truncated envelope (ended before the final chunk completed)'));
        return;
      }
      callback();
    },
  });
}
