import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { storedEnvelopeContext, type StoredEnvelope } from '../../src/main/blobs/stored-envelope.js';
import { createDecryptStream, type EnvelopeKey, type EnvelopeReference, type KeyResolver } from '../../src/main/crypto/envelope.js';
import { HeldKeyEnvelopeMigration, type EnvelopeMigrationCatalog } from '../../src/main/crypto/held-key-envelope-migration.js';
import { HeldKeyJournalStore, type HeldKeyJournal } from '../../src/main/crypto/held-key-journal.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function journalIds(store: HeldKeyJournalStore): Promise<string[]> {
  const ids: string[] = [];
  for await (const id of store.ids()) ids.push(id);
  return ids;
}

function restricted(key: EnvelopeKey): KeyResolver {
  return Object.assign((id: number) => (id === key.id ? key.key : undefined), {
    byReference: (reference: EnvelopeReference) =>
      reference.keyRef === key.reference?.keyRef && reference.version === key.reference.version ? { id: key.id, key: key.key } : undefined,
  });
}

async function world() {
  const dir = await mkdtemp(join(tmpdir(), 'overlook-held-migration-'));
  const store = KeyStore.open({
    dataDir: dir,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString(),
    },
  });
  const sourceKey = store.rotate();
  const target = store.rotate();
  const facts = store.listKeys().find((key) => key.id === sourceKey.id)!;
  const source = { id: facts.id, keyRef: facts.keyRef!, version: facts.version! };
  const blobs = new BlobStore({
    dataDir: dir,
    keyIdForReference: (ref) => store.listKeys().find((key) => key.keyRef === ref.keyRef && key.version === ref.version)?.id,
  });
  await blobs.init();
  const original = Buffer.from('an original with shared ordinary custody');
  const ref = await blobs.putOriginal(Readable.from([original]), sourceKey, 'owner');
  const kinds: readonly StoredEnvelope['kind'][] = ['original', 'thumb', 'mid', 'sidecar'];
  const objects: StoredEnvelope[] = [];
  const plaintext = new Map<string, Buffer>();
  for (const kind of kinds) {
    const bytes = kind === 'original' ? original : Buffer.from(`private ${kind} bytes`);
    let address = ref.contentHash;
    if (kind === 'thumb' || kind === 'mid') await blobs.putThumb(Readable.from([bytes]), sourceKey, 'owner', address, kind);
    if (kind === 'sidecar') address = (await blobs.putSidecar(Readable.from([bytes]), sourceKey, 'owner')).contentHash;
    objects.push({ kind, address, ownerId: 'owner' });
    plaintext.set(kind, bytes);
  }
  const imported = store.keyBytes(source.id)!;
  store.removeKey(source.id);
  store.importKey(source.id, imported, { ...source, kind: 'library', origin: 'imported' });
  imported.fill(0);
  assert.equal(store.migrationKey(source.id), undefined, 'held source must not gain sealing authority');
  const journal = new HeldKeyJournalStore(dir, 'library');
  const committed = new Set<string>();
  const catalog: EnvelopeMigrationCatalog = {
    commit: (object) => {
      committed.add(object.kind);
    },
    committed: (object) => committed.has(object.kind),
  };
  const options = {
    libraryId: 'library',
    journal,
    location: (object: StoredEnvelope) => blobs.migrationPath(object),
    resolver: () => store.resolver(),
    target: () => store.currentKey(),
    catalog,
    admit: () => undefined,
  };
  return {
    dir,
    store,
    blobs,
    source,
    target,
    sourceKey,
    journal,
    objects,
    plaintext,
    options,
    close: async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function opened(path: string, object: StoredEnvelope, resolver: KeyResolver): Promise<Buffer> {
  return buffer(Readable.from([await readFile(path)]).pipe(createDecryptStream(resolver, storedEnvelopeContext(object))));
}

test('explicit migration reseals each envelope kind, preserves its owner and leaves key identities unchanged', async () => {
  const w = await world();
  try {
    const identities = w.store.listKeys();
    const migrate = new HeldKeyEnvelopeMigration(w.options);
    for (const object of w.objects) {
      assert.equal(await migrate.migrate(object, w.source), true);
      assert.deepEqual(await opened(w.blobs.migrationPath(object), object, restricted(w.target)), w.plaintext.get(object.kind));
      const sourceOnly = Object.assign((id: number) => (id === w.source.id ? w.store.resolver()(id) : undefined), {
        byReference: (ref: EnvelopeReference) =>
          ref.keyRef === w.source.keyRef && ref.version === w.source.version
            ? { id: w.source.id, key: w.store.resolver()(w.source.id)! }
            : undefined,
      });
      await assert.rejects(opened(w.blobs.migrationPath(object), object, sourceOnly));
    }
    assert.deepEqual(w.store.listKeys(), identities);
    assert.deepEqual(await journalIds(w.journal), []);
  } finally {
    await w.close();
  }
});

test('a failed catalog transaction restores the verified source and keeps held custody readable', async () => {
  const w = await world();
  try {
    const object = w.objects[0]!;
    const before = await readFile(w.blobs.migrationPath(object));
    const migrate = new HeldKeyEnvelopeMigration({
      ...w.options,
      catalog: {
        committed: () => false,
        commit: () => {
          throw new Error('injected catalog failure');
        },
      },
    });
    await assert.rejects(migrate.migrate(object, w.source), /injected catalog failure/u);
    assert.deepEqual(await readFile(w.blobs.migrationPath(object)), before);
    assert.deepEqual(await journalIds(w.journal), []);
  } finally {
    await w.close();
  }
});

test('an error after an actual catalog commit preserves the target and counts completion', async () => {
  const w = await world();
  try {
    const object = w.objects[0]!;
    const migrate = new HeldKeyEnvelopeMigration({
      ...w.options,
      catalog: {
        ...w.options.catalog,
        commit: (entry, source, target) => {
          w.options.catalog.commit(entry, source, target);
          throw new Error('late observer failure');
        },
      },
    });
    assert.equal(await migrate.migrate(object, w.source), true);
    assert.deepEqual(await opened(w.blobs.migrationPath(object), object, restricted(w.target)), w.plaintext.get('original'));
  } finally {
    await w.close();
  }
});

for (const stalled of ['read', 'write'] as const) {
  test(`cancellation interrupts a stalled active ${stalled} and removes incomplete ciphertext`, async () => {
    const w = await world();
    const controller = new AbortController();
    const entered = deferred<void>();
    try {
      const object = w.objects[0]!;
      const before = await readFile(w.blobs.migrationPath(object));
      const reader = new PassThrough();
      const writer = new Writable({
        write(_chunk, _encoding, _done) {
          entered.resolve();
        },
      });
      const stream = stalled === 'read' ? reader : writer;
      const migrate = new HeldKeyEnvelopeMigration({
        ...w.options,
        io:
          stalled === 'read'
            ? {
                read: () => {
                  entered.resolve();
                  return reader;
                },
              }
            : { write: () => writer },
      });
      const running = migrate.migrate(object, w.source, controller.signal);
      const rejected = assert.rejects(running, { name: 'AbortError' });
      await entered.promise;
      controller.abort();
      await rejected;
      assert.equal(stream.destroyed, true);
      assert.deepEqual(await readFile(w.blobs.migrationPath(object)), before);
      assert.deepEqual(await journalIds(w.journal), []);
    } finally {
      await w.close();
    }
  });
}

for (const succeeds of [true, false]) {
  test(`cancellation drains a late ${succeeds ? 'successful' : 'failed'} atomic publication before restoring source`, async () => {
    const w = await world();
    const controller = new AbortController();
    const entered = deferred<void>(),
      release = deferred<void>();
    try {
      const object = w.objects[0]!;
      const before = await readFile(w.blobs.migrationPath(object));
      const migrate = new HeldKeyEnvelopeMigration({
        ...w.options,
        io: {
          publish: async (from, to) => {
            entered.resolve();
            await release.promise;
            if (!succeeds) throw new Error('late publication failure');
            await rename(from, to);
          },
        },
      });
      let settled = false;
      const running = migrate.migrate(object, w.source, controller.signal).finally(() => {
        settled = true;
      });
      const rejected = assert.rejects(running);
      await entered.promise;
      controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false, 'cancellation must not pretend atomic publication stopped');
      release.resolve();
      await rejected;
      assert.deepEqual(await readFile(w.blobs.migrationPath(object)), before);
      assert.deepEqual(await journalIds(w.journal), []);
    } finally {
      release.resolve();
      await w.close();
    }
  });
}

