import { addAbortSignal, type Readable } from 'node:stream';
import type Database from 'better-sqlite3-multiple-ciphers';

import type { ProtectedBlobKind, ProtectedBlobStore } from '../blobs/protected-blob-store.js';
import { ProtectedAlbumAuthorityRegistry } from '../crypto/protected-album-authority.js';
import { createProtectedAlbumCustody, type ProtectedAlbumMetadata } from '../crypto/protected-album-credentials.js';
import { ProtectedAlbumService } from '../crypto/protected-album-service.js';
import { openProtectedPhotoMetadata, sealProtectedPhotoMetadata, type ProtectedPhotoMetadata } from '../crypto/protected-photo-metadata.js';
import { ProtectedAlbumRepository, type ProtectedAlbumStoredRecord } from '../db/protected-album-repository.js';
import { ProtectedPhotoMigrationRepository, type ProtectedPhotoStoredRecord } from '../db/protected-photo-migration-repository.js';
import { ProtectedRecoveryRepository } from '../db/protected-recovery-repository.js';
import { queryGet } from '../db/sql.js';
import type { CloneAlbumCredentials } from '../../shared/library/clone.js';

export class CloneProtectedError extends Error {
  override readonly name = 'CloneProtectedError';
}

interface ProtectedClonePhoto {
  readonly record: ProtectedPhotoStoredRecord;
  readonly kinds: readonly ProtectedBlobKind[];
}

interface ProtectedCloneAlbum {
  readonly record: ProtectedAlbumStoredRecord;
  readonly photos: readonly ProtectedClonePhoto[];
}

export function snapshotProtectedClone(db: Database.Database, libraryId: string): readonly ProtectedCloneAlbum[] {
  const albums = new ProtectedAlbumRepository(db, libraryId);
  const photos = new ProtectedPhotoMigrationRepository(db);
  const recovery = new ProtectedRecoveryRepository(db);
  const snapshot = albums.listOpaque().map(({ albumId }) => {
    const record = albums.get(albumId);
    if (record?.migrationState !== 'active') throw new CloneProtectedError('Protected album custody is in transition.');
    return {
      record,
      photos: photos
        .listProtected(albumId)
        .map((record) => ({ record, kinds: recovery.objects(record.photoId).map((object) => object.kind) })),
    };
  });
  const count = queryGet<{ count: number }>(db, 'SELECT count(*) AS count FROM protected_photo_records')?.count;
  if (count !== snapshot.reduce((total, album) => total + album.photos.length, 0)) {
    throw new CloneProtectedError('Protected membership could not be verified.');
  }
  return snapshot;
}

interface ProtectedCloneSource {
  readonly db: Database.Database;
  readonly libraryId: string;
  readonly blobs: ProtectedBlobStore;
}

interface ProtectedCloneTarget extends ProtectedCloneSource {
  readonly masterKey: Buffer;
}

async function withOwner<T>(
  source: ProtectedCloneSource,
  album: ProtectedCloneAlbum,
  password: string,
  use: (metadata: ProtectedAlbumMetadata, key: Buffer) => Promise<T>,
): Promise<T> {
  const repository = new ProtectedAlbumRepository(source.db, source.libraryId);
  const authorities = new ProtectedAlbumAuthorityRegistry();
  const service = new ProtectedAlbumService({ libraryId: source.libraryId, repository, authorities });
  const { albumId, credentialRecord, sealedMetadata } = album.record;
  try {
    const result = await service.unlock(albumId, password);
    const current = repository.get(albumId);
    if (
      !result.ok ||
      current?.migrationState !== 'active' ||
      !current.credentialRecord.equals(credentialRecord) ||
      !current.sealedMetadata.equals(sealedMetadata)
    ) {
      throw new CloneProtectedError('Protected album owner authorization was refused.');
    }
    const members = new Set(result.metadata.members.map(({ photoId }) => photoId));
    if (members.size !== album.photos.length || album.photos.some(({ record }) => !members.has(record.photoId))) {
      throw new CloneProtectedError('Protected album membership could not be verified.');
    }
    return await authorities.withAuthority(albumId, (key) => use(result.metadata, key));
  } finally {
    service.close();
  }
}

