import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { randomBytes } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

import {
  createDecryptStream,
  createEncryptStream,
  EnvelopeError,
  ENVELOPE_FORMAT_VERSION,
  type EnvelopeKey,
  type KeyResolver,
} from '../../src/main/crypto/envelope.js';

const KEY_1: EnvelopeKey = { id: 1, key: randomBytes(32) };
const KEY_2: EnvelopeKey = { id: 2, key: randomBytes(32) };
const RESOLVE: KeyResolver = (id) => (id === 1 ? KEY_1.key : id === 2 ? KEY_2.key : undefined);
const CONTEXT = { photoId: '01J8ULID0PHOTO' };

async function encrypt(plaintext: Buffer, key = KEY_1, chunkSize = 1024): Promise<Buffer> {
  return buffer(Readable.from([plaintext]).pipe(createEncryptStream(key, CONTEXT, { chunkSize })));
}

async function decrypt(envelope: Buffer, resolve: KeyResolver = RESOLVE, context = CONTEXT): Promise<Buffer> {
  return buffer(Readable.from([envelope]).pipe(createDecryptStream(resolve, context)));
}

describe('envelope round-trips', () => {
  test('uses a key-supplied monotonic nonce prefix', async () => {
    let next = 7n;
    const key: EnvelopeKey = {
      ...KEY_1,
      reserveNoncePrefix: () => {
        const prefix = Buffer.alloc(8);
        prefix.writeBigUInt64BE(next);
        next += 1n;
        return prefix;
      },
    };
    const first = await encrypt(Buffer.from('first'), key);
    const second = await encrypt(Buffer.from('second'), key);
    assert.equal(first.subarray(9, 17).readBigUInt64BE(), 7n);
    assert.equal(second.subarray(9, 17).readBigUInt64BE(), 8n);
    assert.deepEqual(await decrypt(first), Buffer.from('first'));
    assert.deepEqual(await decrypt(second), Buffer.from('second'));
  });

  test('empty plaintext', async () => {
    const envelope = await encrypt(Buffer.alloc(0));
    assert.deepEqual(await decrypt(envelope), Buffer.alloc(0));
  });

  test('small single-chunk plaintext', async () => {
    const plaintext = Buffer.from('originals stay on disk, encrypted with your key');
    assert.deepEqual(await decrypt(await encrypt(plaintext)), plaintext);
  });

  test('large multi-chunk plaintext survives arbitrary write boundaries', async () => {
    const plaintext = randomBytes(1024 * 1024 + 313);
    const envelope = await encrypt(plaintext, KEY_1, 64 * 1024);
    // Re-feed the envelope in awkward slices to exercise the buffering paths.
    const slices: Buffer[] = [];
    for (let offset = 0; offset < envelope.length; offset += 7777) {
      slices.push(envelope.subarray(offset, Math.min(offset + 7777, envelope.length)));
    }
    const roundTripped = await buffer(Readable.from(slices).pipe(createDecryptStream(RESOLVE, CONTEXT)));
    assert.deepEqual(roundTripped, plaintext);
  });

  test('exact chunk-size boundary plaintext', async () => {
    const plaintext = randomBytes(2048);
    assert.deepEqual(await decrypt(await encrypt(plaintext, KEY_1, 1024)), plaintext);
  });

  test('cross-key-version decrypt picks the right key by id', async () => {
    const plaintext = randomBytes(4096);
    const envelope = await encrypt(plaintext, KEY_2);
    assert.deepEqual(await decrypt(envelope), plaintext);
  });
});

