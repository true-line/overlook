import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import {
  BackupIntegrityScrubber,
  verifyRemoteOriginalCiphertext,
  type BackupIntegrityCursor,
  type BackupIntegrityItem,
} from '../../src/main/backup/integrity-scrubber.js';
import { BackupIntegrityCursorStore } from '../../src/main/backup/integrity-cursor.js';
import { createBackupIntegrityRuntime } from '../../src/main/backup/integrity-runtime.js';
import { ProviderError } from '../../src/main/backup/provider.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { createEncryptStream, type EnvelopeKey } from '../../src/main/crypto/envelope.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { VariantRepository } from '../../src/main/db/variant-repository.js';
import { createIntegrityAvailabilityNotifications } from '../../src/main/db/original-availability.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { run } from '../../src/main/db/sql.js';
import { SyncLedger } from '../../src/main/backup/sync-ledger.js';
import { CustodyAuthorityRepository, type CustodyAuthority } from '../../src/main/backup/custody-authority-repository.js';
import { CustodyResolutionError } from '../../src/main/backup/custody-handle.js';
import type { PhotoInsert } from '../../src/shared/library/types.js';

const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);
const HASH_C = 'cc'.repeat(32);

test('scoped integrity repair uses the opaque remote reference', async () => {
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-scoped-integrity-')) });
  const ciphertext = Buffer.from('encrypted original');
  const ref = 'dd'.repeat(32);
  const audits: string[] = [];
  const scrubber = new BackupIntegrityScrubber({
    provider,
    batchSize: 10,
    items: () => [{ id: 'scoped', assetOwnerId: null, contentHash: HASH_A, syncState: 'synced' }],
    remoteRef: () => ref,
    hasLocal: () => true,
    encryptedStream: () => Readable.from([ciphertext]),
    verifyRemoteCiphertext: () => Promise.resolve(true),
    markUnrecoverable: () => undefined,
    cursor: { load: () => Promise.resolve({ version: 1, afterId: null, completedAt: null }), save: () => Promise.resolve() },
    audit: (line) => audits.push(line),
    now: () => new Date('2026-07-15T03:00:00.000Z'),
  });
  assert.equal((await scrubber.scrub()).repaired, 1);
  assert.deepEqual(await buffer(await provider.getStream(remotePath(ref))), ciphertext);
  assert.equal(
    (await provider.list('blobs')).some((item) => item.path.endsWith(HASH_A)),
    false,
  );
  assert.equal(
    audits.some((line) => line.includes(HASH_A)),
    false,
  );
});

function remotePath(hash: string): string {
  return `blobs/${hash.slice(0, 2)}/${hash}`;
}

async function insertLegacyItem(input: {
  readonly repo: PhotosRepository;
  readonly ledger: SyncLedger;
  readonly provider: MockProvider;
  readonly key: EnvelopeKey;
  readonly id: string;
  readonly plaintext: Buffer;
  readonly remote: boolean;
  readonly integrityError?: boolean;
}): Promise<void> {
  const contentHash = createHash('sha256').update(input.plaintext).digest('hex');
  input.repo.insert({
    id: input.id,
    fileName: `${input.id}.jpg`,
    fileKind: 'jpeg',
    width: 1,
    height: 1,
    bytes: input.plaintext.length,
    contentHash,
    camera: null,
    lens: null,
    iso: null,
    aperture: null,
    shutter: null,
    focalLength: null,
    takenAt: null,
    gpsLat: null,
    gpsLon: null,
    place: null,
    importedAt: '2026-08-06T00:00:00.000Z',
    importSource: 'test',
    keyId: 1,
  } satisfies PhotoInsert);
  input.ledger.setStatus(input.id, 'syncing');
  input.ledger.markBackedUp(input.id, '2026-08-06T00:01:00.000Z');
  input.ledger.setStatus(input.id, 'offloaded');
  if (input.integrityError === true) input.ledger.repairStatus(input.id, 'error');
  if (input.remote) {
    const ciphertext = await buffer(Readable.from([input.plaintext]).pipe(createEncryptStream(input.key, { photoId: input.id })));
    await input.provider.put(remotePath(contentHash), Readable.from([ciphertext]));
  }
}

