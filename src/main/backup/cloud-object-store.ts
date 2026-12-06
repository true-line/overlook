import { randomBytes, createHash } from 'node:crypto';
import { dirname } from 'node:path/posix';
import { addAbortSignal, Transform, Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { assertSafeRemotePath, ProviderError, raceWithAbort, type RemoteEntry, type StorageProvider } from './provider.js';
import type { CloudBundle } from './cloud-sync-format.js';

type Objects = CloudBundle['objects'];
export type CloudObjectBinding = Objects[string];
export interface CloudStagingEntry {
  readonly logical: string;
  readonly binding: CloudObjectBinding;
}

/** Immutable ciphertext staging; a publication selects verified bindings.
 * Runtime persistence writes individual staging rows, never an O(N) catalog
 * JSON replacement for every uploaded object. */
export class CloudObjectStore {
  private objects: Objects;
  private readonly folders = new Map<string, Set<string>>();
  private indexFolders(): void {
    this.folders.clear();
    for (const logical of Object.keys(this.objects)) this.indexBinding(logical);
  }
  private indexBinding(logical: string): void {
    const folder = dirname(logical);
    const paths = this.folders.get(folder) ?? new Set<string>();
    paths.add(logical);
    this.folders.set(folder, paths);
  }
  hasBindings(): boolean {
    return this.folders.size > 0;
  }
  private readonly writes = new Set<string>();
  private readonly listings = new Map<string, readonly RemoteEntry[]>();
  private readonly forceUpload = new Set<string>();
  constructor(
    private readonly options: {
      readonly provider: StorageProvider;
      readonly objects: Objects;
      readonly save: (objects: Objects) => void;
      readonly saveBinding?: (logical: string, binding: CloudObjectBinding) => void;
      readonly beginStage?: (logical: string, physical: string) => void;
      readonly settled?: (logical: string, physical: string) => void;
      readonly notStarted?: (logical: string, physical: string) => void;
      readonly identity?: (logical: string) => Pick<CloudObjectBinding, 'ownerId' | 'keyRef' | 'keyVersion'>;
      readonly signal: () => AbortSignal;
    },
  ) {
    this.objects = { ...options.objects };
    this.indexFolders();
  }

  snapshot(): Objects {
    return { ...this.objects };
  }
  lookup(logical: string): CloudObjectBinding | undefined {
    assertSafeRemotePath(logical);
    const binding = this.objects[logical];
    return binding === undefined ? undefined : { ...binding };
  }

  replace(objects: Objects): void {
    if (this.writes.size > 0) throw new Error('Cannot change cloud object bindings during an upload.');
    this.options.save(objects);
    this.objects = { ...objects };
    this.indexFolders();
    this.listings.clear();
  }
  private record(logical: string, binding: CloudObjectBinding): void {
    if (this.options.saveBinding === undefined) this.options.save({ ...this.objects, [logical]: binding });
    else this.options.saveBinding(logical, binding);
    this.objects[logical] = binding;
    this.indexBinding(logical);
    this.listings.delete(dirname(binding.path));
  }
  private stagePath(logical: string): string {
    // At most 256 physical fan-out directories, also for per-photo sidecars.
    // A logical-prefix listing can inspect actual remote bytes in bounded pages.
    const bucket = createHash('sha256').update(dirname(logical)).digest('hex').slice(0, 2);
    const path = `cloud-sync/objects/${bucket}/${randomBytes(16).toString('hex')}`;
    this.options.beginStage?.(logical, path);
    return path;
  }
  async put(logical: string, source: Readable): Promise<{ bytes: number }> {
    assertSafeRemotePath(logical);
    if (this.writes.has(logical)) throw new Error('Cloud object upload is already active.');
    const signal = this.options.signal();
    signal.throwIfAborted();
    this.writes.add(logical);
    const identity = this.options.identity?.(logical) ?? {};
    const digest = createHash('sha256');
    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        digest.update(chunk);
        bytes += chunk.length;
        callback(null, chunk);
      },
    });
    counter.on('error', () => {
      /* The awaited provider/pipeline reports failures. */
    });
    const failSource = (error: Error): void => {
      counter.destroy(error);
    };
    const abort = (): void => {
      source.destroy();
      counter.destroy();
    };
    source.on('error', failSource);
    signal.addEventListener('abort', abort, { once: true });
    try {
      const previous = this.objects[logical];
      if (previous !== undefined && !this.forceUpload.has(logical)) {
        // Metadata edits dirty an original without changing its ciphertext. Hash
        // it without uploading. A changed original is retried with a fresh stream
        // by the existing backup engine, then gets its own immutable staging path.
        await pipeline(
          source,
          counter,
          new Writable({
            write(_chunk, _encoding, done) {
              done();
            },
          }),
          { signal },
        );
        const sha256 = digest.digest('hex');
        if (
          sha256 !== previous.sha256 ||
          bytes !== previous.bytes ||
          Object.entries(identity).some(([key, value]) => previous[key as keyof CloudObjectBinding] !== value)
        ) {
          this.forceUpload.add(logical);
          throw new ProviderError('Cloud ciphertext changed; retry with fresh immutable staging.', 'transient', 'object', true);
        }
        try {
          await raceWithAbort(this.verify(logical, signal), signal);
        } catch (error) {
          if (!(error instanceof ProviderError) || !['not-found', 'corrupt'].includes(error.kind)) throw error;
          this.forceUpload.add(logical);
          throw new ProviderError('Cloud ciphertext needs fresh immutable staging.', 'transient', 'object', true);
        }
        signal.throwIfAborted();
        return { bytes };
      }
      const physical = this.stagePath(logical);
      source.pipe(counter);
      await raceWithAbort(this.options.provider.put(physical, counter, signal), signal);
      signal.throwIfAborted();
      this.options.settled?.(logical, physical);
      if (!counter.writableFinished) throw new ProviderError('Provider acknowledged an incomplete cloud upload.', 'corrupt', 'object');
      const expected = digest.digest('hex');
      const actual = await raceWithAbort(this.options.provider.verify(physical, signal), signal);
      signal.throwIfAborted();
      if (actual.sha256 !== expected || actual.bytes !== bytes)
        throw new ProviderError('Cloud upload failed verification.', 'corrupt', 'object');
      this.record(logical, { path: physical, sha256: expected, bytes, ...identity });
      this.forceUpload.delete(logical);
      return { bytes };
    } finally {
      this.writes.delete(logical);
      signal.removeEventListener('abort', abort);
      source.removeListener('error', failSource);
      source.unpipe(counter);
      source.destroy();
      counter.destroy();
    }
  }

  /** Reintroducing a version older than the parent requires a new physical
   * path so it cannot race cleanup of that older version. */
  async restage(logical: string, binding: CloudObjectBinding): Promise<void> {
    assertSafeRemotePath(logical);
    assertSafeRemotePath(binding.path);
    const signal = this.options.signal();
    signal.throwIfAborted();
    const copy = this.options.provider.copyIfAbsent;
    if (copy === undefined) throw new ProviderError('Provider cannot restage immutable cloud objects.', 'transient', 'provider', true);
    const path = this.stagePath(logical);
    const copied = await raceWithAbort(copy.call(this.options.provider, binding.path, path, signal), signal);
    signal.throwIfAborted();
    if (!copied) {
      this.options.notStarted?.(logical, path);
      throw new ProviderError('Immutable cloud staging path already exists.', 'corrupt', 'object');
    }
    this.options.settled?.(logical, path);
    const verified = await raceWithAbort(this.options.provider.verify(path, signal), signal);
    signal.throwIfAborted();
    if (verified.sha256 !== binding.sha256 || verified.bytes !== binding.bytes)
      throw new ProviderError('Restaged cloud object failed verification.', 'corrupt', 'object');
    this.record(logical, { ...binding, path });
  }
  private binding(logical: string): CloudObjectBinding {
    assertSafeRemotePath(logical);
    const result = this.objects[logical];
    if (result === undefined) throw new ProviderError('Cloud object is absent from this version.', 'not-found', 'object');
    assertSafeRemotePath(result.path);
    return result;
  }
  async getStream(logical: string, signal?: AbortSignal): Promise<Readable> {
    const binding = this.binding(logical);
    const source = await this.options.provider.getStream(binding.path, signal);
    const digest = createHash('sha256');
    let bytes = 0;
    const checked = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > binding.bytes) {
          callback(new ProviderError('Cloud object grew beyond its binding.', 'corrupt', 'object'));
          return;
        }
        digest.update(chunk);
        callback(null, chunk);
      },
      flush(callback) {
        callback(
          bytes !== binding.bytes || digest.digest('hex') !== binding.sha256
            ? new ProviderError('Cloud object changed.', 'corrupt', 'object')
            : null,
        );
      },
    });
    const fail = (error: Error): void => {
      checked.destroy(error);
    };
    source.on('error', fail);
    checked.once('close', () => {
      source.removeListener('error', fail);
      source.destroy();
    });
    if (signal !== undefined) addAbortSignal(signal, checked);
    source.pipe(checked);
    return checked;
  }
  async probe(logical: string, signal?: AbortSignal): Promise<{ bytes: number }> {
    const binding = this.binding(logical);
    const result = await this.options.provider.probe(binding.path, signal);
    if (result.bytes !== binding.bytes) throw new ProviderError('Cloud object size changed.', 'corrupt', 'object');
    return result;
  }
  async verify(logical: string, signal?: AbortSignal): Promise<{ sha256: string; bytes: number }> {
    const binding = this.binding(logical);
    const result = await this.options.provider.verify(binding.path, signal);
    if (result.sha256 !== binding.sha256 || result.bytes !== binding.bytes)
      throw new ProviderError('Cloud object changed.', 'corrupt', 'object');
    return result;
  }
  async list(prefix: string, signal?: AbortSignal): Promise<readonly RemoteEntry[]> {
    assertSafeRemotePath(prefix);
    signal?.throwIfAborted();
    const groups = new Map<string, Array<[string, CloudObjectBinding]>>();
    const folder = this.folders.get(prefix);
    const candidates = folder === undefined ? Object.keys(this.objects) : [...folder];
    for (const logical of candidates) {
      if (prefix !== '.' && !logical.startsWith(`${prefix}/`)) continue;
      const binding = this.objects[logical];
      if (binding === undefined) throw new Error('Cloud folder index lost its binding.');
      const folder = dirname(binding.path);
      const entries = groups.get(folder) ?? [];
      entries.push([logical, binding]);
      groups.set(folder, entries);
    }
    const result: RemoteEntry[] = [];
    for (const [folder, bindings] of groups) {
      signal?.throwIfAborted();
      let entries = this.listings.get(folder);
      if (entries === undefined) {
        entries = await this.options.provider.list(folder, signal);
        if (this.listings.size >= 256) {
          const oldest = this.listings.keys().next().value;
          if (oldest !== undefined) this.listings.delete(oldest);
        }
        this.listings.set(folder, entries);
      }
      const actual = new Map(entries.map((entry) => [entry.path, entry.bytes]));
      for (const [logical, binding] of bindings) {
        const bytes = actual.get(binding.path);
        if (bytes !== undefined) {
          if (bytes !== binding.bytes) throw new ProviderError('Cloud listed object size changed.', 'corrupt', 'object');
          result.push({ path: logical, bytes });
        }
      }
    }
    return result;
  }
}
