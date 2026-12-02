import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { buildBackupManifestV7 } from '../../src/main/backup/backup-manifest.js';
import { sealRecoveryBootstrap } from '../../src/main/backup/recovery-bootstrap.js';
import { RestoreEngine } from '../../src/main/backup/restore-engine.js';
import { restorePaths, saveCheckpoint } from '../../src/main/backup/restore-staging.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { keyResolverForId } from '../../src/main/crypto/envelope-key-resolver.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { SidecarRepository } from '../../src/main/db/sidecar-repository.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { LIBRARY_ID, GENERATED_AT, fakeSafeStorage, put, sealManifest, makeManifest, restoreWorld } from './restore-test-world.js';

async function companionWorld(mismatch: boolean) {
  const w = await restoreWorld();
  const photo = w.photos[0];
  assert.ok(photo);
  const source = new BlobStore({ dataDir: mkdtempSync(join(tmpdir(), 'overlook-companion-custody-')) });
  await source.init();
  const plaintext = Buffer.from('<x:xmpmeta>custody-bound companion</x:xmpmeta>');
  if (mismatch) w.keyStore.rotate();
  const ref = await source.putSidecar(Readable.from([plaintext]), w.keyStore.currentKey(), photo.id);
  const ciphertext = await buffer(source.getEncryptedSidecarStream(photo.id, ref.contentHash));
  const path = `sidecars/${photo.id}/${ref.contentHash}`;
  await put(w.provider, path, ciphertext);
  if (!mismatch) w.keyStore.rotate();
  const { schema: _schema, libraryId: _id, generatedAt: _at, ...base } = makeManifest(w.photos);
  const sidecar = {
    photoId: photo.id,
    role: 'xmp' as const,
    fileName: 'retained.xmp',
    hash: ref.contentHash,
    bytes: ref.bytes,
    keyId: 1,
    blobPath: path,
    ciphertext: { sha256: createHash('sha256').update(ciphertext).digest('hex'), bytes: ciphertext.length },
  };
  const manifest = buildBackupManifestV7({
    libraryId: LIBRARY_ID,
    generatedAt: GENERATED_AT,
    snapshot: {
      ...base,
      keyIds: [1, 2],
      protectedAlbums: [],
      protectedPhotos: [],
      activity: [],
      boards: [],
      sidecars: [sidecar],
      galleryPolicy: { showUnavailable: true, minimumMegapixels: null },
    },
  });
  const sealed = await sealManifest(manifest, w.keyStore);
  await put(w.provider, 'manifest/gen-2.ovlk', sealed);
  await w.provider.delete('manifest/gen-1.ovlk');
  await put(
    w.provider,
    'recovery/bootstrap.ovrb',
    sealRecoveryBootstrap(
      { schema: 1, libraryId: LIBRARY_ID, generatedAt: GENERATED_AT, keys: w.keyStore.exportWrappedKeys() },
      w.masterKey,
    ),
  );
  return { ...w, photo, sidecar, plaintext, sealed };
}

test('restore rejects a v2 companion whose authenticated registry key differs from its manifest custody (#1131)', async (t) => {
  const w = await companionWorld(true);
  t.after(() => w.keyStore.close());
  const engine = new RestoreEngine(w.deps);
  const scan = await engine.verify({ masterKey: w.masterKey, allowReplace: false });
  assert.ok(scan.missing.some((gap) => gap.path === w.sidecar.blobPath && gap.reason === 'failed-verification'));
  const restored = await engine.run({ masterKey: w.masterKey, allowReplace: false });
  assert.ok(
    restored.missing.some((gap) => gap.path === w.sidecar.blobPath),
    'mismatch is reported as unavailable, never silently accepted',
  );
  const keys = KeyStore.open({ safeStorage: fakeSafeStorage, dataDir: w.targetDir });
  t.after(() => keys.close());
  const key = keys.resolver()(1);
  assert.ok(key);
  const db = openLibraryDatabase({ path: join(w.targetDir, 'library.db'), dbKey: key });
  t.after(() => db.close());
  assert.deepEqual(new SidecarRepository(db).listForPhoto(w.photo.id), []);
});

test('a checkpointed companion under the wrong key is redownloaded and accounted under its authenticating key (#1131)', async (t) => {
  const w = await companionWorld(false);
  t.after(() => w.keyStore.close());
  const paths = restorePaths(w.targetDir);
  const staged = new BlobStore({ dataDir: paths.stagingDir });
  await staged.init();
  const wrong = await buffer(
    Readable.from([w.plaintext]).pipe(createEncryptStream(w.keyStore.currentKey(), { photoId: `sidecar:${w.photo.id}` })),
  );
  await staged.restoreSidecar(w.photo.id, w.sidecar.hash, Readable.from([wrong]), w.keyStore.resolver());
  assert.equal(await staged.verifySidecar(w.photo.id, w.sidecar.hash, keyResolverForId(w.keyStore.resolver(), 2)), true);
  await saveCheckpoint(paths, {
    version: 1,
    libraryId: LIBRARY_ID,
    manifestPath: 'manifest/gen-2.ovlk',
    sealedManifestSha256: createHash('sha256').update(w.sealed).digest('hex'),
    completedBlobIds: [],
    completedThumbnailIds: [],
    completedProtectedObjectIds: [],
    completedSidecarIds: [`${w.photo.id}:${w.sidecar.hash}`],
  });
  const result = await new RestoreEngine(w.deps).run({ masterKey: w.masterKey, allowReplace: false });
  assert.deepEqual(result.missing, []);
  assert.ok(w.counting.gets.includes(w.sidecar.blobPath), 'staged mismatch is fetched again');
  const keys = KeyStore.open({ safeStorage: fakeSafeStorage, dataDir: w.targetDir });
  t.after(() => keys.close());
  const key = keys.resolver()(1);
  assert.ok(key);
  const db = openLibraryDatabase({ path: join(w.targetDir, 'library.db'), dbKey: key });
  t.after(() => db.close());
  assert.equal(new SidecarRepository(db).listForPhoto(w.photo.id)[0]?.keyId, 1);
  assert.equal(new KeyringRepository(db).usage(1).sidecars, 1);
  assert.equal(new KeyringRepository(db).usage(2).sidecars, 0);
  const store = new BlobStore({ dataDir: w.targetDir });
  assert.equal(await store.verifySidecar(w.photo.id, w.sidecar.hash, keyResolverForId(keys.resolver(), 1)), true);
  assert.equal(await store.verifySidecar(w.photo.id, w.sidecar.hash, keyResolverForId(keys.resolver(), 2)), false);
});
