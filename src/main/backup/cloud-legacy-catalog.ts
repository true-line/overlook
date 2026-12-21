import { createHash } from 'node:crypto';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { buffer } from 'node:stream/consumers';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { BlobStore } from '../blobs/blob-store.js';
import { MAX_ENVELOPE_HEADER_BYTES, parseEnvelopeHeader, type EnvelopeReference } from '../crypto/envelope-header.js';
import { createDecryptStream, createEncryptStream } from '../crypto/envelope.js';
import type { KeyStore } from '../crypto/keystore.js';
import { KeyringRepository } from '../db/keyring-repository.js';
import { queryGet } from '../db/sql.js';
import { PhotosRepository } from '../db/photos-repository.js';
import { discoverLegacyRestore } from './restore-discovery.js';
import { cloudCompatibleManifest } from './cloud-bundle-catalog.js';
import { projectCloudCatalog, materializeCloudCatalog } from './cloud-catalog.js';
import { receiveCloudKeys } from './cloud-key-receive.js';
import { cloudDigest, readCloudBytes } from './cloud-sync-format.js';
import type { CloudObjectBinding, CloudObjectStore } from './cloud-object-store.js';
import type { CloudRemoteCatalog } from './cloud-sync-coordinator.js';
import type { createCloudSyncStateStore } from './cloud-sync-state.js';
import { sealRecoveryBootstrap, type recoveryBootstrapResolver } from './recovery-bootstrap.js';
import { ProviderError, type StorageProvider } from './provider.js';

interface LegacyOptions {
  readonly provider: StorageProvider;
  readonly db: BetterSqlite3.Database;
  readonly keys: KeyStore;
  readonly blobs: BlobStore;
  readonly store: ReturnType<typeof createCloudSyncStateStore>;
  readonly objects: CloudObjectStore;
  readonly admit: () => void;
  readonly receivedSource?: boolean;
  readonly progress: (done: number, total: number) => void;
}

/** Validate the original's plaintext address and record the exact ciphertext
 * in one streaming pass. No plaintext is buffered or written to a file. */
async function originalFingerprint(
  source: Readable,
  options: {
    readonly ownerId: string;
    readonly hash: string;
    readonly bytes: number;
    readonly resolver: ReturnType<typeof recoveryBootstrapResolver>;
    readonly signal: AbortSignal;
  },
): Promise<{ sha256: string; bytes: number }> {
  const cipherHash = createHash('sha256');
  const plainHash = createHash('sha256');
  let cipherBytes = 0;
  let plainBytes = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      cipherBytes += chunk.length;
      cipherHash.update(chunk);
      done(null, chunk);
    },
  });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      plainBytes += chunk.length;
      plainHash.update(chunk);
      done();
    },
  });
  await pipeline(source, counted, createDecryptStream(options.resolver, { photoId: options.ownerId }), sink, { signal: options.signal });
  if (plainBytes !== options.bytes || plainHash.digest('hex') !== options.hash)
    throw new ProviderError('Legacy original failed content-address verification.', 'corrupt', 'object');
  return { sha256: cipherHash.digest('hex'), bytes: cipherBytes };
}

/** An opaque original has no public plaintext hash. Verify its master-bound
 * ciphertext claim and stable envelope identity even when its item key is absent. */
async function scopedFingerprint(
  source: Readable,
  expected: { readonly sha256: string; readonly bytes: number },
  reference: EnvelopeReference,
  signal: AbortSignal,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0,
    header = Buffer.alloc(0);
  await pipeline(
    source,
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > expected.bytes) return done(new ProviderError('Legacy scoped ciphertext failed verification.', 'corrupt', 'object'));
        hash.update(chunk);
        if (header.length < MAX_ENVELOPE_HEADER_BYTES)
          header = Buffer.concat([header, chunk.subarray(0, MAX_ENVELOPE_HEADER_BYTES - header.length)]);
        done();
      },
    }),
    { signal },
  );
  const sha256 = hash.digest('hex');
  if (bytes !== expected.bytes || sha256 !== expected.sha256)
    throw new ProviderError('Legacy scoped ciphertext failed verification.', 'corrupt', 'object');
  let parsed: ReturnType<typeof parseEnvelopeHeader>;
  try {
    parsed = parseEnvelopeHeader(header);
  } catch {
    throw new ProviderError('Legacy scoped envelope identity failed verification.', 'corrupt', 'object');
  }
  if (parsed?.format !== 2 || parsed.reference.keyRef !== reference.keyRef || parsed.reference.version !== reference.version)
    throw new ProviderError('Legacy scoped envelope identity failed verification.', 'corrupt', 'object');
  return { sha256, bytes };
}

