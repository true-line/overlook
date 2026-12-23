import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { manifestBlobPath } from '../../src/main/backup/backup-manifest-coverage.js';
import { CustodyResolutionError } from '../../src/main/backup/custody-handle.js';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { AppLockCredentialStore, type CredentialAnchor } from '../../src/main/crypto/app-lock-credentials.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { SidecarRepository } from '../../src/main/db/sidecar-repository.js';
import { queryAll, queryGet, run } from '../../src/main/db/sql.js';
import { stageOrdinaryLibraryClone } from '../../src/main/library/clone-staging.js';
import { readStoredLibraryId } from '../../src/main/library/library-id.js';
import { LibraryRegistryRuntime } from '../../src/main/library/library-registry-runtime.js';

import { AT, fixture, safeStorage } from './clone-fixture.js';

test('stages local and cloud-only originals under fresh custody without changing source records or files', async (t) => {
  const w = await fixture(t);
  const local = await w.photo('local', 'local original');
  const remote = await w.photo('remote', 'remote original', true);
  const sidecar = await w.blobs.putSidecar(Readable.from([Buffer.from('companion')]), w.keys.currentKey(), 'local');
  new SidecarRepository(w.db).insert({
    photoId: 'local',
    role: 'xmp',
    fileName: 'local.xmp',
    contentHash: sidecar.contentHash,
    bytes: sidecar.bytes,
    keyId: sidecar.keyId,
    importedAt: AT,
  });
  run(w.db, 'INSERT INTO collections (id, name, created_at, position) VALUES (?, ?, ?, 0)', 'album', 'Trips', AT);
  run(w.db, "INSERT INTO collection_photos (album_id, photo_id, position) VALUES ('album', 'local', 0)");
  run(w.db, "UPDATE photos SET favorite = 1, is_original = 1 WHERE id = 'local'");
  run(w.db, "UPDATE sync_ledger SET coverage = 'excluded', coverage_origin = 'user', coverage_since = ? WHERE photo_id = 'local'", AT);
  w.db.pragma('wal_checkpoint(TRUNCATE)');
  const before = await Promise.all(['library.db', 'library-id', 'master.key', 'keys.json'].map((file) => readFile(join(w.dataDir, file))));
  const sourceFiles = await readdir(w.dataDir);
  const remoteFiles = await w.provider.list('.');

  const stage = await stageOrdinaryLibraryClone({ source: w.source, destinationParent: w.destinationParent, safeStorage });

  assert.notEqual(stage.libraryId, w.libraryId);
  assert.equal(readStoredLibraryId(stage.stagingDir), null, 'staging itself is not an activatable library package');
  const registry = new LibraryRegistryRuntime({ userDataDir: () => w.root });
  assert.deepEqual(registry.addExisting(stage.stagingDir, null), { ok: false, reason: 'not-a-library' });
  assert.deepEqual(w.requested, [manifestBlobPath(remote.contentHash)]);
  assert.deepEqual(
    await Promise.all(['library.db', 'library-id', 'master.key', 'keys.json'].map((file) => readFile(join(w.dataDir, file)))),
    before,
  );
  assert.deepEqual(await readdir(w.dataDir), sourceFiles);
  assert.equal(w.blobs.hasOriginal(remote.contentHash), false);
  assert.equal(w.ledger.status('remote'), 'offloaded');
  assert.deepEqual(await w.provider.list('.'), remoteFiles);

  const keys = KeyStore.open({ dataDir: stage.stagingDir, safeStorage, recordMasterBackup: false, readonly: true });
  try {
    const key = keys.exportWrappedKeys()[0];
    assert.ok(key);
    const dbKey = keys.resolver()(key.id);
    assert.ok(dbKey);
    assert.notDeepEqual(dbKey, w.keys.currentKey().key);
    const db = openLibraryDatabase({ path: stage.catalogPath, dbKey });
    try {
      const blobs = new BlobStore({ dataDir: stage.stagingDir });
      assert.equal((await buffer(blobs.getStream(local.contentHash, keys.resolver(), 'local'))).toString(), 'local original');
      assert.equal((await buffer(blobs.getStream(remote.contentHash, keys.resolver(), 'remote'))).toString(), 'remote original');
      assert.equal((await buffer(blobs.getSidecarStream('local', sidecar.contentHash, keys.resolver()))).toString(), 'companion');
      assert.deepEqual(queryAll(db, 'SELECT photo_id, status, coverage, custody_authority_id FROM sync_ledger ORDER BY photo_id'), [
        { photo_id: 'local', status: 'local', coverage: 'excluded', custody_authority_id: null },
        { photo_id: 'remote', status: 'local', coverage: 'included', custody_authority_id: null },
      ]);
      assert.deepEqual(queryAll(db, 'SELECT * FROM custody_authorities'), []);
      assert.deepEqual(queryGet(db, "SELECT favorite, is_original FROM photos WHERE id = 'local'"), { favorite: 1, is_original: 1 });
      assert.deepEqual(queryGet(db, 'SELECT album_id, photo_id FROM collection_photos'), { album_id: 'album', photo_id: 'local' });
    } finally {
      db.close();
    }
  } finally {
    keys.close();
  }
});

