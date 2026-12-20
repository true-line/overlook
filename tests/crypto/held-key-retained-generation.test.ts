import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { CloudObjectStore } from '../../src/main/backup/cloud-object-store.js';
import type { CloudBundle } from '../../src/main/backup/cloud-sync-format.js';
import { ProviderError } from '../../src/main/backup/provider.js';
import { MockProvider } from '../../src/main/backup/mock-provider.js';
import { createDecryptStream, type KeyResolver } from '../../src/main/crypto/envelope.js';
import { storedEnvelopeContext } from '../../src/main/blobs/stored-envelope.js';
import { HeldKeyEnvelopeMigration } from '../../src/main/crypto/held-key-envelope-migration.js';
import { heldKeyWorld, expectPresent } from './held-key-test-world.js';

test('old and new immutable remote bindings recover their own authenticated original and companion generations', async () => {
  const w = await heldKeyWorld();
  const root = await mkdtemp(join(tmpdir(), 'overlook-held-remote-'));
  try {
    const provider = new MockProvider({ rootDir: root });
    let objects: CloudBundle['objects'] = {};
    const cloud = (initial: CloudBundle['objects']): CloudObjectStore =>
      new CloudObjectStore({
        provider,
        objects: initial,
        save: (value) => {
          objects = value;
        },
        signal: () => new AbortController().signal,
      });
    const remote = cloud({});
    const carried = w.objects.filter((object) => object.kind === 'original' || object.kind === 'sidecar');
    const logical = (object: (typeof carried)[number]): string =>
      object.kind === 'original' ? `blobs/${object.address.slice(0, 2)}/${object.address}` : `sidecars/${object.ownerId}/${object.address}`;
    for (const object of carried) await remote.put(logical(object), Readable.from([await readFile(w.blobs.migrationPath(object))]));
    const retained = structuredClone(objects);
    const migrate = new HeldKeyEnvelopeMigration(w.options);
    for (const object of carried) {
      await migrate.migrate(object, w.source);
      const replacement = await readFile(w.blobs.migrationPath(object));
      // Production retries this transient signal with a fresh stream, keeping
      // the acknowledged immutable binding until the new upload verifies.
      await assert.rejects(
        remote.put(logical(object), Readable.from([replacement])),
        (error) => error instanceof ProviderError && error.kind === 'transient',
      );
      assert.deepEqual(objects[logical(object)], retained[logical(object)]);
      await remote.put(logical(object), Readable.from([replacement]));
    }
    const current = structuredClone(objects);
    const sourceOnly: KeyResolver = Object.assign((id: number) => (id === w.source.id ? w.store.resolver()(id) : undefined), {
      byReference: (reference: { keyRef: string; version: number }) =>
        reference.keyRef === w.source.keyRef && reference.version === w.source.version
          ? { id: w.source.id, key: expectPresent(w.store.resolver()(w.source.id)) }
          : undefined,
    });
    const targetOnly: KeyResolver = Object.assign((id: number) => (id === w.target.id ? w.target.key : undefined), {
      byReference: (reference: { keyRef: string; version: number }) =>
        reference.keyRef === w.target.reference?.keyRef && reference.version === w.target.reference.version
          ? { id: w.target.id, key: w.target.key }
          : undefined,
    });
    for (const object of carried) {
      assert.notEqual(retained[logical(object)]?.path, current[logical(object)]?.path);
      const old = await cloud(retained).getStream(logical(object));
      assert.deepEqual(
        await buffer(old.pipe(createDecryptStream(sourceOnly, storedEnvelopeContext(object)))),
        w.plaintext.get(object.kind),
      );
      const fresh = await cloud(current).getStream(logical(object));
      assert.deepEqual(
        await buffer(fresh.pipe(createDecryptStream(targetOnly, storedEnvelopeContext(object)))),
        w.plaintext.get(object.kind),
      );
      const wrongGeneration = await cloud(current).getStream(logical(object));
      await assert.rejects(buffer(wrongGeneration.pipe(createDecryptStream(sourceOnly, storedEnvelopeContext(object)))));
    }
  } finally {
    await w.close();
    await rm(root, { recursive: true, force: true });
  }
});
