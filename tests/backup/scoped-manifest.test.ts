import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { backupManifestV16Schema, buildBackupManifestV16, parseBackupManifest } from '../../src/main/backup/backup-manifest.js';
import { scopedManifestSchema } from '../../src/main/backup/backup-manifest-scoped.js';
import { buildScopedBackupManifest } from '../../src/main/backup/scoped-backup-manifest.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { KeyringRepository } from '../../src/main/db/keyring-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { sealScopedMetadata } from '../../src/main/crypto/scoped-metadata.js';

test('scoped manifest keeps metadata sealed and rejects unredacted or unlinked records', async () => {
  const backupManifestV17Schema = scopedManifestSchema(backupManifestV16Schema);
  const db = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-scoped-manifest-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  const keys = new KeyringRepository(db);
  const at = '2026-01-01T00:00:00.000Z';
  keys.register([
    {
      id: 2,
      keyRef: 'a'.repeat(32),
      version: 1,
      kind: 'item',
      origin: 'local',
      fingerprint: null,
      createdAt: at,
      retiredAt: at,
      present: true,
    },
    {
      id: 3,
      keyRef: 'b'.repeat(32),
      version: 1,
      kind: 'space',
      origin: 'local',
      fingerprint: null,
      createdAt: at,
      retiredAt: at,
      present: true,
    },
  ]);
  const photos = new PhotosRepository(db);
  const blobRef = 'c'.repeat(64);
  photos.insert({
    id: 'photo',
    fileName: '[locked]',
    fileKind: 'other',
    width: 0,
    height: 0,
    bytes: 4,
    contentHash: blobRef,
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
    importedAt: at,
    importSource: 'scoped',
    keyId: 2,
  });
  const manifest = buildBackupManifestV16({
    libraryId: '01JZZZZZZZZZZZZZZZZZZZZZZZ',
    generatedAt: at,
    snapshot: {
      ...photos.manifestSnapshot(),
      protectedAlbums: [],
      protectedPhotos: [],
      activity: [],
      boards: [],
      sidecars: [],
      galleryPolicy: photos.galleryPolicy(),
      hiddenAlbumIds: [],
      folders: [],
      albumTree: [],
      smartAlbums: [],
      editRevisions: [],
      provenance: [],
      variantFamilies: [],
    },
  });
  const itemEnvelope = await sealScopedMetadata(
    { id: 2, key: randomBytes(32), reference: { keyRef: 'a'.repeat(32), version: 1 } },
    { libraryId: '01JZZZZZZZZZZZZZZZZZZZZZZZ', kind: 'item', objectId: 'photo' },
    { fileName: 'private.jpg' },
  );
  const spaceEnvelope = await sealScopedMetadata(
    { id: 3, key: randomBytes(32), reference: { keyRef: 'b'.repeat(32), version: 1 } },
    { libraryId: '01JZZZZZZZZZZZZZZZZZZZZZZZ', kind: 'space', objectId: 'space' },
    { name: 'private space' },
  );
  const scopedMetadata = [
    {
      kind: 'item' as const,
      objectId: 'photo',
      keyId: 2,
      blobRef,
      spaceId: 'space',
      sealedMetadata: itemEnvelope.toString('base64'),
      ciphertext: { sha256: 'd'.repeat(64), bytes: 70 },
    },
    {
      kind: 'space' as const,
      objectId: 'space',
      keyId: 3,
      blobRef: null,
      spaceId: null,
      sealedMetadata: spaceEnvelope.toString('base64'),
      ciphertext: null,
    },
  ];
  const candidate = buildScopedBackupManifest(
    manifest,
    scopedMetadata.map((entry) => ({
      kind: entry.kind,
      objectId: entry.objectId,
      keyId: entry.keyId,
      blobRef: entry.blobRef,
      spaceId: entry.spaceId,
      sealed: Buffer.from(entry.sealedMetadata, 'base64'),
      ciphertextSha256: entry.ciphertext?.sha256 ?? null,
      ciphertextBytes: entry.ciphertext?.bytes ?? null,
    })),
  );
  assert.throws(() =>
    buildScopedBackupManifest(manifest, [
      {
        kind: 'item',
        objectId: 'photo',
        keyId: 2,
        blobRef,
        spaceId: null,
        sealed: itemEnvelope,
        ciphertextSha256: null,
        ciphertextBytes: null,
      },
    ]),
  );
  assert.equal(backupManifestV17Schema.safeParse(candidate).success, true);
  const ordinary = { ...candidate.photos[0]!, id: 'ordinary', keyId: 1, fileName: 'ordinary.jpg', importSource: 'camera' };
  const overlapping = { ...candidate, photos: [...candidate.photos, ordinary] };
  const overlappingResult = backupManifestV17Schema.safeParse(overlapping);
  assert.equal(overlappingResult.success, false);
  if (overlappingResult.success) throw new Error('overlapping scoped reference was accepted');
  assert.ok(overlappingResult.error.issues.some((issue) => issue.message === 'scoped blob reference overlaps an ordinary original'));
  assert.equal(
    backupManifestV17Schema.safeParse({ ...candidate, photos: [{ ...candidate.photos[0], fileName: 'private.jpg' }] }).success,
    false,
  );
  assert.equal(backupManifestV17Schema.safeParse({ ...candidate, scopedMetadata: [scopedMetadata[0]] }).success, false);
  assert.equal(backupManifestV17Schema.safeParse({ ...candidate, scopedMetadata: [...scopedMetadata, scopedMetadata[0]] }).success, false);
  assert.equal(
    backupManifestV17Schema.safeParse({
      ...candidate,
      scopedMetadata: [{ ...scopedMetadata[0], sealedMetadata: 'plaintext' }, scopedMetadata[1]],
    }).success,
    false,
  );
  const parsed = parseBackupManifest(candidate);
  assert.equal(parsed.restorable, true);
  if (!parsed.restorable) throw new Error('scoped manifest is not restorable');
  const restoredDb = openLibraryDatabase({
    path: join(mkdtempSync(join(tmpdir(), 'overlook-scoped-restored-')), 'library.db'),
    dbKey: randomBytes(32),
  });
  const restored = new PhotosRepository(restoredDb);
  restored.restoreManifest(parsed.manifest, []);
  assert.equal(restored.get('photo')?.locked, true);
  assert.equal(restored.get('photo')?.fileName, '[locked]');
  assert.equal(restored.scopedManifestSnapshot().photos[0]?.contentHash, blobRef);
  restoredDb.close();
  db.close();
});
