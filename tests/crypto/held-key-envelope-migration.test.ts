import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';

import { BlobStore } from '../../src/main/blobs/blob-store.js';
import { storedEnvelopeContext, type StoredEnvelope } from '../../src/main/blobs/stored-envelope.js';
import { createDecryptStream, type EnvelopeKey, type EnvelopeReference, type KeyResolver } from '../../src/main/crypto/envelope.js';
import { HeldKeyEnvelopeMigration } from '../../src/main/crypto/held-key-envelope-migration.js';
import { HeldKeyJournalStore, type HeldKeyJournal } from '../../src/main/crypto/held-key-journal.js';
import { heldKeyWorld as world, expectPresent } from './held-key-test-world.js';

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
            ? { id: w.source.id, key: expectPresent(w.store.resolver()(w.source.id)) }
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
    const object = expectPresent(w.objects[0]);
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
    const object = expectPresent(w.objects[0]);
    let throwOnce = true;
    const migrate = new HeldKeyEnvelopeMigration({
      ...w.options,
      catalog: {
        ...w.options.catalog,
        commit: (entry, source, target) => {
          w.options.catalog.commit(entry, source, target);
          if (throwOnce) {
            throwOnce = false;
            throw new Error('late observer failure');
          }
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
      const object = expectPresent(w.objects[0]);
      const before = await readFile(w.blobs.migrationPath(object));
      const reader = new PassThrough();
      const writer = new Writable({
        write(_chunk: Buffer, _encoding, _done) {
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
      const object = expectPresent(w.objects[0]);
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

for (const damage of ['corrupt', 'truncated', 'malformed'] as const) {
  test(`${damage} sources never replace the original or commit a new custody claim`, async () => {
    const w = await world();
    try {
      const object = expectPresent(w.objects[0]);
      const original = await readFile(w.blobs.migrationPath(object));
      const bytes =
        damage === 'malformed' ? Buffer.from('invalid envelope') : damage === 'truncated' ? original.subarray(0, -10) : original;
      if (damage === 'corrupt') bytes[bytes.length - 1] = expectPresent(bytes[bytes.length - 1]) ^ 1;
      await writeFile(w.blobs.migrationPath(object), bytes);
      await assert.rejects(new HeldKeyEnvelopeMigration(w.options).migrate(object, w.source));
      assert.deepEqual(await readFile(w.blobs.migrationPath(object)), bytes);
      assert.equal(w.options.catalog.committed(object, w.target.id), false);
      assert.deepEqual(await journalIds(w.journal), []);
    } finally {
      await w.close();
    }
  });
}

test('a late cleanup failure preserves committed target custody and safely retries cleanup', async () => {
  const w = await world();
  try {
    const remove = w.journal.remove.bind(w.journal);
    let calls = 0;
    w.journal.remove = async (id) => {
      calls += 1;
      if (calls === 1) throw new Error('cleanup interrupted');
      await remove(id);
    };
    const object = expectPresent(w.objects[0]);
    assert.equal(await new HeldKeyEnvelopeMigration(w.options).migrate(object, w.source), true);
    assert.equal(calls, 2);
    assert.deepEqual(await opened(w.blobs.migrationPath(object), object, restricted(w.target)), w.plaintext.get(object.kind));
    assert.deepEqual(await journalIds(w.journal), []);
  } finally {
    await w.close();
  }
});

for (const committed of [false, true]) {
  test(`restart reconciles published ciphertext with ${committed ? 'committed' : 'uncommitted'} catalog custody`, async () => {
    const w = await world();
    try {
      const object = expectPresent(w.objects[0]);
      const sourceBytes = await readFile(w.blobs.migrationPath(object));
      const staged = new BlobStore({ dataDir: join(w.dir, 'synthetic-interrupted-target') });
      await staged.init();
      await staged.putOriginal(Readable.from([expectPresent(w.plaintext.get('original'))]), w.target, object.ownerId);
      const targetBytes = await readFile(staged.migrationPath(object));
      const id = randomUUID();
      await w.journal.create(id);
      const hash = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
      const record: HeldKeyJournal = {
        schema: 1,
        id,
        libraryId: 'library',
        source: w.source,
        target: { id: w.target.id, ...expectPresent(w.target.reference) },
        object,
        phase: 'published',
        sourceFingerprint: 'interrupted-source',
        verification: {
          sourceCiphertext: hash(sourceBytes),
          targetCiphertext: hash(targetBytes),
          plaintext: object.address,
          bytes: expectPresent(w.plaintext.get('original')).length,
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