test('bounded scrub repairs local-backed remote damage and resumes from its persisted cursor (#302)', async () => {
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-remote-')) });
  const local = new Map([
    [HASH_A, Buffer.from('ciphertext-a')],
    [HASH_B, Buffer.from('ciphertext-b')],
    [HASH_C, Buffer.from('ciphertext-c')],
  ]);
  const items: BackupIntegrityItem[] = [HASH_A, HASH_B, HASH_C].map((contentHash, index) => ({
    id: `P${String(index + 1)}`,
    assetOwnerId: null,
    contentHash,
    syncState: 'synced',
  }));
  await provider.put(remotePath(HASH_A), Readable.from([local.get(HASH_A) ?? Buffer.alloc(0)]));
  await provider.put(remotePath(HASH_B), Readable.from([Buffer.from('corrupt remote bytes')]));
  let cursor: BackupIntegrityCursor = { version: 1, afterId: null, completedAt: null };
  const saved: BackupIntegrityCursor[] = [];
  const audits: string[] = [];
  const scrubber = new BackupIntegrityScrubber({
    provider,
    batchSize: 2,
    items: ({ afterId, limit }) => items.filter((item) => afterId === null || item.id > afterId).slice(0, limit),
    hasLocal: (hash) => local.has(hash),
    encryptedStream: (hash) => Readable.from([local.get(hash) ?? Buffer.alloc(0)]),
    verifyRemoteCiphertext: () => Promise.resolve(true),
    markUnrecoverable: () => undefined,
    cursor: {
      load: () => Promise.resolve(cursor),
      save: (next) => {
        cursor = next;
        saved.push(next);
        return Promise.resolve();
      },
    },
    audit: (line) => audits.push(line),
    now: () => new Date('2026-07-15T03:00:00.000Z'),
  });

  assert.deepEqual(await scrubber.scrub(), { checked: 2, repaired: 1, unrecoverable: 0, cycleComplete: false });
  assert.equal(cursor.afterId, 'P2');
  assert.deepEqual(await buffer(await provider.getStream(remotePath(HASH_B))), local.get(HASH_B));

  assert.deepEqual(await scrubber.scrub(), { checked: 1, repaired: 1, unrecoverable: 0, cycleComplete: true });
  assert.deepEqual(cursor, { version: 1, afterId: null, completedAt: '2026-07-15T03:00:00.000Z' });
  assert.deepEqual(await buffer(await provider.getStream(remotePath(HASH_C))), local.get(HASH_C));
  assert.ok(saved.length >= 3, 'progress is saved during the bounded walk');
  assert.ok(audits.some((line) => line.includes(`INTEGRITY-REPAIRED photo=P2 hash=${HASH_B}`)));
  assert.ok(audits.some((line) => line.includes(`INTEGRITY-REPAIRED photo=P3 hash=${HASH_C}`)));
});

