import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import type { SafeStorageLike } from '../../src/main/crypto/keystore.js';
import { DriveExportSpool, DriveSpoolUnreadableError } from '../../src/main/export/google-drive/spool.js';

function rotate(input: Buffer): Buffer {
  return Buffer.from(input.map((byte) => byte ^ 0x52));
}

const testStorage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => rotate(Buffer.from(plain, 'utf8')),
  decryptString: (sealed) => rotate(sealed).toString('utf8'),
};

const sha256 = (value: Buffer): string => createHash('sha256').update(value).digest('hex');

void test('an owned Drive spool remains discardable if the sealed manifest cannot be decrypted', async (t) => {
  const profile = await mkdtemp(path.join(tmpdir(), 'overlook-drive-unreadable-'));
  t.after(() => rm(profile, { force: true, recursive: true }));
  const plan = new DriveExportSpool(profile, 'library', testStorage);
  const sibling = new DriveExportSpool(profile, 'other-library', testStorage);
  await plan.create();
  await sibling.create();
  const bytes = Buffer.from('private synthetic original');
  await plan.stage(
    Readable.from([bytes]),
    { photoId: 'photo', name: 'photo.jpg', mimeType: 'image/jpeg', bytes: bytes.length },
    new AbortController().signal,
  );
  await plan.commit({
    account: 'account',
    folder: 'folder',
    intentHash: 'a'.repeat(64),
    photoIds: ['photo'],
    disclosure: { widen: [], narrow: [] },
    previewTranscodes: 0,
    bakedEdits: 0,
    editSidecars: 0,
  });
  const restart = new DriveExportSpool(profile, 'library', {
    ...testStorage,
    decryptString: () => {
      throw new Error('Synthetic keychain cannot open this record');
    },
  });
  await assert.rejects(restart.recover(), DriveSpoolUnreadableError);
  await restart.discard();
  assert.equal(await restart.recover(), null);
  assert.deepEqual(await readdir(sibling.directory), ['owner']);
});

void test('Drive spool persists encrypted payloads and reopens an acknowledged byte range after restart', async (t) => {
  const profile = await mkdtemp(path.join(tmpdir(), 'overlook-drive-spool-test-'));
  t.after(() => rm(profile, { force: true, recursive: true }));
  const signal = new AbortController().signal;
  const input = Buffer.alloc(5 * 1024 ** 2, 123);
  const original = 'private-name.jpg';
  const first = new DriveExportSpool(profile, 'library', testStorage);
  await first.create();
  await first.stage(
    Readable.from([input]),
    { photoId: 'photo', name: original, mimeType: 'image/jpeg', bytes: input.length },
    signal,
    sha256(input),
  );
  await first.commit({
    account: 'account',
    folder: 'folder',
    intentHash: 'a'.repeat(64),
    photoIds: ['photo'],
    disclosure: { widen: [], narrow: [] },
    previewTranscodes: 0,
    bakedEdits: 0,
    editSidecars: 0,
  });
  for (const name of await readdir(first.directory)) {
    const artifact = await readFile(path.join(first.directory, name));
    assert.equal(artifact.includes(original), false);
    assert.equal(artifact.includes(input.subarray(0, 64)), false);
  }

  const restarted = new DriveExportSpool(profile, 'library', testStorage);
  const plan = await restarted.recover();
  assert.ok(plan);
  const entry = plan.members[0];
  assert.ok(entry);
  const { file, close } = await restarted.open(plan, entry);
  try {
    const offset = 4 * 1024 ** 2 - 10;
    assert.deepEqual(await file.read(offset, 20, signal), Uint8Array.from(input.subarray(offset, offset + 20)));
    assert.deepEqual(await file.read(input.length - 20, 20, signal), Uint8Array.from(input.subarray(-20)));
  } finally {
    await close();
  }
  await restarted.discard();
  assert.equal(await restarted.recover(), null);
});
