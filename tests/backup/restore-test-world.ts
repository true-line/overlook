import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { buildBackupManifestV2, type BackupManifestPhotoV2, type BackupManifestV2 } from '../../src/main/backup/backup-manifest.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import type { ProviderAuthState, ProviderQuota, RemoteEntry, StorageProvider } from '../../src/main/backup/provider.js';
import { sealRecoveryBootstrap } from '../../src/main/backup/recovery-bootstrap.js';
import type { RestoreEngineDeps } from '../../src/main/backup/restore-engine.js';
import type { RestoreProgress } from '../../src/main/backup/restore-types.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { KeyStore, type SafeStorageLike } from '../../src/main/crypto/keystore.js';
import { sampleJpeg } from '../../src/main/library/seed.js';

export const LIBRARY_ID = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
export const GENERATED_AT = '2026-07-14T23:00:00.000Z';

export const fakeSafeStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value, 'utf8'),
  decryptString: (value) => value.toString('utf8'),
};

class CountingProvider implements StorageProvider {
  readonly capabilities;
  readonly id: string;
  readonly label: string;
  readonly gets: string[] = [];

  constructor(private readonly inner: StorageProvider) {
    this.capabilities = inner.capabilities;
    this.id = inner.id;
    this.label = inner.label;
  }

  listLibraries(): Promise<readonly string[]> {
    return this.inner.listLibraries();
  }

  forLibrary(libraryId: string): StorageProvider {
    return new CountingProvider(this.inner.forLibrary(libraryId));
  }

  authState(): Promise<ProviderAuthState> {
    return this.inner.authState();
  }

  accountIdentity(signal?: AbortSignal) {
    return this.inner.accountIdentity(signal);
  }

  put(path: string, bytes: Readable): Promise<{ bytes: number }> {
    return this.inner.put(path, bytes);
  }

  getStream(path: string): Promise<Readable> {
    this.gets.push(path);
    return this.inner.getStream(path);
  }

  probe(path: string, signal?: AbortSignal): Promise<{ bytes: number }> {
    return this.inner.probe(path, signal);
  }

  list(prefix: string): Promise<readonly RemoteEntry[]> {
    return this.inner.list(prefix);
  }

  delete(path: string): Promise<void> {
    return this.inner.delete(path);
  }

  quota(): Promise<ProviderQuota> {
    return this.inner.quota();
  }

  verify(path: string): Promise<{ sha256: string; bytes: number }> {
    return this.inner.verify(path);
  }
}

interface RestoreWorld {
  readonly provider: MockProvider;
  readonly counting: CountingProvider;
  readonly keyStore: KeyStore;
  readonly masterKey: Buffer;
  readonly targetDir: string;
  readonly photos: readonly BackupManifestPhotoV2[];
  readonly plaintextById: ReadonlyMap<string, Buffer>;
  readonly progress: RestoreProgress[];
  readonly deps: RestoreEngineDeps;
}

export async function put(provider: StorageProvider, path: string, bytes: Buffer): Promise<void> {
  await provider.put(path, Readable.from([bytes]));
}

export async function sealManifest(value: unknown, keyStore: KeyStore): Promise<Buffer> {
  return buffer(
    Readable.from([Buffer.from(JSON.stringify(value))]).pipe(createEncryptStream(keyStore.currentKey(), { photoId: 'manifest' })),
  );
}

export function makeManifest(photos: readonly BackupManifestPhotoV2[]): BackupManifestV2 {
  return buildBackupManifestV2({
    libraryId: LIBRARY_ID,
    generatedAt: GENERATED_AT,
    snapshot: {
      databaseSchema: 3,
      keyIds: [1],
      totals: { photos: photos.length, bytes: photos.reduce((sum, photo) => sum + photo.bytes, 0), albums: 1 },
      photos,
      albums: [
        {
          id: 'A1',
          name: 'Recovered',
          createdAt: GENERATED_AT,
          position: 0,
          photoIds: photos.map((photo) => photo.id),
        },
      ],
    },
  });
}

export async function restoreWorld(count = 1, bootstrapVersion: 1 | 2 = 1): Promise<RestoreWorld> {
  const sourceDir = mkdtempSync(join(tmpdir(), 'overlook-restore-source-'));
  const targetDir = join(mkdtempSync(join(tmpdir(), 'overlook-restore-target-')), 'library');
  const keyStore = KeyStore.open({ safeStorage: fakeSafeStorage, dataDir: sourceDir });
  const masterKey = keyStore.masterKeyBytes();
  const sourceStore = new BlobStore({ dataDir: sourceDir });
  await sourceStore.init();
  const plaintextById = new Map<string, Buffer>();
  const photos: BackupManifestPhotoV2[] = [];
  for (let index = 0; index < count; index += 1) {
    const id = `P${String(index + 1)}`;
    const bytes = sampleJpeg(index + 1);
    plaintextById.set(id, bytes);
    const ref = await sourceStore.putOriginal(Readable.from([bytes]), keyStore.currentKey(), id);
    photos.push({
      id,
      fileName: `IMG_${String(index + 1)}.JPG`,
      fileKind: 'jpeg',
      mediaInfo: null,
      width: 1,
      height: 1,
      bytes: ref.bytes,
      contentHash: ref.contentHash,
      blobPath: `blobs/${ref.contentHash.slice(0, 2)}/${ref.contentHash}`,
      camera: 'Recovered Camera',
      lens: null,
      iso: 100,
      aperture: null,
      shutter: null,
      focalLength: null,
      takenAt: null,
      gpsLat: null,
      gpsLon: null,
      place: null,
      importedAt: `2026-07-14T23:00:0${String(index)}.000Z`,
      importSource: 'cloud-restore',
      favorite: index === 0,
      keyId: ref.keyId,
      deletedAt: null,
    });
  }
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-restore-remote-')), libraryId: LIBRARY_ID });
  for (const photo of photos) await put(provider, photo.blobPath, await buffer(sourceStore.getEncryptedStream(photo.contentHash)));
  const sealedManifest = await sealManifest(makeManifest(photos), keyStore);
  await put(
    provider,
    'recovery/bootstrap.ovrb',
    sealRecoveryBootstrap(
      bootstrapVersion === 1
        ? { schema: 1, libraryId: LIBRARY_ID, generatedAt: GENERATED_AT, keys: keyStore.exportWrappedKeys() }
        : {
            schema: 2,
            libraryId: LIBRARY_ID,
            generatedAt: GENERATED_AT,
            manifestGeneration: 1,
            manifestSha256: createHash('sha256').update(sealedManifest).digest('hex'),
            previousManifest: null,
            keys: keyStore.exportWrappedKeys(),
          },
      masterKey,
    ),
  );
  await put(provider, 'manifest/gen-1.ovlk', sealedManifest);
  const counting = new CountingProvider(provider);
  const progress: RestoreProgress[] = [];
  const deps: RestoreEngineDeps = {
    provider: counting,
    targetDir,
    safeStorage: fakeSafeStorage,
    availableBytes: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
    thumbnails: (store) => ({
      generateFor: async (request) => {
        await store.putThumb(
          Readable.from([Buffer.from(`thumb:${request.photoId}`)]),
          request.key,
          request.photoId,
          request.contentHash,
          'thumb',
        );
        await store.putThumb(
          Readable.from([Buffer.from(`mid:${request.photoId}`)]),
          request.key,
          request.photoId,
          request.contentHash,
          'mid',
        );
        return { generated: true, width: 1, height: 1 };
      },
    }),
    events: { progress: (value) => progress.push(value) },
  };
  return { provider, counting, keyStore, masterKey, targetDir, photos, plaintextById, progress, deps };
}