test('remote-only missing or corrupt objects become explicit unrecoverable errors (#302)', async () => {
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-offloaded-')) });
  const items: BackupIntegrityItem[] = [
    { id: 'P1', assetOwnerId: null, contentHash: HASH_A, syncState: 'offloaded' },
    { id: 'P2', assetOwnerId: null, contentHash: HASH_B, syncState: 'offloaded' },
  ];
  await provider.put(remotePath(HASH_B), Readable.from([Buffer.from('corrupt envelope')]));
  const marked: string[] = [];
  const scrubber = new BackupIntegrityScrubber({
    provider,
    batchSize: 10,
    items: ({ afterId, limit }) => items.filter((item) => afterId === null || item.id > afterId).slice(0, limit),
    hasLocal: () => false,
    encryptedStream: () => {
      throw new Error('remote-only rows have no local stream');
    },
    verifyRemoteCiphertext: (_item, ciphertext) => buffer(ciphertext).then((bytes) => bytes.equals(Buffer.from('valid envelope'))),
    markUnrecoverable: (photoId) => marked.push(photoId),
    cursor: {
      load: () => Promise.resolve({ version: 1, afterId: null, completedAt: null }),
      save: () => Promise.resolve(),
    },
    audit: () => undefined,
    now: () => new Date('2026-07-15T03:00:00.000Z'),
  });

  assert.deepEqual(await scrubber.scrub(), { checked: 2, repaired: 0, unrecoverable: 2, cycleComplete: true });
  assert.deepEqual(marked, ['P1', 'P2']);
});

test('cursor progress survives restart and remains provider-scoped (#302)', async () => {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-integrity-cursor-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  const pcloud = new BackupIntegrityCursorStore(db, 'pcloud');
  await pcloud.save({ version: 1, afterId: 'P1500', completedAt: null });

  assert.deepEqual(await new BackupIntegrityCursorStore(db, 'pcloud').load(), {
    version: 1,
    afterId: 'P1500',
    completedAt: null,
  });
  assert.deepEqual(await new BackupIntegrityCursorStore(db, 'mock').load(), {
    version: 1,
    afterId: null,
    completedAt: null,
  });
  db.close();
});

test('cursor provider scope is resolved for each scrub-time load and save (#302 review)', async () => {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-integrity-dynamic-cursor-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  let providerId = 'mock';
  const cursor = new BackupIntegrityCursorStore(db, () => providerId);
  await cursor.save({ version: 1, afterId: 'P10', completedAt: null });
  providerId = 'pcloud';
  assert.deepEqual(await cursor.load(), { version: 1, afterId: null, completedAt: null });
  await cursor.save({ version: 1, afterId: 'P20', completedAt: null });
  providerId = 'mock';
  assert.deepEqual(await cursor.load(), { version: 1, afterId: 'P10', completedAt: null });
  db.close();
});

test('remote-only verification authenticates the envelope and plaintext content address (#302)', async () => {
  const plaintext = Buffer.from('remote-only original');
  const contentHash = createHash('sha256').update(plaintext).digest('hex');
  const key: EnvelopeKey = { id: 1, key: randomBytes(32) };
  const ciphertext = await buffer(Readable.from([plaintext]).pipe(createEncryptStream(key, { photoId: 'P1' })));
  const item: BackupIntegrityItem = { id: 'P1', assetOwnerId: null, contentHash, syncState: 'offloaded' };

  assert.equal(await verifyRemoteOriginalCiphertext(item, Readable.from([ciphertext]), () => key.key), true);
  assert.equal(
    await verifyRemoteOriginalCiphertext({ ...item, id: 'P2', assetOwnerId: 'P1' }, Readable.from([ciphertext]), () => key.key),
    true,
  );
  assert.equal(
    await verifyRemoteOriginalCiphertext({ ...item, assetOwnerId: 'wrong-owner' }, Readable.from([ciphertext]), () => key.key),
    false,
  );
  assert.equal(await verifyRemoteOriginalCiphertext({ ...item, id: 'P2' }, Readable.from([ciphertext]), () => key.key), false);
  assert.equal(await verifyRemoteOriginalCiphertext({ ...item, contentHash: HASH_A }, Readable.from([ciphertext]), () => key.key), false);

  let interruptedOnce = false;
  const interrupted = new Readable({
    read() {
      if (interruptedOnce) return;
      interruptedOnce = true;
      this.push(ciphertext.subarray(0, 8));
      this.destroy(new Error('connection reset during download'));
    },
  });
  await assert.rejects(
    verifyRemoteOriginalCiphertext(item, interrupted, () => key.key),
    /connection reset during download/u,
    'transport failures propagate for retry instead of becoming corruption',
  );
});

