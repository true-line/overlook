import { parseBackupManifest } from '../../src/main/backup/backup-manifest.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { scopedWorld } from '../crypto/scoped-key-return-fixture.js';
import { ID } from './cloud-catalog-fixture.js';
import { createRecoveryHealthCheck } from '../../src/main/backup/recovery-health.js';
import { BackupEngine } from '../../src/main/backup/backup-engine.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { createBackupClaimDeps } from '../../src/main/db/backup-claims.js';
import { libraryDataBackupDeps } from '../../src/main/backup/library-data-backup-deps.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { createRecoveryBootstrapSealer } from '../../src/main/backup/recovery-bootstrap.js';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { CloudObjectStore } from '../../src/main/backup/cloud-object-store.js';
import { createCloudSyncStateStore } from '../../src/main/backup/cloud-sync-state.js';
import { prepareLegacyCloudCatalog } from '../../src/main/backup/cloud-legacy-catalog.js';
import { REMOVE_KEY_AUTHORIZATION } from '../../src/shared/destructive-actions.js';

for (const custody of ['available', 'removed', 'corrupt'] as const) {
  test(`legacy schema-17 adoption verifies opaque ciphertext with ${custody} scoped custody`, async (t) => {
    const w = await scopedWorld(ID);
    t.after(w.close);
    const provider = new MockProvider({
      rootDir: join(w.root, 'remote'),
      libraryId: ID,
      accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
    });
    const engine = new BackupEngine({
      provider,
      ledger: new SyncLedger(w.db),
      dirtyPhotos: () => w.photos.dirtyPhotos(),
      encryptedStream: (hash, id) => w.blobs.getEncryptedStream(hash, id),
      ...createBackupClaimDeps(w.db, w.blobs),
      ...libraryDataBackupDeps(w.db, w.photos),
      manifestSnapshot: () => w.photos.manifestSnapshot(),
      libraryId: () => ID,
      // Simulate the actual historical writer, even though BackupEngine now emits 18.
      sealManifest: (json) => {
        const parsed = parseBackupManifest(JSON.parse(json) as unknown);
        assert.ok(parsed.restorable && parsed.manifest.schema === 18);
        const { disclosurePolicy: _policy, disclosureOverrides: _overrides, ...legacy } = parsed.manifest;
        return buffer(
          Readable.from([JSON.stringify({ ...legacy, schema: 17 })]).pipe(
            createEncryptStream(w.keys.currentKey(), { photoId: 'manifest' }),
          ),
        );
      },
      sealRecoveryBootstrap: createRecoveryBootstrapSealer(w.keys, () => ID),
      settings: () => ({ throttlePercent: null, wifiOnly: false, autoBackupOnImport: false }),
      network: () => 'wifi',
      events: { progress: () => undefined },
      now: () => Date.now(),
      sleep: () => Promise.resolve(),
      integrityScrub: () => Promise.resolve({ checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: true }),
      recoveryGenerationHealthy: createRecoveryHealthCheck(provider, () => ID, w.keys),
      pendingCountChanged: () => undefined,
      syncStateChanged: () => undefined,
      audit: () => undefined,
    });
    assert.equal((await engine.run()).manifestUploaded, true);
    const row = w.metadata.get('item', 'item');
    assert.ok(row?.blobRef);
    const logical = `blobs/${row.blobRef.slice(0, 2)}/${row.blobRef}`;
    const before = await provider.verify(logical);
    if (custody === 'removed') w.keyring.remove(w.item.keyId, REMOVE_KEY_AUTHORIZATION);
    if (custody === 'corrupt') await provider.put(logical, Readable.from(['corrupt scoped ciphertext']));
    const signal = new AbortController().signal,
      store = createCloudSyncStateStore(w.db, ID, 'account');
    const objects = new CloudObjectStore({
      provider,
      objects: {},
      save: () => undefined,
      signal: () => signal,
      beginStage: (logical, physical) => store.beginStage(logical, physical),
      saveBinding: (logical, binding) => store.verifyStage(logical, binding),
    });
    const options = { provider, db: w.db, keys: w.keys, blobs: w.blobs, store, objects, admit: () => undefined, progress: () => undefined };
    // Force provider input so a valid local original cannot mask corrupt remote bytes.
    t.mock.method(w.blobs, 'hasOriginal', () => false);
    if (custody === 'corrupt') {
      await assert.rejects(prepareLegacyCloudCatalog(options, signal), /verification/iu);
      assert.equal(store.load().intent, null);
      return;
    }
    const remote = await prepareLegacyCloudCatalog(options, signal);
    assert.ok(remote);
    assert.equal(remote.manifest.schema, 17);
    assert.deepEqual(await provider.verify(logical), before);
    assert.equal(w.keys.hasKey(w.item.keyId), custody !== 'removed');
    assert.equal(remote.manifest.photos[0]?.contentHash, row.blobRef);
    assert.ok(!JSON.stringify(remote.contents).includes(w.item.contentHash));
  });
}
