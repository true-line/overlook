import { randomBytes, createHash } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';

import { assertSafeRemotePath, ProviderError, raceWithAbort, type RemoteEntry, type StorageProvider } from './provider.js';
import type { CloudBundle } from './cloud-sync-format.js';

type Objects = CloudBundle['objects'];

/** Immutable ciphertext staging. The authenticated bundle, not a mutable
 * logical pathname, selects the original a committed version promises. */
export class CloudObjectStore {
  private objects: Objects;
  private readonly writes = new Set<string>();

  constructor(
    private readonly options: {
      readonly provider: StorageProvider;
      readonly objects: Objects;
      /** Persist a verified mapping before acknowledging an upload. */
      readonly save: (objects: Objects) => void;
      readonly signal: () => AbortSignal;
    },
  ) {
    this.objects = { ...options.objects };
  }

  snapshot(): Objects {
    return { ...this.objects };
  }

  replace(objects: Objects): void {
    if (this.writes.size > 0) throw new Error('Cannot change cloud object bindings during an upload.');
    this.options.save(objects);
    this.objects = { ...objects };
  }

  async put(logical: string, source: Readable): Promise<{ bytes: number }> {
    assertSafeRemotePath(logical);
    if (this.writes.has(logical)) throw new Error('Cloud object upload is already active.');
    const signal = this.options.signal();
    signal.throwIfAborted();
    const physical = `cloud-sync/objects/${randomBytes(16).toString('hex')}`;
    this.writes.add(logical);
    const digest = createHash('sha256');
    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        digest.update(chunk);
        bytes += chunk.length;
        callback(null, chunk);
      },
    });
    const failSource = (error: Error): void => {
      counter.destroy(error);
    };
    const abort = (): void => {
      source.destroy();
      counter.destroy();
    };
    counter.on('error', () => {
      /* The provider promise reports stream failures. */
    });
    source.on('error', failSource);
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      source.pipe(counter);
      await raceWithAbort(this.options.provider.put(physical, counter), signal);
      signal.throwIfAborted();
      if (!counter.writableFinished) throw new ProviderError('Provider acknowledged an incomplete cloud upload.', 'corrupt', 'object');
      const expected = digest.digest('hex');
      const actual = await raceWithAbort(this.options.provider.verify(physical), signal);
      signal.throwIfAborted();
      if (actual.sha256 !== expected || actual.bytes !== bytes)
        throw new ProviderError('Cloud upload failed verification.', 'corrupt', 'object');
      const objects = { ...this.objects, [logical]: { path: physical, sha256: expected, bytes } };
      this.options.save(objects);
      this.objects = objects;
      return { bytes };
    } finally {
      this.writes.delete(logical);
      signal.removeEventListener('abort', abort);
      source.removeListener('error', failSource);
      source.unpipe(counter);
      source.destroy();
      counter.destroy();
      // Unknown and losing uploads remain unreferenced immutable objects.
      // A late provider completion cannot replace any committed object.
    }
  }

  private binding(logical: string): Objects[string] {
    assertSafeRemotePath(logical);
    const result = this.objects[logical];
    if (result === undefined) throw new ProviderError('Cloud object is absent from this version.', 'not-found', 'object');
    assertSafeRemotePath(result.path);
    return result;
  }

  getStream(logical: string, signal?: AbortSignal): Promise<Readable> {
    return this.options.provider.getStream(this.binding(logical).path, signal);
  }

  async probe(logical: string, signal?: AbortSignal): Promise<{ bytes: number }> {
    const binding = this.binding(logical);
    const result = await this.options.provider.probe(binding.path, signal);
    if (result.bytes !== binding.bytes) throw new ProviderError('Cloud object size changed.', 'corrupt', 'object');
    return result;
  }

  async verify(logical: string): Promise<{ sha256: string; bytes: number }> {
    const binding = this.binding(logical);
    const result = await this.options.provider.verify(binding.path);
    if (result.sha256 !== binding.sha256 || result.bytes !== binding.bytes)
      throw new ProviderError('Cloud object changed.', 'corrupt', 'object');
    return result;
  }

  list(prefix: string): readonly RemoteEntry[] {
    assertSafeRemotePath(prefix);
    return Object.entries(this.objects)
      .filter(([path]) => path.startsWith(`${prefix}/`))
      .map(([path, value]) => ({ path, bytes: value.bytes }));
  }
}