test('remote-only variants authenticate their original owner before recording loss (#1101)', async () => {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-integrity-variants-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  const repo = new PhotosRepository(db);
  const ledger = new SyncLedger(db);
  const variants = new VariantRepository(db);
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-variants-remote-')) });
  const key: EnvelopeKey = { id: 1, key: randomBytes(32) };
  run(db, `INSERT INTO keys (id, wrapped_key, created_at) VALUES (1, 'test', '2026-09-22T00:00:00.000Z')`);
  try {
    await insertLegacyItem({ repo, ledger, provider, key, id: 'P1', plaintext: Buffer.from('shared original'), remote: true });
    for (const [sourceId, id] of [
      ['P1', 'P2'],
      ['P2', 'P3'],
    ] as const) {
      const source = repo.get(sourceId);
      assert.ok(source);
      variants.duplicate(source, id, '2026-09-22T00:00:00.000Z');
      ledger.setStatus(id, 'syncing');
      ledger.markBackedUp(id, '2026-09-22T00:00:00.000Z');
      ledger.setStatus(id, 'offloaded');
    }
    const items = repo.integrityItems({ afterId: null, limit: 10 });
    assert.deepEqual(
      items.map(({ id, assetOwnerId }) => ({ id, assetOwnerId })),
      [
        { id: 'P1', assetOwnerId: null },
        { id: 'P2', assetOwnerId: 'P1' },
        { id: 'P3', assetOwnerId: 'P1' },
      ],
    );
    const scrubber = new BackupIntegrityScrubber({
      provider,
      batchSize: 10,
      items: () => items,
      hasLocal: () => false,
      encryptedStream: () => {
        throw new Error('remote-only fixture');
      },
      verifyRemoteCiphertext: (item, ciphertext) => verifyRemoteOriginalCiphertext(item, ciphertext, () => key.key),
      ...createIntegrityAvailabilityNotifications(
        db,
        () => undefined,
        () => undefined,
      ),
      cursor: { load: () => Promise.resolve({ version: 1, afterId: null, completedAt: null }), save: () => Promise.resolve() },
      audit: () => undefined,
      now: () => new Date('2026-09-22T00:00:00.000Z'),
    });
    assert.equal((await scrubber.scrub()).unrecoverable, 0);
    for (const item of items) {
      assert.equal(ledger.status(item.id), 'offloaded');
      assert.equal(repo.get(item.id)?.originalFailure, null);
    }
    await provider.put(remotePath(items[0]?.contentHash ?? ''), Readable.from([Buffer.from('damaged envelope')]));
    assert.equal((await scrubber.scrub()).unrecoverable, 3);
    for (const item of items) {
      assert.equal(ledger.status(item.id), 'error');
      assert.equal(repo.get(item.id)?.originalFailure, 'missing-original');
    }
  } finally {
    db.close();
  }
});

test('catalog paging includes only stable synced and offloaded recovery claims (#302)', () => {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-integrity-items-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  const repo = new PhotosRepository(db);
  const ledger = new SyncLedger(db);
  run(db, `INSERT INTO keys (id, wrapped_key, created_at) VALUES (1, 'test', '2026-07-15T00:00:00.000Z')`);
  for (const [index, id] of ['P1', 'P2', 'P3'].entries()) {
    repo.insert({
      id,
      fileName: `${id}.jpg`,
      fileKind: 'jpeg',
      width: 1,
      height: 1,
      bytes: 1,
      contentHash: String(index + 1).repeat(64),
      camera: null,
      lens: null,
      iso: null,
      aperture: null,
      shutter: null,
      focalLength: null,
      takenAt: null,
      gpsLat: null,
      gpsLon: null,
      place: null,
      importedAt: '2026-07-15T00:00:00.000Z',
      importSource: 'test',
      keyId: 1,
    } satisfies PhotoInsert);
  }
  for (const id of ['P1', 'P2']) {
    ledger.setStatus(id, 'syncing');
    ledger.markBackedUp(id, '2026-07-15T00:00:00.000Z');
  }
  ledger.setStatus('P2', 'offloaded');

  assert.deepEqual(repo.integrityItems({ afterId: null, limit: 1 }), [
    { id: 'P1', assetOwnerId: null, contentHash: '1'.repeat(64), syncState: 'synced' },
  ]);
  assert.deepEqual(repo.integrityItems({ afterId: 'P1', limit: 10 }), [
    { id: 'P2', assetOwnerId: null, contentHash: '2'.repeat(64), syncState: 'offloaded' },
  ]);
  db.close();
});