describe('envelope failure modes', () => {
  test('a flipped ciphertext byte fails authentication', async () => {
    const envelope = await encrypt(randomBytes(4000));
    const tampered = Buffer.from(envelope);
    const index = tampered.length - 10;
    tampered[index] = (tampered[index] ?? 0) ^ 0xff;
    await assert.rejects(decrypt(tampered), (error: unknown) => {
      assert.ok(error instanceof EnvelopeError);
      assert.match(error.message, /failed authentication/);
      return true;
    });
  });

  test('a flipped header byte (key id) fails loudly', async () => {
    const envelope = await encrypt(randomBytes(64));
    const tampered = Buffer.from(envelope);
    tampered[7] = 99; // key id low byte → unknown key
    await assert.rejects(decrypt(tampered), /no key available for key id/);
  });

  test('unknown key id names the key it wanted', async () => {
    const envelope = await encrypt(randomBytes(64), KEY_2);
    await assert.rejects(
      decrypt(envelope, () => undefined),
      /no key available for key id 2/,
    );
  });

  test('wrong photo id context fails authentication', async () => {
    const envelope = await encrypt(randomBytes(64));
    await assert.rejects(decrypt(envelope, RESOLVE, { photoId: 'someone-else' }), /failed authentication/);
  });

  test('truncated envelope fails loudly', async () => {
    const envelope = await encrypt(randomBytes(5000), KEY_1, 1024);
    await assert.rejects(decrypt(envelope.subarray(0, envelope.length - 20)), /truncated envelope/);
  });

  test('dropping a whole trailing chunk is detected via the declared total', async () => {
    const plaintext = randomBytes(3 * 1024);
    const envelope = await encrypt(plaintext, KEY_1, 1024);
    // Build an envelope missing its middle chunk: header + first chunk + final chunk.
    // The final chunk's AAD-bound index no longer matches, so auth fails first.
    const headerLength = 4 + 1 + 4 + 8;
    const chunkLengthAt = (offset: number): number => envelope.readUInt32BE(offset + 5);
    const c1 = headerLength;
    const c1Len = 25 + chunkLengthAt(c1);
    const c2 = c1 + c1Len;
    const c2Len = 25 + chunkLengthAt(c2);
    const spliced = Buffer.concat([envelope.subarray(0, c2), envelope.subarray(c2 + c2Len)]);
    await assert.rejects(decrypt(spliced), /failed authentication/);
  });

  test('reordered chunks fail authentication', async () => {
    const envelope = await encrypt(randomBytes(2048), KEY_1, 1024);
    const headerLength = 17;
    const lenAt = (offset: number): number => envelope.readUInt32BE(offset + 5);
    const c1 = headerLength;
    const c1Len = 25 + lenAt(c1);
    const c2 = c1 + c1Len;
    const c2Len = 25 + lenAt(c2);
    const swapped = Buffer.concat([
      envelope.subarray(0, c1),
      envelope.subarray(c2, c2 + c2Len),
      envelope.subarray(c1, c1 + c1Len),
      envelope.subarray(c2 + c2Len),
    ]);
    await assert.rejects(decrypt(swapped), /failed authentication/);
  });

  test('bad magic and unsupported version are rejected', async () => {
    const envelope = await encrypt(randomBytes(16));
    const badMagic = Buffer.from(envelope);
    badMagic[0] = 0x58;
    await assert.rejects(decrypt(badMagic), /bad magic/);
    const badVersion = Buffer.from(envelope);
    badVersion[4] = 9;
    await assert.rejects(decrypt(badVersion), /unsupported envelope format version 9/);
  });

  test('forged oversized chunk length is rejected before buffering', async () => {
    const envelope = await encrypt(randomBytes(16));
    const forged = Buffer.from(envelope);
    forged.writeUInt32BE(0x7fffffff, 17 + 5);
    await assert.rejects(decrypt(forged), /exceeds the envelope maximum/);
  });

  test('data appended after the final chunk is rejected', async () => {
    const envelope = await encrypt(randomBytes(16));
    const extended = Buffer.concat([envelope, Buffer.alloc(30)]);
    await assert.rejects(decrypt(extended), /(data after the final chunk|truncated envelope)/);
  });

  test('a 16-byte key is refused', () => {
    assert.throws(() => createEncryptStream({ id: 1, key: randomBytes(16) }, CONTEXT), /AES-256 key must be 32 bytes/);
  });

  test('a resolver returning a wrong-length key is refused', async () => {
    const envelope = await encrypt(randomBytes(16));
    await assert.rejects(
      decrypt(envelope, () => randomBytes(16)),
      /AES-256 key must be 32 bytes/,
    );
  });

  test('a key allocator returning a wrong-length nonce prefix is refused', () => {
    assert.throws(
      () => createEncryptStream({ ...KEY_1, reserveNoncePrefix: () => Buffer.alloc(7) }, CONTEXT),
      /nonce prefix must be 8 bytes/u,
    );
  });

  test('a valid-tag chunk declaring the wrong total is rejected (buggy-encryptor guard)', async () => {
    // Hand-seal a single-chunk envelope whose final chunk truthfully binds
    // totalChunks=2 in its AAD (so the tag verifies) while only one chunk
    // exists — only the declared-total check can catch this.
    const { createCipheriv } = await import('node:crypto');
    const noncePrefix = randomBytes(8);
    const header = Buffer.alloc(17);
    Buffer.from('OVLK', 'ascii').copy(header, 0);
    header.writeUInt8(1, 4);
    header.writeUInt32BE(KEY_1.id, 5);
    noncePrefix.copy(header, 9);

    const nonce = Buffer.alloc(12);
    noncePrefix.copy(nonce, 0);
    nonce.writeUInt32BE(0, 8);
    const photoId = Buffer.from(CONTEXT.photoId, 'utf8');
    const fixed = Buffer.alloc(13);
    fixed.writeUInt32BE(KEY_1.id, 0);
    fixed.writeUInt32BE(0, 4);
    fixed.writeUInt8(1, 8); // final flag
    fixed.writeUInt32BE(2, 9); // lies: declares two chunks
    const cipher = createCipheriv('aes-256-gcm', KEY_1.key, nonce);
    cipher.setAAD(Buffer.concat([photoId, fixed]));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from('x')), cipher.final()]);
    const prefix = Buffer.alloc(25);
    prefix.writeUInt8(1, 0);
    prefix.writeUInt32BE(2, 1);
    prefix.writeUInt32BE(ciphertext.length, 5);
    cipher.getAuthTag().copy(prefix, 9);

    await assert.rejects(decrypt(Buffer.concat([header, prefix, ciphertext])), /final chunk declares 2 chunks but 1 arrived/);
  });

  test('a chunk size beyond the decrypt limit is refused at encrypt time', () => {
    assert.throws(() => createEncryptStream(KEY_1, CONTEXT, { chunkSize: 9 * 1024 * 1024 }), /exceeds the decryptable maximum/);
  });

  test('non-positive chunk size is refused', () => {
    assert.throws(() => createEncryptStream(KEY_1, CONTEXT, { chunkSize: 0 }), /chunkSize must be positive/);
  });
});

