import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { BlobStore } from '../../src/main/blobs/blob-store.js';
import type { StoredEnvelope } from '../../src/main/blobs/stored-envelope.js';
import type { EnvelopeMigrationCatalog } from '../../src/main/crypto/held-key-envelope-migration.js';
import { HeldKeyJournalStore } from '../../src/main/crypto/held-key-journal.js';
import { KeyStore } from '../../src/main/crypto/keystore.js';

export function expectPresent<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

export async function heldKeyWorld() {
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
  const facts = expectPresent(store.listKeys().find((key) => key.id === sourceKey.id));
  const source = { id: facts.id, keyRef: expectPresent(facts.keyRef), version: expectPresent(facts.version) };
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
  const imported = expectPresent(store.keyBytes(source.id));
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