test('runtime composition persists progress and marks missing remote-only rows (#302)', async () => {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-integrity-runtime-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-runtime-remote-')) });
  const marked: string[] = [];
  const authority: CustodyAuthority = {
    id: 7,
    providerId: provider.id,
    accountId: 'mock-account',
    accountLabel: 'Mock account',
    remoteRoot: '/Overlook/mock-library/',
    state: 'bound',
    createdAt: '2026-07-15T00:00:00.000Z',
    lastVerifiedAt: null,
  };
  const runtime = createBackupIntegrityRuntime({
    db,
    provider,
    authorities: { offloadedAuthorities: () => [authority], legacyUnboundCount: () => ({ items: 0, bytes: 0 }) },
    custody: { resolveAuthority: () => Promise.resolve({ authority, provider }) },
    repo: {
      integrityItems: (_page, scope) =>
        scope !== undefined && 'custodyAuthorityId' in scope
          ? [{ id: 'P1', assetOwnerId: null, contentHash: HASH_A, syncState: 'offloaded' }]
          : [],
    },
    blobs: {
      hasOriginal: () => false,
      getEncryptedStream: () => {
        throw new Error('remote-only row has no local envelope');
      },
    },
    resolveKey: () => undefined,
    markUnrecoverable: (photoId) => marked.push(photoId),
    audit: () => undefined,
  });

  assert.deepEqual(await runtime.scrub(), { checked: 1, repaired: 0, unrecoverable: 1, cycleComplete: true });
  assert.deepEqual(marked, ['P1']);
  assert.notEqual((await new BackupIntegrityCursorStore(db, provider.id).load()).completedAt, null);
  assert.notEqual((await new BackupIntegrityCursorStore(db, 'custody-authority:7').load()).completedAt, null);
  db.close();
});