function authenticatedPhoto(source: ProtectedCloneSource, photo: ProtectedClonePhoto, key: Buffer): ProtectedPhotoMetadata {
  const { photoId, albumId, blobRef, sealedMetadata, hasThumb, hasMid } = photo.record;
  const metadata = openProtectedPhotoMetadata({ libraryId: source.libraryId, albumId, photoId }, key, sealedMetadata);
  const sidecars = metadata.version === 2 ? (metadata.sidecars ?? []) : [];
  const expected: ProtectedBlobKind[] = [
    'original',
    ...sidecars.map(({ contentHash }) => source.blobs.sidecarKind(key, blobRef, contentHash)),
  ];
  if (hasThumb) expected.push('thumb');
  if (hasMid) expected.push('mid');
  if (
    metadata.photo.id !== photoId ||
    new Set(expected).size !== photo.kinds.length ||
    expected.some((kind) => !photo.kinds.includes(kind))
  ) {
    throw new CloneProtectedError('Protected asset custody could not be verified.');
  }
  if (expected.some((kind) => !source.blobs.has(albumId, blobRef, kind))) {
    // The protected ledger has no per-object provider/account binding.
    throw new CloneProtectedError('A protected asset does not have verified local custody.');
  }
  return metadata;
}

function streamWithSignal(stream: Readable, signal?: AbortSignal): Readable {
  return signal === undefined ? stream : addAbortSignal(signal, stream);
}

async function transferPhoto(
  source: ProtectedCloneSource,
  target: ProtectedCloneTarget,
  photo: ProtectedClonePhoto,
  sourceKey: Buffer,
  destinationKey: Buffer,
  now: string,
  signal?: AbortSignal,
): Promise<void> {
  const { photoId, albumId, blobRef: sourceRef } = photo.record;
  const metadata = authenticatedPhoto(source, photo, sourceKey);
  const sourceStream = (kind: ProtectedBlobKind) => streamWithSignal(source.blobs.getStream(albumId, sourceRef, kind, sourceKey), signal);
  const blobRef = await target.blobs.putOriginal({
    albumId,
    albumKey: destinationKey,
    contentHash: metadata.photo.contentHash,
    variantId: photoId,
    plaintext: sourceStream('original'),
  });
  const sidecarRefs = new Set<string>();
  for (const kind of ['thumb', 'mid'] as const) {
    signal?.throwIfAborted();
    if (photo.kinds.includes(kind))
      await target.blobs.putDerivative({ albumId, albumKey: destinationKey, blobRef, kind, plaintext: sourceStream(kind) });
  }
  for (const sidecar of metadata.version === 2 ? (metadata.sidecars ?? []) : []) {
    signal?.throwIfAborted();
    await target.blobs.putSidecar({
      albumId,
      albumKey: destinationKey,
      blobRef,
      sidecarHash: sidecar.contentHash,
      plaintext: sourceStream(source.blobs.sidecarKind(sourceKey, sourceRef, sidecar.contentHash)),
    });
    sidecarRefs.add(target.blobs.opaqueSidecarRef(destinationKey, blobRef, sidecar.contentHash));
  }
  const sealedMetadata = sealProtectedPhotoMetadata({ libraryId: target.libraryId, albumId, photoId }, destinationKey, metadata);
  new ProtectedPhotoMigrationRepository(target.db).insertClonedPhoto({ ...photo.record, blobRef, sealedMetadata }, [...sidecarRefs], now);
}

function matchingCredentials(
  albums: readonly ProtectedCloneAlbum[],
  access: readonly CloneAlbumCredentials[],
): ReadonlyMap<string, CloneAlbumCredentials> {
  const byAlbum = new Map(access.map((entry) => [entry.albumId, entry]));
  const passwords = new Set(access.map(({ destinationPassword }) => destinationPassword));
  const sourcePasswords = new Set(access.map(({ sourcePassword }) => sourcePassword));
  if (
    albums.length !== access.length ||
    byAlbum.size !== albums.length ||
    passwords.size !== albums.length ||
    access.some(({ destinationPassword }) => sourcePasswords.has(destinationPassword)) ||
    albums.some(({ record }) => !byAlbum.has(record.albumId))
  ) {
    throw new CloneProtectedError('Every protected album needs its own source authorization and a distinct destination password.');
  }
  return byAlbum;
}