test('malformed sources never replace the original or commit a new custody claim', async () => {
  const w = await world();
  try {
    const object = w.objects[0]!;
    const bytes = await readFile(w.blobs.migrationPath(object));
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    await writeFile(w.blobs.migrationPath(object), bytes);
    await assert.rejects(new HeldKeyEnvelopeMigration(w.options).migrate(object, w.source));
    assert.deepEqual(await readFile(w.blobs.migrationPath(object)), bytes);
    assert.equal(w.options.catalog.committed(object, w.target.id), false);
    assert.deepEqual(await journalIds(w.journal), []);
  } finally {
    await w.close();
  }
});

for (const committed of [false, true]) {
  test(`restart reconciles published ciphertext with ${committed ? 'committed' : 'uncommitted'} catalog custody`, async () => {
    const w = await world();
    try {
      const object = w.objects[0]!;
      const sourceBytes = await readFile(w.blobs.migrationPath(object));
      const staged = new BlobStore({ dataDir: join(w.dir, 'synthetic-interrupted-target') });
      await staged.init();
      await staged.putOriginal(Readable.from([w.plaintext.get('original')!]), w.target, object.ownerId);
      const targetBytes = await readFile(staged.migrationPath(object));
      const id = randomUUID();
      await w.journal.create(id);
      const hash = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
      const record: HeldKeyJournal = {
        schema: 1,
        id,
        libraryId: 'library',
        source: w.source,
        target: { id: w.target.id, ...w.target.reference! },
        object,
        phase: 'published',
        sourceFingerprint: 'interrupted-source',
        verification: {
          sourceCiphertext: hash(sourceBytes),
          targetCiphertext: hash(targetBytes),
          plaintext: object.address,
          bytes: w.plaintext.get('original')!.length,
        },
      };
      await writeFile(join(w.journal.directory(id), 'before'), sourceBytes);
      await writeFile(w.blobs.migrationPath(object), targetBytes);
      await w.journal.save(record, w.target);
      const encoded = await readFile(join(w.journal.directory(id), 'journal.ovlk'));
      assert.equal(encoded.includes(Buffer.from('sourceFingerprint')), false);
      await assert.rejects(new HeldKeyJournalStore(w.dir, 'another-library').read(id, w.store.resolver()));
      if (committed) w.options.catalog.commit(object, w.source.id, w.target.id);
      const recovered = await w.journal.read(id, restricted(w.target));
      await new HeldKeyEnvelopeMigration(w.options).recover(recovered);
      assert.deepEqual(await readFile(w.blobs.migrationPath(object)), committed ? targetBytes : sourceBytes);
      assert.deepEqual(await journalIds(w.journal), []);
    } finally {
      await w.close();
    }
  });
}

test('an oversized encrypted journal is rejected without reading an unbounded file', async () => {
  const w = await world();
  try {
    const id = randomUUID();
    await w.journal.create(id);
    await writeFile(join(w.journal.directory(id), 'journal.ovlk'), Buffer.alloc(64 * 1024));
    await assert.rejects(w.journal.read(id, w.store.resolver()), /size bound/u);
  } finally {
    await w.close();
  }
});