test('legacy reconciliation binds only individually authenticated remote objects (#733)', async () => {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-integrity-legacy-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  run(db, `INSERT INTO keys (id, wrapped_key, created_at) VALUES (1, 'test', '2026-08-06T00:00:00.000Z')`);
  const repo = new PhotosRepository(db);
  const ledger = new SyncLedger(db);
  const key: EnvelopeKey = { id: 1, key: randomBytes(32) };
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-legacy-remote-')) });
  const content = new Map([
    ['P1', Buffer.from('verified legacy original')],
    ['P2', Buffer.from('missing legacy original')],
    ['P3', Buffer.from('recoverable legacy integrity error')],
  ]);
  for (const [id, plaintext] of content) {
    await insertLegacyItem({ repo, ledger, provider, key, id, plaintext, remote: id !== 'P2', integrityError: id === 'P3' });
  }
  const authorities = new CustodyAuthorityRepository(db);
  const authority = authorities.create({
    providerId: provider.id,
    accountId: 'mock-account',
    accountLabel: 'Mock account',
    remoteRoot: '/Overlook/mock-library/',
    createdAt: '2026-08-06T00:02:00.000Z',
    lastVerifiedAt: '2026-08-06T00:02:00.000Z',
  });
  await insertLegacyItem({
    repo,
    ledger,
    provider,
    key,
    id: 'P4',
    plaintext: Buffer.from('recoverable bound integrity error'),
    remote: true,
  });
  assert.equal(authorities.bindLegacyPhoto('P4', authority.id), true);
  ledger.repairStatus('P4', 'error');
  let hintsRefreshed = 0;
  const runtime = createBackupIntegrityRuntime({
    db,
    provider,
    authorities,
    custody: { resolveAuthority: (candidate) => Promise.resolve({ authority: candidate, provider }) },
    legacyAuthority: () => Promise.resolve({ authority, provider }),
    bindLegacyPhoto: (photoId, authorityId) => authorities.bindLegacyPhoto(photoId, authorityId),
    custodyChanged: () => {
      hintsRefreshed += 1;
    },
    repo,
    blobs: {
      hasOriginal: () => false,
      getEncryptedStream: () => {
        throw new Error('legacy offloaded rows have no local envelope');
      },
    },
    resolveKey: (keyId) => (keyId === key.id ? key.key : undefined),
    markVerified: (photoId) => ledger.healIntegrityError(photoId),
    markUnrecoverable: (photoId) => ledger.repairStatus(photoId, 'error'),
    audit: () => undefined,
  });

  assert.deepEqual(await runtime.scrub(), { checked: 4, repaired: 0, unrecoverable: 1, cycleComplete: true });
  assert.equal(ledger.status('P1'), 'offloaded');
  assert.equal(authorities.forPhoto('P1')?.id, authority.id, 'verified row earns the proven authority');
  assert.equal(ledger.status('P2'), 'error');
  assert.equal(authorities.forPhoto('P2'), undefined, 'missing object stays unbound');
  assert.equal(ledger.status('P3'), 'offloaded', 'a valid legacy integrity error heals atomically with its binding');
  assert.equal(authorities.forPhoto('P3')?.id, authority.id);
  assert.equal(ledger.status('P4'), 'offloaded', 'a valid bound integrity error heals through its custody authority');
  assert.equal(authorities.forPhoto('P4')?.id, authority.id);
  assert.equal(authorities.legacyUnboundCount().items, 1, 'unbound integrity error remains custody risk');
  assert.equal(hintsRefreshed, 1);
  db.close();
});

test('a custody identity failure neither reads the backup target nor marks the bound row corrupt (#731)', async () => {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-integrity-custody-fail-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-wrong-target-')) });
  let reads = 0;
  provider.getStream = () => {
    reads += 1;
    return Promise.reject(new Error('wrong target read'));
  };
  const marked: string[] = [];
  const audits: string[] = [];
  const authority: CustodyAuthority = {
    id: 8,
    providerId: 'other-provider',
    accountId: 'bound-account',
    accountLabel: 'bound@example.test',
    remoteRoot: '/Overlook/bound-library/',
    state: 'bound',
    createdAt: '2026-07-15T00:00:00.000Z',
    lastVerifiedAt: null,
  };
  const runtime = createBackupIntegrityRuntime({
    db,
    provider,
    authorities: { offloadedAuthorities: () => [authority], legacyUnboundCount: () => ({ items: 0, bytes: 0 }) },
    custody: { resolveAuthority: () => Promise.reject(new CustodyResolutionError('custody-wrong-account')) },
    repo: {
      integrityItems: (_page, scope) =>
        scope !== undefined && 'custodyAuthorityId' in scope
          ? [{ id: 'P1', assetOwnerId: null, contentHash: HASH_A, syncState: 'offloaded' }]
          : [],
    },
    blobs: {
      hasOriginal: () => false,
      getEncryptedStream: () => {
        throw new Error('remote-only row has no local envelope');
      },
    },
    resolveKey: () => undefined,
    markUnrecoverable: (photoId) => marked.push(photoId),
    audit: (line) => audits.push(line),
  });

  assert.deepEqual(await runtime.scrub(), { checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: false });
  assert.equal(reads, 0);
  assert.deepEqual(marked, []);
  assert.ok(audits.includes('INTEGRITY-CUSTODY-SKIP authority=8 reason=custody-wrong-account'));
  db.close();
});

