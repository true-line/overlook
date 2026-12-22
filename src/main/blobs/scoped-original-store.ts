import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, opendir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { publishStagedFile, syncDirectoryEntry, syncFileData } from '../filesystem/durability.js';
import type { BlobStore } from './blob-store.js';
import type { KeyResolver } from '../crypto/envelope.js';

const REF = /^[0-9a-f]{64}$/u;

export class ScopedOriginalError extends Error {
  override readonly name = 'ScopedOriginalError';
}

/** Durable ciphertext waiting for its item key after recovery. */
export class ScopedOriginalStore {
  private readonly directory: string;
  constructor(dataDir: string) {
    this.directory = join(dataDir, 'scoped-originals');
  }

  private path(ref: string): string {
    if (!REF.test(ref)) throw new Error('invalid scoped original reference');
    return join(this.directory, ref.slice(0, 2), ref);
  }

  has(ref: string): boolean {
    return existsSync(this.path(ref));
  }

  encryptedStream(ref: string, signal?: AbortSignal): Readable {
    return createReadStream(this.path(ref), { signal });
  }

  /** Scan actual staged objects, not every item in a large catalog. */
  async *refs(signal?: AbortSignal): AsyncGenerator<string> {
    signal?.throwIfAborted();
    let root: Awaited<ReturnType<typeof opendir>>;
    try {
      root = await opendir(this.directory);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
    for await (const folder of root) {
      signal?.throwIfAborted();
      if (!folder.isDirectory() || !/^[a-f0-9]{2}$/u.test(folder.name)) continue;
      for await (const file of await opendir(join(this.directory, folder.name))) {
        signal?.throwIfAborted();
        if (file.isFile() && REF.test(file.name) && file.name.startsWith(folder.name)) yield file.name;
      }
    }
  }

  async ciphertextInfo(ref: string, signal?: AbortSignal): Promise<{ sha256: string; bytes: number }> {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(this.path(ref), { signal })) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(data);
      bytes += data.length;
    }
    return { sha256: hash.digest('hex'), bytes };
  }

  async verify(ref: string, expected: { readonly sha256: string; readonly bytes: number }, signal?: AbortSignal): Promise<boolean> {
    if (!this.has(ref)) return false;
    const actual = await this.ciphertextInfo(ref, signal);
    return actual.sha256 === expected.sha256 && actual.bytes === expected.bytes;
  }

  async discard(ref: string): Promise<void> {
    await rm(this.path(ref), { force: true });
  }

  async restore(
    ref: string,
    ciphertext: Readable,
    expected: { readonly sha256: string; readonly bytes: number },
    signal?: AbortSignal,
  ): Promise<void> {
    const destination = this.path(ref);
    if (!REF.test(expected.sha256) || !Number.isSafeInteger(expected.bytes) || expected.bytes < 0)
      throw new Error('invalid ciphertext claim');
    await mkdir(dirname(destination), { recursive: true });
    const stage = join(dirname(destination), `.restore-${randomBytes(16).toString('hex')}`);
    const hash = createHash('sha256');
    let bytes = 0;
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > expected.bytes) return callback(new ScopedOriginalError('scoped ciphertext exceeds manifest size'));
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(ciphertext, verify, createWriteStream(stage, { flags: 'wx' }), { signal });
      await syncFileData(stage);
      if (hash.digest('hex') !== expected.sha256 || bytes !== expected.bytes)
        throw new ScopedOriginalError('scoped ciphertext failed verification');
      signal?.throwIfAborted();
      try {
        await publishStagedFile(stage, destination);
      } catch (error) {
        if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = await this.ciphertextInfo(ref);
        if (existing.sha256 !== expected.sha256 || existing.bytes !== expected.bytes)
          throw new ScopedOriginalError('scoped ciphertext conflicts with existing object', { cause: error });
      }
      await rm(stage, { force: true });
      await syncDirectoryEntry(dirname(destination));
      await syncDirectoryEntry(this.directory);
      await syncDirectoryEntry(dirname(this.directory));
    } catch (error) {
      await rm(stage, { force: true });
      throw error;
    }
  }

  /** Authentication and plaintext address verification happen before promotion. */
  async materialize(
    ref: string,
    blobs: BlobStore,
    contentHash: string,
    resolveKey: KeyResolver,
    photoId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    await blobs.restoreOriginal(contentHash, createReadStream(this.path(ref), { signal }), resolveKey, photoId, signal);
  }
}
