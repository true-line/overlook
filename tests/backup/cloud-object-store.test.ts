import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { buildBackupManifestV2 } from '../../src/main/backup/backup-manifest.js';
import { CloudObjectStore } from '../../src/main/backup/cloud-object-store.js';
import { CloudPublication, type CloudPublicationIntent } from '../../src/main/backup/cloud-publication.js';
import { cloudRecoveryView } from '../../src/main/backup/cloud-recovery-view.js';
import { cloudDigest, type CloudBundle } from '../../src/main/backup/cloud-sync-format.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { ProviderError } from '../../src/main/backup/provider.js';
import { sealRecoveryBootstrap } from '../../src/main/backup/recovery-bootstrap.js';
import { discoverRestore } from '../../src/main/backup/restore-discovery.js';
import { createEncryptStream } from '../../src/main/crypto/envelope.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';

const ID = `01J${'0'.repeat(23)}`;
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};

test('concurrent writers stage different immutable bytes for the same logical original', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-objects-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = new MockProvider({ rootDir: root });
  let first: CloudBundle['objects'] = {};
  let second: CloudBundle['objects'] = {};
  const a = new CloudObjectStore({
    provider,
    objects: {},
    save: (value) => {
      first = value;
    },
    signal: () => new AbortController().signal,
  });
  const b = new CloudObjectStore({
    provider,
    objects: {},
    save: (value) => {
      second = value;
    },
    signal: () => new AbortController().signal,
  });
  await Promise.all([
    a.put('blobs/aa/original', Readable.from(['first ciphertext'])),
    b.put('blobs/aa/original', Readable.from(['second ciphertext'])),
  ]);
  assert.notEqual(first['blobs/aa/original']?.path, second['blobs/aa/original']?.path);
  assert.equal((await buffer(await a.getStream('blobs/aa/original'))).toString(), 'first ciphertext');
  assert.equal((await buffer(await b.getStream('blobs/aa/original'))).toString(), 'second ciphertext');
  assert.deepEqual(await a.list('blobs/aa'), [{ path: 'blobs/aa/original', bytes: 16 }]);
  await assert.rejects(a.probe('blobs/aa/absent'), (error) => error instanceof ProviderError && error.kind === 'not-found');
  const physical = first['blobs/aa/original']?.path;
  assert.ok(physical);
  await provider.put(physical, Readable.from(['changed ciphertext']));
  await assert.rejects(a.verify('blobs/aa/original'), /changed/u);
});

test('cancelled and journal-failed uploads never replace an acknowledged binding', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-objects-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raw = new MockProvider({ rootDir: root });
  const controller = new AbortController();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finished: (() => void) | undefined;
  const settled = new Promise<void>((resolve) => {
    finished = resolve;
  });
  const provider = {
    ...raw,
    id: raw.id,
    label: raw.label,
    capabilities: raw.capabilities,
    put: async (path: string, source: Readable) => {
      const bytes = await buffer(source);
      await gate;
      try {
        return await raw.put(path, Readable.from([bytes]));
      } finally {
        finished?.();
      }
    },
    verify: raw.verify.bind(raw),
  };
  const objects = new CloudObjectStore({
    provider: {
      ...provider,
      listLibraries: raw.listLibraries.bind(raw),
      forLibrary: raw.forLibrary.bind(raw),
      authState: raw.authState.bind(raw),
      accountIdentity: raw.accountIdentity.bind(raw),
      getStream: raw.getStream.bind(raw),
      probe: raw.probe.bind(raw),
      list: raw.list.bind(raw),
      delete: raw.delete.bind(raw),
      quota: raw.quota.bind(raw),
    },
    objects: {},
    save: () => {
      throw new Error('must not acknowledge');
    },
    signal: () => controller.signal,
  });
  const pending = objects.put('blobs/aa/original', Readable.from(['late bytes']));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, /abort/u);
  release?.();
  await settled;
  assert.deepEqual(objects.snapshot(), {});
  const failed = new CloudObjectStore({
    provider: raw,
    objects: {},
    save: () => {
      throw new Error('journal failed');
    },
    signal: () => new AbortController().signal,
  });
  await assert.rejects(failed.put('blobs/aa/original', Readable.from(['unacknowledged'])), /journal failed/u);
  assert.deepEqual(failed.snapshot(), {});
});

test('recovery reads the committed matching bootstrap and immutable object map', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'overlook-cloud-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keyStore = KeyStore.open({ safeStorage, dataDir: join(root, 'keys') });
  t.after(() => keyStore.close());
  const master = keyStore.masterKeyBytes();
  t.after(() => master.fill(0));
  const provider = new MockProvider({ rootDir: join(root, 'remote'), libraryId: ID });
  const identity = await provider.accountIdentity();
  let objects: CloudBundle['objects'] = {};
  const staged = new CloudObjectStore({
    provider,
    objects,
    save: (value) => {
      objects = value;
    },
    signal: () => new AbortController().signal,
  });
  await staged.put('blobs/aa/original', Readable.from(['committed ciphertext']));
  const generatedAt = '2026-12-05T12:00:00.000Z';
  const manifest = buildBackupManifestV2({
    libraryId: ID,
    generatedAt,
    snapshot: { databaseSchema: 3, keyIds: [], photos: [], albums: [], totals: { photos: 0, bytes: 0, albums: 0 } },
  });
  const sealed = await buffer(
    Readable.from([JSON.stringify(manifest)]).pipe(createEncryptStream(keyStore.currentKey(), { photoId: 'manifest' })),
  );
  const bootstrap = sealRecoveryBootstrap(
    {
      schema: 2,
      libraryId: ID,
      generatedAt,
      manifestGeneration: 1,
      manifestSha256: cloudDigest(sealed),
      previousManifest: null,
      keys: keyStore.exportWrappedKeys(),
    },
    master,
  );
  let intent: CloudPublicationIntent | null = null;
  const publication = new CloudPublication({
    provider,
    libraryId: ID,
    accountId: identity.accountId,
    masterKey: () => Buffer.from(master),
    loadIntent: () => intent,
    ownedStaging: () => Object.fromEntries(Object.entries(objects).map(([logical, binding]) => [binding.path, { logical, binding }])),
    saveIntent: (value) => {
      intent = value;
    },
  });
  const head = await publication.commit(
    await publication.prepare(
      {
        schema: 1,
        writerId: 'a'.repeat(32),
        devices: {},
        libraryId: ID,
        accountId: identity.accountId,
        generation: 1,
        parent: null,
        bootstrap: bootstrap.toString('base64'),
        manifest: sealed.toString('base64'),
        objects,
      },
      null,
    ),
  );
  await provider.put('recovery/bootstrap.ovrb', Readable.from([randomBytes(64)]));
  await provider.put('blobs/aa/original', Readable.from(['legacy writer changed this']));
  const discovery = await discoverRestore(provider, master);
  assert.equal(discovery.newestGeneration, head.generation);
  assert.deepEqual(discovery.candidates[0]?.manifest, manifest);
  assert.equal((await buffer(await discovery.provider.getStream('blobs/aa/original'))).toString(), 'committed ciphertext');
  const view = await cloudRecoveryView(provider, master);
  await assert.rejects(view.delete('blobs/aa/original'), /immutable/u);
  assert.equal(view.copyIfAbsent, undefined);
});