test('production integrity skips locked synced, bound and legacy custody, then resumes after import (#1134)', async () => {
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-integrity-locked-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  run(db, `INSERT INTO keys (id, wrapped_key, created_at) VALUES (1, 'test', '2026-09-20T00:00:00.000Z')`);
  const repo = new PhotosRepository(db);
  const ledger = new SyncLedger(db);
  const keys = new KeyringRepository(db);
  const key: EnvelopeKey = { id: 1, key: randomBytes(32) };
  const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-locked-remote-')) });
  const authorities = new CustodyAuthorityRepository(db);
  const authority = authorities.create({
    providerId: provider.id,
    accountId: 'account',
    accountLabel: 'Account',
    remoteRoot: '/Overlook/library/',
    createdAt: '2026-09-20T00:00:00.000Z',
    lastVerifiedAt: '2026-09-20T00:00:00.000Z',
  });
  const plaintext = Buffer.from('synced local original');
  const ciphertext = await buffer(Readable.from([plaintext]).pipe(createEncryptStream(key, { photoId: 'synced' })));
  const hash = createHash('sha256').update(plaintext).digest('hex');
  for (const id of ['synced', 'bound', 'legacy']) {
    await insertLegacyItem({
      repo,
      ledger,
      provider,
      key,
      id,
      plaintext: id === 'synced' ? plaintext : Buffer.from(id),
      remote: id !== 'synced',
    });
    ledger.markDirty(id);
  }
  ledger.setStatus('synced', 'synced');
  assert.equal(authorities.bindLegacyPhoto('bound', authority.id), true);
  keys.setPresent(1, false);
  let opened = 0;
  const runtime = createBackupIntegrityRuntime({
    db,
    provider,
    authorities,
    repo,
    custody: { resolveAuthority: () => Promise.resolve({ authority, provider }) },
    legacyAuthority: () => Promise.resolve({ authority, provider }),
    bindLegacyPhoto: (id, authorityId) => authorities.bindLegacyPhoto(id, authorityId),
    blobs: {
      hasOriginal: (contentHash) => contentHash === hash,
      getEncryptedStream: () => {
        opened += 1;
        return Readable.from([ciphertext]);
      },
    },
    resolveKey: () => (keys.get(1)?.present === true ? key.key : undefined),
    markUnrecoverable: (id) => ledger.repairStatus(id, 'error'),
    audit: () => undefined,
  });
  const skipped = await runtime.scrub();
  assert.deepEqual(skipped, { checked: 0, repaired: 0, unrecoverable: 0, cycleComplete: true });
  assert.equal(opened, 0);
  assert.equal(ledger.status('synced'), 'synced');
  assert.equal(ledger.status('bound'), 'offloaded');
  assert.equal(ledger.status('legacy'), 'offloaded');
  assert.equal((await provider.list('blobs')).length, 2);
  keys.setPresent(1, true);
  const resumed = await runtime.scrub();
  assert.equal(resumed.checked, 3);
  assert.equal(resumed.repaired, 1);
  assert.equal(resumed.unrecoverable, 0);
  db.close();
});

