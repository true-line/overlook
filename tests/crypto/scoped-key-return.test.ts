import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { OffloadService } from '../../src/main/backup/offload.js';
import { CustodyAuthorityRepository } from '../../src/main/backup/custody-authority-repository.js';
import { CustodyHandleResolver, custodyRemoteRoot } from '../../src/main/backup/custody-handle.js';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';
import { REMOVE_KEY_AUTHORIZATION } from '../../src/shared/destructive-actions.js';
import { scopedWorld } from './scoped-key-return-fixture.js';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
test('explicit key return authenticates staged originals and reports only fully unlocked scoped objects', async (t) => {
  const w = await scopedWorld();
  t.after(w.close);
  const ref = required(w.metadata.get('item', 'item')?.blobRef);
  assert.ok(ref !== null);
  const ciphertext = await buffer(w.blobs.getEncryptedStream(w.item.contentHash, w.item.id));
  const staged = new ScopedOriginalStore(w.root);
  await staged.restore(ref, Readable.from([ciphertext]), {
    sha256: createHash('sha256').update(ciphertext).digest('hex'),
    bytes: ciphertext.length,
  });
  await w.blobs.deleteOriginal(w.item.contentHash, w.item.id);
  assert.equal(w.keyring.remove(w.item.keyId, REMOVE_KEY_AUTHORIZATION).locked, 1);
  assert.equal(w.keyring.remove(w.metadataKey, REMOVE_KEY_AUTHORIZATION).locked, 0);
  assert.equal(w.keyring.remove(w.space.keyId, REMOVE_KEY_AUTHORIZATION).locked, 1);
  assert.equal((await w.importKey(w.item.keyId)).unlocked, 0);
  assert.equal(w.registry.wasRemoved(w.item.keyId), false);
  assert.equal(staged.has(ref), true);
  assert.equal(w.blobs.hasOriginal(w.item.contentHash, w.item.id), false);
  assert.equal((await w.importKey(w.metadataKey)).unlocked, 0);
  assert.equal(w.photos.get('item')?.locked, true);
  assert.equal((await w.importKey(w.space.keyId)).unlocked, 2);
  assert.equal(w.photos.get('item')?.title, 'edited');
  assert.equal(w.photos.get('item')?.locked, false);
  assert.equal(staged.has(ref), false);
  assert.equal(
    (await buffer(w.blobs.getStream(w.item.contentHash, w.keys.resolver(), w.item.id))).toString(),
    'independently scoped original',
  );
});

test('library close cancels and drains an active original-key import before taking custody', async (t) => {
  const w = await scopedWorld();
  t.after(w.close);
  w.keyring.remove(w.item.keyId, REMOVE_KEY_AUTHORIZATION);
  const stream = new PassThrough();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  t.mock.method(w.blobs, 'getStream', () => {
    entered();
    return stream;
  });
  const importing = w.importKey(w.item.keyId);
  void importing.catch(() => undefined);
  await started;
  await w.keyring.close();
  await assert.rejects(importing, /abort/iu);
  assert.equal(stream.destroyed, true);
  assert.equal(w.keys.hasKey(w.item.keyId), false);
  assert.equal(w.registry.wasRemoved(w.item.keyId), true);
});

test('metadata write custody cannot substitute for the original ciphertext key binding', async (t) => {
  const w = await scopedWorld();
  t.after(w.close);
  const ref = required(w.metadata.get('item', 'item')?.blobRef);
  assert.ok(ref !== null);
  const wrongDomain = required(w.keys.migrationKey(w.metadataKey));
  const ciphertext = await buffer(
    Readable.from(['independently scoped original']).pipe(createEncryptStream(wrongDomain, { photoId: w.item.id })),
  );
  const staged = new ScopedOriginalStore(w.root);
  await staged.restore(ref, Readable.from([ciphertext]), {
    sha256: createHash('sha256').update(ciphertext).digest('hex'),
    bytes: ciphertext.length,
  });
  await w.blobs.deleteOriginal(w.item.contentHash, w.item.id);
  await w.keyring.refreshScopedKeys([w.metadataKey]);
  assert.equal(staged.has(ref), true);
  assert.equal(w.blobs.hasOriginal(w.item.contentHash, w.item.id), false);
});

