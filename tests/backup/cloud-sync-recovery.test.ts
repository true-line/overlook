import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { buildBackupManifestV2 } from '../../src/main/backup/backup-manifest.js';
import { CloudPublication, type CloudHead, type CloudPublicationIntent } from '../../src/main/backup/cloud-publication.js';
import { nextCloudDevices } from '../../src/main/backup/cloud-frontiers.js';
import { cloudDigest, type CloudBundle } from '../../src/main/backup/cloud-sync-format.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { createActiveProvider } from '../../src/main/backup/active-provider.js';
import { ProviderError } from '../../src/main/backup/provider.js';
import { sealRecoveryBootstrap } from '../../src/main/backup/recovery-bootstrap.js';
import { discoverRestore, restoreCandidateDiscovery } from '../../src/main/backup/restore-discovery.js';
import { RestoreEngine } from '../../src/main/backup/restore-engine.js';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { installRecoveredMaster } from '../../src/main/crypto/recovery.js';
import { ID, now } from './cloud-catalog-fixture.js';

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};
async function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-fallback-'));
  const a = KeyStore.open({ safeStorage, dataDir: join(root, 'a') });
  const master = a.masterKeyBytes();
  const bDir = join(root, 'b');
  mkdirSync(bDir);
  writeFileSync(join(bDir, 'keys.json'), JSON.stringify({ version: 1, keys: a.exportWrappedKeys() }));
  assert.equal(installRecoveredMaster(bDir, safeStorage, master), 'installed');
  const b = KeyStore.open({ safeStorage, dataDir: bDir, recordMasterBackup: false });
  t.after(() => {
    a.close();
    b.close();
    master.fill(0);
    rmSync(root, { recursive: true, force: true });
  });
  a.rotate();
  b.rotate();
  assert.notEqual(a.currentKey().reference?.keyRef, b.currentKey().reference?.keyRef);
  const provider = new MockProvider({
    rootDir: join(root, 'remote'),
    libraryId: ID,
    accountIdentity: { accountId: 'account', accountLabel: 'Synthetic' },
  });
  let intent: CloudPublicationIntent | null = null;
  const publication = new CloudPublication({
    provider,
    libraryId: ID,
    accountId: 'account',
    masterKey: () => Buffer.from(master),
    loadIntent: () => intent,
    saveIntent: (value) => {
      intent = value;
    },
  });
  async function publish(keys: KeyStore, parent: { head: CloudHead; bundle: CloudBundle } | null) {
    const generation = (parent?.head.generation ?? 0) + 1;
    const manifest = buildBackupManifestV2({
      libraryId: ID,
      generatedAt: now,
      snapshot: { databaseSchema: 3, keyIds: [], photos: [], albums: [], totals: { photos: 0, bytes: 0, albums: 0 } },
    });
    const sealed = await buffer(
      Readable.from([JSON.stringify(manifest)]).pipe(createEncryptStream(keys.currentKey(), { photoId: 'manifest' })),
    );
    const bootstrap = sealRecoveryBootstrap(
      {
        schema: 2,
        libraryId: ID,
        generatedAt: now,
        manifestGeneration: generation,
        manifestSha256: cloudDigest(sealed),
        previousManifest:
          parent === null
            ? null
            : { generation: parent.head.generation, sha256: cloudDigest(Buffer.from(parent.bundle.manifest, 'base64')) },
        keys: keys.exportWrappedKeys(),
      },
      master,
    );
    const writerId = keys === a ? 'a'.repeat(32) : 'b'.repeat(32);
    const bundle: CloudBundle = {
      schema: 1,
      libraryId: ID,
      accountId: 'account',
      generation,
      parent: parent?.head.fingerprint ?? null,
      writerId,
      devices: nextCloudDevices(parent, writerId),
      bootstrap: bootstrap.toString('base64'),
      manifest: sealed.toString('base64'),
      objects: {},
    };
    const head = await publication.commit(await publication.prepare(bundle, parent?.head ?? null));
    intent = null; // Synthetic acknowledgement. Atomic encrypted-catalog acknowledgement has its own regression.
    return { head, bundle };
  }
  const first = await publish(a, null);
  const second = await publish(b, first);
  return { root, provider, master, a, b, first, second };
}

test('retained cloud recovery candidates keep their own colliding key ids and wrapped-key sets', async (t) => {
  const w = await world(t);
  const found = await discoverRestore(w.provider, w.master);
  assert.deepEqual(
    found.candidates.map((candidate) => candidate.generation),
    [2, 1],
  );
  const candidate = found.candidates[1];
  assert.ok(candidate);
  const older = restoreCandidateDiscovery(found, candidate);
  assert.equal(older.bootstrap.schema === 2 && older.bootstrap.manifestGeneration, 1);
  assert.deepEqual(older.resolveKey(2), w.a.keyBytes(2));
  assert.notDeepEqual(older.resolveKey(2), found.resolveKey(2));
});

for (const damage of ['missing', 'corrupt'] as const)
  test(`retained cloud recovery restores an intact older bundle after newest payload is ${damage}`, async (t) => {
    const w = await world(t);
    if (damage === 'missing') await w.provider.delete(w.second.head.bundlePath);
    else await w.provider.put(w.second.head.bundlePath, Readable.from(['damaged encrypted bundle']));
    const found = await discoverRestore(w.provider, w.master);
    assert.equal(found.newestGeneration, 2);
    assert.equal(found.candidates[0]?.generation, 1);
    const result = await new RestoreEngine({
      provider: w.provider,
      targetDir: join(w.root, 'restored'),
      safeStorage,
      thumbnails: () => ({
        generateFor: () => {
          throw new Error('empty recovery must not generate derivatives');
        },
      }),
      events: { progress: () => undefined },
    }).run({ masterKey: w.master, allowReplace: false, syncLibraryId: ID });
    assert.equal(result.generation, 1);
    assert.deepEqual(result.missing, []);
    const keys = KeyStore.open({ safeStorage, dataDir: join(w.root, 'restored'), recordMasterBackup: false });
    try {
      assert.notEqual(
        keys.currentKey().reference?.keyRef,
        w.a.currentKey().reference?.keyRef,
        'a restored writer gets fresh sealing authority',
      );
    } finally {
      keys.close();
    }
  });

test('cloud fallback never treats network or authentication failure as permission to use stale evidence', async (t) => {
  const w = await world(t);
  const forward = createActiveProvider({ registry: { get: () => w.provider }, activeId: () => 'mock', defaultId: () => 'mock' });
  for (const kind of ['transient', 'auth'] as const) {
    const provider = {
      ...forward,
      getStream: (path: string, signal?: AbortSignal) =>
        path === w.second.head.bundlePath
          ? Promise.reject(new ProviderError('synthetic unavailable', kind))
          : w.provider.getStream(path, signal),
    };
    await assert.rejects(
      discoverRestore(provider, w.master),
      (error: unknown) => error instanceof Error && 'reason' in error && error.reason === (kind === 'auth' ? 'auth' : 'offline'),
    );
  }
});