test('removal during integrity IO cannot mark a locked row corrupt or repair its remote blob (#1134)', async () => {
  for (const local of [false, true]) {
    const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-removal-')) });
    let available = true;
    let marked = false;
    let puts = 0;
    const audits: string[] = [];
    provider.put = () => {
      puts += 1;
      return Promise.resolve({ bytes: 0 });
    };
    provider.verify = () => {
      available = false;
      return Promise.reject(new ProviderError('missing', 'not-found'));
    };
    provider.getStream = () => {
      available = false;
      return Promise.resolve(Readable.from([Buffer.from('invalid')]));
    };
    const scrubber = new BackupIntegrityScrubber({
      provider,
      batchSize: 10,
      items: () => [{ id: 'locked', assetOwnerId: null, contentHash: HASH_A, syncState: local ? 'synced' : 'offloaded' }],
      isAvailable: () => available,
      hasLocal: () => local,
      encryptedStream: () => Readable.from([Buffer.from('local')]),
      verifyRemoteCiphertext: async (_item, ciphertext) => {
        await buffer(ciphertext);
        return false;
      },
      markUnrecoverable: () => {
        marked = true;
      },
      cursor: { load: () => Promise.resolve({ version: 1, afterId: null, completedAt: null }), save: () => Promise.resolve() },
      audit: (line) => audits.push(line),
      now: () => new Date(),
    });
    const result = await scrubber.scrub();
    assert.equal(result.repaired, 0);
    assert.equal(result.unrecoverable, 0);
    assert.equal(marked, false);
    assert.equal(puts, 0);
    assert.ok(audits.includes('INTEGRITY-SKIP-LOCKED photo=locked'));
  }
});

test('key removal during repair suppresses its result or error and starts no later verification (#1134)', async () => {
  for (const phase of ['put', 'put-error', 'verify-error']) {
    const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-repair-lock-')) });
    let available = true;
    let verifies = 0;
    let marked = false;
    provider.put = () => {
      if (phase !== 'verify-error') available = false;
      return phase === 'put-error' ? Promise.reject(new Error('repair transport failed')) : Promise.resolve({ bytes: 5 });
    };
    provider.verify = () => {
      verifies += 1;
      if (verifies === 1) return Promise.reject(new ProviderError('missing', 'not-found'));
      available = false;
      return Promise.reject(new Error('verification transport failed'));
    };
    const scrubber = new BackupIntegrityScrubber({
      provider,
      batchSize: 10,
      items: () => [{ id: 'locked', assetOwnerId: null, contentHash: HASH_A, syncState: 'synced' }],
      isAvailable: () => available,
      hasLocal: () => true,
      encryptedStream: () => Readable.from([Buffer.from('local')]),
      verifyRemoteCiphertext: () => Promise.resolve(false),
      markUnrecoverable: () => {
        marked = true;
      },
      markVerified: () => {
        marked = true;
      },
      cursor: { load: () => Promise.resolve({ version: 1, afterId: null, completedAt: null }), save: () => Promise.resolve() },
      audit: () => undefined,
      now: () => new Date(),
    });
    const result = await scrubber.scrub();
    assert.equal(result.repaired, 0);
    assert.equal(result.unrecoverable, 0);
    assert.equal(marked, false);
    assert.equal(verifies, phase === 'verify-error' ? 2 : 1);
  }
});

test('key removal during local hashing stops before any remote request (#1134)', async () => {
  for (const broken of [false, true]) {
    const provider = new MockProvider({ rootDir: mkdtempSync(join(tmpdir(), 'overlook-integrity-hash-lock-')) });
    let available = true;
    let verifies = 0;
    provider.verify = () => {
      verifies += 1;
      return Promise.reject(new Error('remote must not be contacted'));
    };
    const scrubber = new BackupIntegrityScrubber({
      provider,
      batchSize: 10,
      items: () => [{ id: 'locked', assetOwnerId: null, contentHash: HASH_A, syncState: 'synced' }],
      isAvailable: () => available,
      hasLocal: () => true,
      encryptedStream: () =>
        Readable.from(
          (async function* () {
            yield Buffer.from('local');
            await Promise.resolve();
            available = false;
            if (broken) throw new Error('local stream failed');
          })(),
        ),
      verifyRemoteCiphertext: () => Promise.resolve(false),
      markUnrecoverable: () => assert.fail('locked row must stay unchanged'),
      cursor: { load: () => Promise.resolve({ version: 1, afterId: null, completedAt: null }), save: () => Promise.resolve() },
      audit: () => undefined,
      now: () => new Date(),
    });
    assert.equal((await scrubber.scrub()).repaired, 0);
    assert.equal(verifies, 0);
  }
});