export async function legacyCatalogUnchanged(provider: StorageProvider, remote: CloudRemoteCatalog, signal: AbortSignal): Promise<boolean> {
  const record = remote.bundle.legacy;
  if (record === undefined || record === null) throw new Error('Legacy catalog has no source fingerprint.');
  const [bootstrap, manifest] = await Promise.all([
    provider.verify('recovery/bootstrap.ovrb'),
    provider.verify(`manifest/gen-${String(record.generation)}.ovlk`),
  ]);
  signal.throwIfAborted();
  // A newer path is also a change, even if the previous retained bytes still match.
  const entries = await provider.list('manifest', signal);
  const generations = entries
    .map((entry) => /^manifest\/gen-(\d+)\.ovlk$/u.exec(entry.path))
    .filter((match) => match !== null)
    .map((match) => Number(match[1]));
  return (
    Math.max(0, ...generations) === record.generation &&
    bootstrap.sha256 === record.bootstrapSha256 &&
    manifest.sha256 === record.manifestSha256
  );
}

/** One-time adoption copies authenticated legacy ciphertext into immutable
 * owned staging. Stored source bytes remain untouched for the legacy writer. */
export async function prepareLegacyCloudCatalog(options: LegacyOptions, signal: AbortSignal): Promise<CloudRemoteCatalog | null> {
  const { provider, db, keys, blobs, store, objects } = options;
  signal.throwIfAborted();
  options.admit();
  try {
    await provider.probe('recovery/bootstrap.ovrb', signal);
  } catch (error) {
    if (error instanceof ProviderError && error.kind === 'not-found') return null;
    throw error;
  }
  const master = keys.masterKeyBytes();
  try {
    const bootstrapHash = cloudDigest(
      await readCloudBytes(await provider.getStream('recovery/bootstrap.ovrb', signal), 1024 * 1024, signal),
    );
    const discovery = await discoverLegacyRestore(provider, master, signal);
    const candidate = discovery.candidates[0];
    if (candidate === undefined || candidate.generation !== discovery.newestGeneration)
      throw new ProviderError('Repair the newest backup before adopting cloud synchronization.', 'corrupt', 'object');
    const manifest = cloudCompatibleManifest(candidate.manifest);
    const identity = await provider.accountIdentity(signal);
    const state = store.load();
    if (identity.accountId !== state.accountId || manifest.libraryId !== state.libraryId)
      throw new ProviderError('Legacy source identity changed.', 'auth');
    if ((await provider.verify('recovery/bootstrap.ovrb')).sha256 !== bootstrapHash)
      throw new ProviderError('Legacy recovery bootstrap changed during adoption.', 'transient', 'object', true);
    signal.throwIfAborted();
    options.admit();
    // Existing Sync & Open copies have a common base if its retained generation
    // still matches the timestamp recorded by restore. Otherwise main asks for
    // an explicit conservative merge instead of guessing deleted records.
    if (state.base === null) {
      const restored = queryGet<{ generatedAt: string }>(db, 'SELECT MAX(last_backup_at) AS generatedAt FROM sync_ledger');
      const base = discovery.candidates.find((item) => item.manifest.generatedAt === restored?.generatedAt);
      if (base !== undefined)
        store.update((value) => ({
          ...value,
          base: { version: base.sealedSha256, contents: projectCloudCatalog(cloudCompatibleManifest(base.manifest)) },
        }));
    }
    receiveCloudKeys({
      bootstrap: discovery.bootstrap,
      registry: manifest.keyring,
      keys,
      repo: new KeyringRepository(db),
      now: new Date().toISOString(),
    });
    if (options.receivedSource === true)
      keys.holdReceivedKeys(
        new Set(
          discovery.bootstrap.keys
            .filter((key) => key.origin === undefined || key.origin === 'local')
            .flatMap((key) => (key.keyRef === undefined ? [] : [key.keyRef])),
        ),
      );
    const remoteKeys = new Map(manifest.keyring.map((key) => [key.keyId, key]));
    const resolver = discovery.resolveKey;
    const staged: Record<string, CloudObjectBinding> = {};
    const scopedOriginals = new Map(
      'scopedMetadata' in manifest
        ? manifest.scopedMetadata.filter((entry) => entry.kind === 'item').map((entry) => [entry.objectId, entry])
        : [],
    );
    const originals = new Map(manifest.photos.filter((photo) => !('coverage' in photo)).map((photo) => [photo.contentHash, photo]));
    const total =
      originals.size + manifest.sidecars.length + manifest.protectedPhotos.reduce((count, photo) => count + photo.objects.length, 0);
    let done = 0;
    try {
      for (const photo of originals.values()) {
        signal.throwIfAborted();
        options.admit();
        const ownerId = photo.assetOwnerId ?? photo.id;
        const key = remoteKeys.get(photo.keyId);
        if (key === undefined) throw new Error('Legacy original key is absent.');
        const path = `blobs/${photo.contentHash.slice(0, 2)}/${photo.contentHash}`;
        const local = queryGet<{ keyRef: string; version: number; ownerId: string }>(
          db,
          `SELECT k.key_ref AS keyRef, k.version, coalesce(p.asset_owner_id, p.id) AS ownerId FROM main.ordinary_visible_photos p
           JOIN keys k ON k.id = p.key_id JOIN sync_ledger l ON l.photo_id = p.id WHERE p.content_hash = ? AND l.status != 'offloaded' LIMIT 1`,
          photo.contentHash,
        );
        const source =
          blobs.hasOriginal(photo.contentHash, photo.id) &&
          local?.ownerId === ownerId &&
          local.keyRef === key.keyRef &&
          local.version === key.version
            ? blobs.getEncryptedStream(photo.contentHash, photo.id)
            : await provider.getStream(path, signal);
        const scoped = scopedOriginals.get(photo.id);
        if (scoped !== undefined && scoped.ciphertext === null)
          throw new ProviderError('Legacy scoped claim failed verification.', 'corrupt', 'object');
        const fingerprint =
          scoped?.ciphertext == null
            ? await originalFingerprint(source, { ownerId, hash: photo.contentHash, bytes: photo.bytes, resolver, signal })
            : await scopedFingerprint(source, scoped.ciphertext, { keyRef: key.keyRef, version: key.version }, signal);
        await objects.restage(path, { path, ...fingerprint, ownerId, keyRef: key.keyRef, keyVersion: key.version });
        const binding = objects.lookup(path);
        if (binding === undefined) throw new Error('Legacy original staging was not recorded.');
        staged[path] = binding;
        options.progress(++done, total);
      }
      for (const sidecar of manifest.sidecars) {
        signal.throwIfAborted();
        options.admit();
        const key = remoteKeys.get(sidecar.keyId);
        if (key === undefined) throw new Error('Legacy companion key is absent.');
        await objects.restage(sidecar.blobPath, {
          path: sidecar.blobPath,
          ...sidecar.ciphertext,
          ownerId: sidecar.ownerId,
          keyRef: key.keyRef,
          keyVersion: key.version,
        });
        const binding = objects.lookup(sidecar.blobPath);
        if (binding === undefined) throw new Error('Legacy companion staging was not recorded.');
        staged[sidecar.blobPath] = binding;
        options.progress(++done, total);
      }
      for (const photo of manifest.protectedPhotos)
        for (const object of photo.objects) {
          signal.throwIfAborted();
          options.admit();
          await objects.restage(object.path, { path: object.path, sha256: object.sha256, bytes: object.bytes });
          const binding = objects.lookup(object.path);
          if (binding === undefined) throw new Error('Protected legacy staging was not recorded.');
          staged[object.path] = binding;
          options.progress(++done, total);
        }
    } finally {
      for (const key of discovery.bootstrap.keys) resolver(key.id)?.fill(0);
    }
    signal.throwIfAborted();
    options.admit();
    const contents = projectCloudCatalog(manifest);
    const compiled = materializeCloudCatalog(contents, {
      template: new PhotosRepository(db).scopedManifestSnapshot(),
      objects: staged,
      generatedAt: manifest.generatedAt,
    });
    const sealed = await buffer(
      Readable.from([JSON.stringify(compiled)]).pipe(createEncryptStream(keys.currentKey(), { photoId: 'manifest' })),
    );
    const bootstrap = sealRecoveryBootstrap(
      {
        schema: 2,
        libraryId: state.libraryId,
        generatedAt: compiled.generatedAt,
        // Protocol generations start at one; the legacy generation is bound
        // separately below. Never invent a predecessor digest for the new chain.
        manifestGeneration: 1,
        manifestSha256: cloudDigest(sealed),
        previousManifest: null,
        keys: keys.exportWrappedKeys(),
      },
      master,
    );
    const legacy = { generation: candidate.generation, bootstrapSha256: bootstrapHash, manifestSha256: candidate.sealedSha256 };
    return {
      contents,
      manifest,
      bundle: {
        schema: 1,
        libraryId: state.libraryId,
        accountId: state.accountId,
        generation: 1,
        parent: null,
        writerId: state.writerId,
        devices: {},
        bootstrap: bootstrap.toString('base64'),
        manifest: sealed.toString('base64'),
        objects: staged,
        legacy,
      },
      head: {
        schema: 1,
        libraryId: state.libraryId,
        accountId: state.accountId,
        generation: 1,
        parent: null,
        fingerprint: cloudDigest(Buffer.from(JSON.stringify(legacy))),
        path: `manifest/gen-${String(candidate.generation)}.ovlk`,
        bundlePath: `cloud-sync/bundles/${'0'.repeat(32)}.ovcb`,
        bundleSha256: cloudDigest(sealed),
      },
    };
  } finally {
    master.fill(0);
  }
}