describe('streaming behavior', () => {
  test('output flows before input completes (bounded buffering)', async () => {
    const chunkSize = 64 * 1024;
    const totalChunks = 32;
    let firstOutputAtInputChunk = -1;
    let inputChunksFed = 0;

    const source = new Readable({
      read(): void {
        if (inputChunksFed < totalChunks) {
          inputChunksFed += 1;
          this.push(randomBytes(chunkSize));
        } else {
          this.push(null);
        }
      },
    });

    const encryptStream = createEncryptStream(KEY_1, CONTEXT, { chunkSize });
    encryptStream.on('data', () => {
      if (firstOutputAtInputChunk === -1) {
        firstOutputAtInputChunk = inputChunksFed;
      }
    });
    const devnull = new Writable({
      write(_chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        callback();
      },
    });
    await pipeline(source, encryptStream, devnull);

    assert.notEqual(firstOutputAtInputChunk, -1);
    assert.ok(
      firstOutputAtInputChunk < totalChunks / 2,
      `first output arrived at input chunk ${String(firstOutputAtInputChunk)} of ${String(totalChunks)} — encryption is buffering, not streaming`,
    );
  });
});

describe('reference envelope v2 (#1131)', () => {
  const reference = { keyRef: '0123456789abcdef0123456789abcdef', version: 7 };
  const key: EnvelopeKey = { ...KEY_1, reference };
  const resolver: KeyResolver = Object.assign((_id: number): Buffer | undefined => undefined, {
    byReference: (candidate: typeof reference) =>
      candidate.keyRef === reference.keyRef && candidate.version === reference.version ? { id: 99, key: key.key } : undefined,
  });

  test('carries only the reference/version and reads under a different local numeric id', async () => {
    const plaintext = randomBytes(2049);
    const sealed = await encrypt(plaintext, key);
    assert.equal(sealed[4], ENVELOPE_FORMAT_VERSION);
    assert.equal(sealed.subarray(5, 21).toString('hex'), reference.keyRef);
    assert.equal(sealed.readUInt16BE(21), 7);
    assert.deepEqual(await decrypt(sealed, resolver), plaintext);
    const slices = Array.from(sealed, (value) => Buffer.from([value]));
    assert.deepEqual(
      await buffer(Readable.from(slices).pipe(createDecryptStream(resolver, CONTEXT))),
      plaintext,
      'one-byte fragmented headers/chunks',
    );
  });

  test('does not fall back to numeric resolution and refuses unknown reference/version', async () => {
    const sealed = await encrypt(Buffer.from('reference only'), key);
    let numericCalls = 0;
    await assert.rejects(
      decrypt(sealed, () => {
        numericCalls += 1;
        return key.key;
      }),
      /no key available for envelope reference/u,
    );
    assert.equal(numericCalls, 0);
    for (const offset of [5, 22]) {
      const changed = Buffer.from(sealed);
      changed[offset] = (changed[offset] ?? 0) ^ 1;
      await assert.rejects(decrypt(changed, resolver), /no key available for envelope reference/u);
    }
  });

  test('authenticates framing/reference/version even if two identities resolve to identical material', async () => {
    const sealed = await encrypt(randomBytes(32), key);
    const aliases: KeyResolver = Object.assign(() => key.key, { byReference: () => ({ id: 99, key: key.key }) });
    for (const offset of [5, 21, 22, 23]) {
      const changed = Buffer.from(sealed);
      changed[offset] = (changed[offset] ?? 0) ^ 1;
      await assert.rejects(decrypt(changed, aliases), /authentication/u);
    }
    const downgraded = Buffer.from(sealed);
    downgraded[4] = 1;
    await assert.rejects(decrypt(downgraded, aliases));
    await assert.rejects(decrypt(sealed, resolver, { photoId: 'other-photo' }), /authentication/u);
  });

  test('rejects truncated headers, zero versions, unknown formats and oversized chunks', async () => {
    const sealed = await encrypt(Buffer.from('bounded framing'), key);
    for (let end = 0; end < 31; end += 1) await assert.rejects(decrypt(sealed.subarray(0, end), resolver), /truncated/u);
    const zero = Buffer.from(sealed);
    zero.writeUInt16BE(0, 21);
    await assert.rejects(decrypt(zero, resolver), /invalid envelope key version/u);
    const forged = Buffer.from(sealed);
    forged.writeUInt32BE(0x7fffffff, 31 + 5);
    await assert.rejects(decrypt(forged, resolver), /exceeds the envelope maximum/u);
  });

  test('rejects malformed writer identities instead of emitting legacy bytes', () => {
    for (const invalid of [
      { keyRef: 'bad', version: 1 },
      { ...reference, version: 0 },
      { ...reference, version: 65536 },
      { ...reference, version: 1.5 },
    ]) {
      assert.throws(() => createEncryptStream({ ...key, reference: invalid }, CONTEXT), /invalid envelope key/u);
    }
  });
});