test('offload refuses unprovable key removal, then bound restore permits authenticated key return', async (t) => {
  const w = await scopedWorld();
  t.after(w.close);
  const ref = required(w.metadata.get('item', 'item')?.blobRef);
  assert.ok(ref !== null);
  const provider = new MockProvider({ rootDir: join(w.root, 'remote'), libraryId: 'library' });
  const path = `blobs/${ref.slice(0, 2)}/${ref}`;
  await provider.put(path, w.blobs.getEncryptedStream(w.item.contentHash, w.item.id));
  const remoteBefore = await provider.verify(path);
  const ledger = new SyncLedger(w.db);
  ledger.setStatus(w.item.id, 'syncing');
  ledger.markBackedUp(w.item.id, '2026-12-20T00:00:00Z');
  const authorities = new CustodyAuthorityRepository(w.db);
  const remoteRoot = custodyRemoteRoot('library');
  const authority = authorities.create({
    providerId: provider.id,
    ...(await provider.accountIdentity()),
    remoteRoot,
    createdAt: '2026-12-20T00:00:00Z',
  });
  const service = new OffloadService({
    provider,
    providerConnected: () => true,
    offloadAuthority: () => Promise.resolve(authority.id),
    remoteRef: (id) => w.photos.scopedOriginalRef(id),
    custodyChanged: () => undefined,
    custody: new CustodyHandleResolver({
      authorityForPhoto: (id) => authorities.forPhoto(id),
      provider: () => provider,
      remoteRoot: () => remoteRoot,
    }),
    ledger,
    repo: {
      get: (id) => w.photos.get(id),
      countByContentHash: (hash) => w.photos.countByContentHash(hash),
      offloadedIds: () => w.photos.offloadedPhotoIds(),
    },
    ledgerDirty: (id) => ledger.isDirty(id),
    blobs: {
      deleteOriginal: async (hash, id) => {
        // Real offload records remote custody before unlink. An extra file cannot authorize removal.
        assert.equal(w.keyring.remove(w.item.keyId, REMOVE_KEY_AUTHORIZATION).removed, false);
        await w.blobs.deleteOriginal(hash, id);
      },
      hasOriginal: (hash, id) => w.blobs.hasOriginal(hash, id),
      encryptedStream: (hash, id) => w.blobs.getEncryptedStream(hash, id),
      restoreOriginal: (hash, bytes, id) => w.blobs.restoreOriginal(hash, bytes, w.keys.resolver(), id),
    },
    syncStateChanged: () => undefined,
    storageChanged: () => undefined,
    audit: () => undefined,
  });
  assert.equal((await service.offload([w.item.id])).offloaded, 1);
  assert.equal(w.blobs.hasOriginal(w.item.contentHash, w.item.id), false);
  assert.equal(w.keyring.removePreflight(w.item.keyId).reason, 'local-copy-required');
  assert.equal(w.keyring.remove(w.item.keyId, REMOVE_KEY_AUTHORIZATION).removed, false);
  assert.equal(w.keys.hasKey(w.item.keyId), true);
  assert.equal(w.registry.wasRemoved(w.item.keyId), false);
  assert.equal((await service.restoreOriginals([w.item.id])).restored, 1);
  assert.equal(w.keyring.remove(w.item.keyId, REMOVE_KEY_AUTHORIZATION).removed, true);
  assert.equal((await w.importKey(w.item.keyId)).outcome, 'imported');
  assert.equal(w.photos.get('item')?.locked, false);
  assert.deepEqual(await provider.verify(path), remoteBefore);
});
