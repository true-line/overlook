import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { snapshotCloudCatalog } from '../../src/main/backup/cloud-catalog-snapshot.js';
import { receiveCloudKeys } from '../../src/main/backup/cloud-key-receive.js';
import { keyringSnapshot } from '../../src/main/db/photo-backup-repository.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { keyFingerprintOf } from '../../src/main/crypto/key-file.js';
import { createEncryptStream, createDecryptStream } from '../../src/main/crypto/envelope.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { installRecoveredMaster } from '../../src/main/crypto/recovery.js';
import { ID, now } from './cloud-catalog-fixture.js';
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};

test('two devices receive colliding numeric ids without sharing write authority or replacing held keys', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-keys-'));
  const closers: Array<() => void> = [];
  t.after(async () => {
    const results = await Promise.allSettled(closers.reverse().map((close) => Promise.resolve().then(close)));
    rmSync(root, { recursive: true, force: true });
    if (results.some((result) => result.status === 'rejected')) throw new Error('Test key custody cleanup failed.', { cause: results });
  });
  const a = KeyStore.open({ safeStorage, dataDir: join(root, 'a') });
  closers.push(() => a.close());
  const master = a.masterKeyBytes();
  closers.push(() => {
    master.fill(0);
  });
  const bRoot = join(root, 'b');
  mkdirSync(bRoot);
  writeFileSync(join(bRoot, 'keys.json'), JSON.stringify({ version: 1, keys: a.exportWrappedKeys() }));
  assert.equal(installRecoveredMaster(bRoot, safeStorage, master), 'installed');
  const b = KeyStore.open({ safeStorage, dataDir: bRoot, recordMasterBackup: false });
  closers.push(() => b.close());
  a.rotate();
  b.rotate();
  const before = b.currentKey();
  assert.equal(a.currentKey().id, before.id);
  assert.notEqual(a.currentKey().reference?.keyRef, before.reference?.keyRef);
  const db = openLibraryDatabase({ path: join(root, 'registry.db'), dbKey: randomBytes(32) });
  closers.push(() => db.close());
  const repo = new KeyringRepository(db);
  for (const key of b.listKeys()) {
    const bytes = b.keyBytes(key.id);
    assert.ok(bytes);
    assert.ok(key.keyRef);
    try {
      repo.register([
        {
          id: key.id,
          keyRef: key.keyRef,
          version: key.version ?? 1,
          kind: key.kind ?? 'library',
          origin: key.origin ?? 'local',
          fingerprint: keyFingerprintOf(bytes),
          createdAt: key.createdAt,
          retiredAt: key.status === 'active' ? null : now,
          present: true,
        },
      ]);
    } finally {
      bytes.fill(0);
    }
  }
  const registry = a.listKeys().map((key) => {
    assert.ok(key.keyRef);
    const bytes = a.keyBytes(key.id);
    assert.ok(bytes);
    try {
      return {
        keyId: key.id,
        keyRef: key.keyRef,
        version: key.version ?? 1,
        kind: key.kind ?? 'library',
        origin: key.origin ?? 'local',
        label: null,
        fingerprint: keyFingerprintOf(bytes),
      };
    } finally {
      bytes.fill(0);
    }
  });
  const bootstrap = { schema: 1 as const, libraryId: ID, generatedAt: now, keys: a.exportWrappedKeys() };
  const input = { bootstrap, registry, keys: b, repo, now };
  const mapped = receiveCloudKeys(input);
  const imported = mapped.get(a.currentKey().id);
  assert.ok(imported);
  assert.notEqual(imported, before.id);
  assert.equal(b.listKeys().find((key) => key.id === imported)?.status, 'held');
  assert.equal(b.currentKey().id, before.id);
  assert.equal(b.currentKey().reference?.keyRef, before.reference?.keyRef);
  const sealed = await buffer(Readable.from(['synthetic original']).pipe(createEncryptStream(a.currentKey(), { photoId: 'photo' })));
  assert.equal(
    (await buffer(Readable.from([sealed]).pipe(createDecryptStream(b.resolver(), { photoId: 'photo' })))).toString(),
    'synthetic original',
  );
  assert.deepEqual([...receiveCloudKeys(input)], [...mapped]);
  // Deliberate local removal is not a request to reacquire a remote wrapped key.
  repo.markRemoved(imported);
  b.removeKey(imported);
  repo.setPresent(imported, false);
  assert.deepEqual([...receiveCloudKeys(input)], [...mapped]);
  assert.equal(b.hasKey(imported), false);
  assert.equal(repo.get(imported)?.present, false);
  assert.equal(repo.wasRemoved(imported), true);
  assert.equal(keyringSnapshot(db).length, 3);
  assert.doesNotMatch(JSON.stringify(snapshotCloudCatalog(db, ID)), /wrappedKey|nonceHighWater/u);
  const own = b.keyBytes(before.id);
  assert.ok(own);
  const ownFacts = b.listKeys().find((key) => key.id === before.id);
  assert.ok(ownFacts?.keyRef);
  const ownRef = ownFacts.keyRef;
  const conflicting = { ...bootstrap, keys: bootstrap.keys.map((key) => (key.id === before.id ? { ...key, keyRef: ownRef } : key)) };
  const conflictingRegistry = registry.map((key) => (key.keyId === before.id ? { ...key, keyRef: ownRef, fingerprint: null } : key));
  assert.throws(() => receiveCloudKeys({ ...input, bootstrap: conflicting, registry: conflictingRegistry }), /different held material/u);
  const after = b.keyBytes(before.id);
  assert.ok(after);
  assert.deepEqual(after, own);
  own.fill(0);
  after.fill(0);
});