// Generated by the v1 writer on main f61a35c5, before the v2 implementation.
test('reads a frozen legacy v1 envelope without changing its AAD contract (#1131)', async () => {
  const sealed = Buffer.from(
    '4f564c4b0100000007020202020202020201000000010000000e353ca6239b71fd0013f44370467f170edce04b914dcce9ebd305e748d35a',
    'hex',
  );
  assert.equal(
    (await decrypt(sealed, (id) => (id === 7 ? Buffer.alloc(32, 3) : undefined), { photoId: 'legacy-photo' })).toString(),
    'legacy fixture',
  );
});

test('v2 AAD cannot be reinterpreted as v1 with a chosen context/reference (#1131)', async () => {
  const reference = { keyRef: Buffer.from('abcdefghijklmnop').toString('hex'), version: 1 };
  const key = { id: 1, key: KEY_1.key, reference };
  const sealed = await buffer(Readable.from([Buffer.from('bound format')]).pipe(createEncryptStream(key, { photoId: 'subject' })));
  const counterfeit = Buffer.alloc(17);
  Buffer.from('OVLK').copy(counterfeit);
  counterfeit[4] = 1;
  counterfeit.writeUInt32BE(0x6f700001, 5);
  sealed.subarray(23, 31).copy(counterfeit, 9);
  const legacy = Buffer.concat([counterfeit, sealed.subarray(31)]);
  await assert.rejects(
    decrypt(legacy, () => KEY_1.key, { photoId: 'subjectOVLK\u0002abcdefghijklmn' }),
    /authentication/u,
  );
});