test('a missing cloud original or wrong provider account leaves no staged library', async (t) => {
  const w = await fixture(t);
  await w.photo('local', 'local original');
  const remote = await w.photo('remote', 'remote original', true);
  const stage = () => stageOrdinaryLibraryClone({ source: w.source, destinationParent: w.destinationParent, safeStorage });
  w.provider.setAccountIdentity({ accountId: 'other-account', accountLabel: 'Other account' });
  await assert.rejects(stage(), (error: unknown) => error instanceof CustodyResolutionError && error.reason === 'custody-wrong-account');
  assert.deepEqual(w.requested, []);
  assert.deepEqual(await readdir(w.destinationParent), []);

  w.provider.setAccountIdentity({ accountId: w.custody.accountId, accountLabel: w.custody.accountLabel });
  await w.provider.delete(manifestBlobPath(remote.contentHash));
  await assert.rejects(stage());
  assert.deepEqual(await readdir(w.destinationParent), []);
  assert.equal(w.ledger.status('remote'), 'offloaded');
});

test('cancellation while reading a cloud original discards the staged local copy too', async (t) => {
  const w = await fixture(t);
  const local = await w.photo('local', 'local original');
  const remote = await w.photo('remote', 'remote original', true);
  const getStream = w.provider.getStream.bind(w.provider);
  const controller = new AbortController();
  w.provider.getStream = async (remotePath, signal) => {
    const stream = await getStream(remotePath, signal);
    controller.abort();
    return stream;
  };

  await assert.rejects(
    stageOrdinaryLibraryClone({ source: w.source, destinationParent: w.destinationParent, safeStorage, signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.deepEqual(w.requested, [manifestBlobPath(remote.contentHash)]);
  assert.deepEqual(await readdir(w.destinationParent), []);
  assert.equal(w.blobs.hasOriginal(local.contentHash), true);
  assert.equal(w.ledger.status('remote'), 'offloaded');
});

test('an app-locked source is refused even when the caller has its open catalog', async (t) => {
  const w = await fixture(t);
  await w.photo('remote', 'remote original', true);
  let anchor: CredentialAnchor | null = null;
  const credentials = new AppLockCredentialStore({
    dataDir: w.dataDir,
    safeStorage,
    anchorStore: {
      isAvailable: () => true,
      read: () => anchor,
      write: (value) => {
        anchor = value;
      },
      clear: () => {
        anchor = null;
      },
    },
  });
  const masterKey = w.keys.masterKeyBytes();
  try {
    await credentials.configure({ libraryId: w.libraryId, password: 'Fixture Storage Password 42!', masterKey });
  } finally {
    masterKey.fill(0);
  }
  assert.equal(credentials.status().state, 'locked');
  const before = await readFile(join(w.dataDir, 'master.key'));

  await assert.rejects(
    stageOrdinaryLibraryClone({ source: w.source, destinationParent: w.destinationParent, safeStorage }),
    /authorized source with verified lock custody/u,
  );
  assert.deepEqual(w.requested, []);
  assert.deepEqual(await readdir(w.destinationParent), []);
  assert.deepEqual(await readFile(join(w.dataDir, 'master.key')), before);
});

test('protected source custody is refused before any destination or provider work', async (t) => {
  const w = await fixture(t);
  await w.photo('remote', 'remote original', true);
  run(
    w.db,
    `INSERT INTO protected_album_records
       (album_id, record_version, migration_state, credential_generation, metadata_generation,
        credential_record, sealed_metadata, created_at, updated_at)
       VALUES ('protected', 1, 'active', 1, 1, X'00', X'00', ?, ?)`,
    AT,
    AT,
  );
  await assert.rejects(
    stageOrdinaryLibraryClone({ source: w.source, destinationParent: w.destinationParent, safeStorage }),
    /custody that this clone staging path cannot transfer/u,
  );
  assert.deepEqual(w.requested, []);
  assert.deepEqual(await readdir(w.destinationParent), []);
});
