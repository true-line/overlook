import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { device, engineFor, safeStorage, testRoot } from './cloud-context-fixture.js';
import { ID } from './cloud-catalog-fixture.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { RestoreEngine } from '../../src/main/backup/restore-engine.js';
import { createCloudSyncStateStore } from '../../src/main/backup/cloud-sync-state.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { ScopedMetadataRepository } from '../../src/main/db/scoped-metadata-repository.js';
import { ScopedOriginalStore } from '../../src/main/blobs/scoped-original-store.js';

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
async function stagedWrite(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    try {
      for (const name of await readdir(directory)) if (name.startsWith('.restore-') && (await stat(join(directory, name))).size > 0) return;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
    await new Promise<void>((done) => setTimeout(done, 5));
  }
  assert.fail('expected an active partial destination write');
}

for (const phase of ['cancel', 'remove-key', 'corrupt'] as const) {
  test(`scoped cloud ${phase} during an active destination write preserves catalog and custody`, { timeout: 20_000 }, async (t) => {
    const root = testRoot(t, `overlook-scoped-cloud-${phase}-`);
    const provider = new MockProvider({
      rootDir: join(root, 'remote'),
      libraryId: ID,
      accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
    });
    const a = await device(t, join(root, 'a'), provider);
    assert.equal((await engineFor(a).run()).manifestUploaded, true);
    const master = a.keys.masterKeyBytes();
    try {
      await new RestoreEngine({
        provider,
        targetDir: join(root, 'b'),
        safeStorage,
        thumbnails: () => ({ generateFor: () => Promise.reject(new Error('Empty library')) }),
        events: { progress: () => undefined },
      }).run({ masterKey: master, allowReplace: false, syncLibraryId: ID });
    } finally {
      master.fill(0);
    }
    const b = await device(t, join(root, 'b'), provider, true);
    assert.equal((await engineFor(b).run()).manifestUploaded, true);
    const photo = await a.keyring.scoped.createItem(
      {
        id: 'item',
        fileName: 'private.jpg',
        fileKind: 'jpeg',
        width: 1,
        height: 1,
        camera: null,
        lens: null,
        iso: null,
        aperture: null,
        shutter: null,
        focalLength: null,
        takenAt: null,
        gpsLat: 55,
        gpsLon: 2,
        place: 'private place',
        importedAt: '2026-01-01T00:00:00.000Z',
        importSource: 'test',
      },
      Readable.from(['scoped original read in two pieces']),
    );
    assert.equal((await engineFor(a).run()).manifestUploaded, true);
    const ref = required(new ScopedMetadataRepository(a.db).get('item', photo.id)?.blobRef);
    assert.ok(ref !== null);
    const logical = `blobs/${ref.slice(0, 2)}/${ref}`;
    const binding = required(createCloudSyncStateStore(a.db, ID, 'account').load().objects[logical]);
    const ciphertext = await buffer(a.blobs.getEncryptedStream(photo.contentHash, photo.id));
    const originalRead = provider.getStream.bind(provider),
      stalled = new PassThrough();
    t.after(() => stalled.destroy());
    t.mock.method(provider, 'getStream', (path: string, signal?: AbortSignal) =>
      path === binding.path ? Promise.resolve(stalled) : originalRead(path, signal),
    );
    const caller = new AbortController();
    const pending = b.hooks.beforeRun(true, caller.signal);
    void pending.catch(() => undefined);
    stalled.write(ciphertext.subarray(0, 8));
    await stagedWrite(join(root, 'b', 'scoped-originals', ref.slice(0, 2)));
    assert.equal(b.repo.get(photo.id), undefined, 'IO precedes the catalog transaction');
    if (phase === 'cancel') {
      caller.abort();
      await assert.rejects(pending, /abort/iu);
      await b.runtime.close();
    } else {
      if (phase === 'remove-key') {
        const source = required(new KeyringRepository(a.db).get(photo.keyId));
        const received = required(new KeyringRepository(b.db).byRef(source.keyRef, source.version));
        assert.equal(b.keyring.remove(received.id).removed, true, 'unpublished objects do not need a destructive-photo ceremony');
      }
      const rest = Buffer.from(ciphertext.subarray(8));
      if (phase === 'corrupt') rest.writeUInt8(rest.readUInt8(rest.length - 1) ^ 1, rest.length - 1);
      stalled.end(rest);
      if (phase === 'corrupt') await assert.rejects(pending, /changed|corrupt/iu);
      else assert.equal(await pending, 'ready');
    }
    assert.equal(stalled.destroyed, true);
    const staged = new ScopedOriginalStore(join(root, 'b'));
    assert.equal(staged.has(ref), phase === 'remove-key');
    if (phase === 'remove-key') {
      assert.equal(b.repo.get(photo.id)?.locked, true);
      assert.equal(b.repo.get(photo.id)?.gpsLat, null);
      assert.equal(b.blobs.hasOriginal(ref, photo.id), false);
    } else {
      assert.equal(b.repo.get(photo.id), undefined);
      assert.equal(new ScopedMetadataRepository(b.db).get('item', photo.id), undefined);
    }
    assert.deepEqual(
      (await readdir(join(root, 'b', 'scoped-originals', ref.slice(0, 2)))).filter((name) => name.startsWith('.restore-')),
      [],
    );
  });
}
