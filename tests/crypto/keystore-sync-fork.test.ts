import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { KeyStore } from '../../src/main/crypto/keystore.js';
import { installRecoveredMaster } from '../../src/main/crypto/recovery.js';
import { createDecryptStream, createEncryptStream } from '../../src/main/crypto/envelope.js';
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};

test('a synced copy retains source decryption without inheriting active or retired nonce authority', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-key-sync-fork-'));
  const a = KeyStore.open({ safeStorage, dataDir: join(root, 'a') });
  a.rotate();
  const bytes = Buffer.from('synthetic private original');
  const ciphertext = await buffer(Readable.from([bytes]).pipe(createEncryptStream(a.currentKey(), { photoId: 'photo' })));
  const master = a.masterKeyBytes();
  const bDir = join(root, 'b');
  mkdirSync(bDir);
  writeFileSync(join(bDir, 'keys.json'), JSON.stringify({ version: 1, keys: a.exportWrappedKeys() }));
  assert.equal(installRecoveredMaster(bDir, safeStorage, master), 'installed');
  let b = KeyStore.open({ safeStorage, dataDir: bDir, recordMasterBackup: false });
  t.after(() => {
    a.close();
    b.close();
    master.fill(0);
    rmSync(root, { recursive: true, force: true });
  });
  const fresh = b.forkForSync();
  assert.equal(fresh.id, 3);
  for (const id of [1, 2]) {
    assert.equal(b.migrationKey(id), undefined);
    assert.equal(b.listKeys().find((key) => key.id === id)?.status, 'held');
    assert.equal(b.exportWrappedKeys().find((key) => key.id === id)?.nonceHighWater, undefined);
    assert.ok(a.migrationKey(id), 'the source keeps its own allocator');
  }
  assert.deepEqual(await buffer(Readable.from([ciphertext]).pipe(createDecryptStream(b.resolver(), { photoId: 'photo' }))), bytes);
  b.close();
  b = KeyStore.open({ safeStorage, dataDir: bDir, recordMasterBackup: false });
  assert.equal(b.currentKey().reference?.keyRef, fresh.reference?.keyRef);
  assert.equal(b.migrationKey(2), undefined);
  b.holdReceivedKeys(new Set(b.listKeys().flatMap((key) => (key.keyRef === undefined ? [] : [key.keyRef]))));
  assert.equal(b.currentKey().id, 3, 'source reconciliation cannot demote a local active key');
});