export async function stageProtectedClone(
  source: ProtectedCloneSource,
  target: ProtectedCloneTarget,
  albums: readonly ProtectedCloneAlbum[],
  access: readonly CloneAlbumCredentials[],
  signal?: AbortSignal,
): Promise<void> {
  const credentials = matchingCredentials(albums, access);
  if (albums.length === 0) return;
  await target.blobs.init();
  const repository = new ProtectedAlbumRepository(target.db, target.libraryId);
  for (const album of albums) {
    signal?.throwIfAborted();
    const { albumId } = album.record;
    const passwords = credentials.get(albumId);
    if (passwords === undefined) throw new CloneProtectedError('Protected album authorization is missing.');
    await withOwner(source, album, passwords.sourcePassword, async (metadata, key) => {
      const custody = await createProtectedAlbumCustody({
        libraryId: target.libraryId,
        albumId,
        password: passwords.destinationPassword,
        masterKey: target.masterKey,
        metadata,
      });
      try {
        repository.insertStaged({
          albumId,
          credentialRecord: custody.credentialRecord,
          sealedMetadata: custody.sealedMetadata,
          now: album.record.createdAt,
        });
        for (const photo of album.photos) {
          signal?.throwIfAborted();
          await transferPhoto(source, target, photo, key, custody.albumKey, album.record.updatedAt, signal);
        }
        if (!repository.transition(albumId, 'staged', 'active', album.record.updatedAt)) {
          throw new CloneProtectedError('Protected destination custody could not be committed.');
        }
      } finally {
        custody.albumKey.fill(0);
      }
    });
  }
}

/** Protected sizes are consulted only after owner authorization. */
export async function protectedCloneBytes(
  source: ProtectedCloneSource,
  access: readonly CloneAlbumCredentials[],
  signal?: AbortSignal,
): Promise<{ total: number; largest: number }> {
  const albums = snapshotProtectedClone(source.db, source.libraryId);
  const credentials = matchingCredentials(albums, access);
  let total = 0;
  let largest = 0;
  for (const album of albums) {
    const sourcePassword = credentials.get(album.record.albumId)?.sourcePassword;
    if (sourcePassword === undefined) throw new CloneProtectedError('Protected album authorization is missing.');
    await withOwner(source, album, sourcePassword, async (_metadata, key) => {
      for (const photo of album.photos) {
        signal?.throwIfAborted();
        authenticatedPhoto(source, photo, key);
        for (const kind of photo.kinds) {
          const bytes = await source.blobs.ciphertextBytes(photo.record.albumId, photo.record.blobRef, kind);
          total += bytes;
          largest = Math.max(largest, bytes);
        }
      }
    });
  }
  return { total, largest };
}

export async function verifyProtectedClone(
  source: ProtectedCloneSource,
  access: readonly CloneAlbumCredentials[],
  signal?: AbortSignal,
): Promise<number> {
  const albums = snapshotProtectedClone(source.db, source.libraryId);
  const credentials = matchingCredentials(albums, access);
  let count = 0;
  for (const album of albums) {
    const { albumId } = album.record;
    const password = credentials.get(albumId)?.destinationPassword;
    if (password === undefined) throw new CloneProtectedError('Protected destination authorization is missing.');
    await withOwner(source, album, password, async (_metadata, key) => {
      for (const photo of album.photos) {
        signal?.throwIfAborted();
        const metadata = authenticatedPhoto(source, photo, key);
        for (const kind of photo.kinds) {
          const hash =
            kind === 'original'
              ? metadata.photo.contentHash
              : metadata.version === 2
                ? metadata.sidecars?.find(({ contentHash }) => source.blobs.sidecarKind(key, photo.record.blobRef, contentHash) === kind)
                    ?.contentHash
                : undefined;
          if (!(await source.blobs.verify(albumId, photo.record.blobRef, kind, key, hash, signal))) {
            throw new CloneProtectedError('A protected destination asset did not verify.');
          }
        }
        count += 1;
      }
    });
  }
  return count;
}
