import { openScopedMetadata, sealScopedMetadata, type ScopedMetadata } from './scoped-metadata.js';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { effectivePhotoTags } from '../../shared/library/photo-metadata.js';
import type { PhotoInsert } from '../../shared/library/types.js';
import type { KeyStore } from './keystore.js';
import type { KeyResolver } from './envelope.js';
import type { KeyringRepository } from '../db/keyring-repository.js';
import type { ScopedMetadataKind, ScopedMetadataRepository, ScopedMetadataRow } from '../db/scoped-metadata-repository.js';
import type { PhotosRepository } from '../db/photos-repository.js';
import { createManifestDebtStore } from '../backup/manifest-debt.js';

const nullableText = z.string().nullable();
const itemProjectionSchema = z.object({
  id: z.string().min(1),
  fileName: z.string(),
  fileKind: z.enum(['jpeg', 'raw', 'png', 'heic', 'gif', 'webp', 'video', 'audio', 'other']),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
  contentHash: z.string().min(1),
  derivativeKey: z.string().optional(),
  variantSourceId: nullableText.optional(),
  assetOwnerId: nullableText.optional(),
  camera: nullableText,
  lens: nullableText,
  iso: z.number().nullable(),
  aperture: nullableText,
  shutter: nullableText,
  focalLength: z.number().nullable(),
  takenAt: nullableText,
  gpsLat: z.number().nullable(),
  gpsLon: z.number().nullable(),
  place: nullableText,
  importSource: z.string(),
  favorite: z.boolean().optional(),
  isOriginal: z.boolean().optional(),
  title: nullableText.optional(),
  description: nullableText.optional(),
  importedKeywords: z.array(z.string()).optional(),
  userTags: z.array(z.string()).optional(),
  suppressedKeywords: z.array(z.string()).optional(),
  metadataVersion: z.number().int().positive().optional(),
  mediaInfo: z.json().nullable().optional(),
});

function projectionFor(kind: ScopedMetadataKind, objectId: string, document: ScopedMetadata): string {
  if (kind === 'space') return JSON.stringify(z.record(z.string(), z.json()).parse(document));
  const photo = itemProjectionSchema.parse(document);
  if (photo.id !== objectId) throw new Error('scoped photo identity does not match its metadata');
  return JSON.stringify({
    ...photo,
    derivativeKey: photo.derivativeKey ?? photo.contentHash,
    importedKeywords: photo.importedKeywords ?? [],
    userTags: photo.userTags ?? [],
    suppressedKeywords: photo.suppressedKeywords ?? [],
    metadataTagsSearch: effectivePhotoTags(photo.importedKeywords ?? [], photo.userTags ?? [], photo.suppressedKeywords ?? []).join(' '),
  });
}

/** Materialize each document once per custody session, never once per grid row. */
export class ScopedMetadataService {
  constructor(
    private readonly libraryId: string,
    private readonly store: KeyStore,
    private readonly keys: KeyringRepository,
    private readonly metadata: ScopedMetadataRepository,
    private readonly db: BetterSqlite3.Database,
    private readonly photos: Pick<PhotosRepository, 'insert'>,
  ) {}

  async put(kind: ScopedMetadataKind, objectId: string, keyId: number, document: ScopedMetadata): Promise<void> {
    const projection = projectionFor(kind, objectId, document);
    const entry = this.keys.get(keyId);
    const key = this.store.migrationKey(keyId);
    if (entry?.kind !== kind || !entry.present || key === undefined) throw new Error('scoped metadata key is unavailable for writing');
    const previous = this.metadata.get(kind, objectId);
    if (previous !== undefined && kind === 'item') {
      const old = await openScopedMetadata(this.store.resolver(), { libraryId: this.libraryId, kind, objectId }, previous.sealed);
      if (itemProjectionSchema.parse(old).contentHash !== itemProjectionSchema.parse(document).contentHash) {
        throw new Error('changing a scoped original requires a separate custody operation');
      }
    }
    const sealed = await sealScopedMetadata(key, { libraryId: this.libraryId, kind, objectId }, document);
    // A key can be removed during the asynchronous seal. Do not publish work
    // made under revoked custody, even if the same identity was reimported.
    if (this.store.migrationKey(keyId)?.key !== key.key || this.keys.get(keyId)?.present !== true) {
      throw new Error('scoped metadata key changed while sealing');
    }
    const current = this.metadata.get(kind, objectId);
    if (
      (previous === undefined) !== (current === undefined) ||
      (previous !== undefined && current !== undefined && !previous.sealed.equals(current.sealed))
    ) {
      throw new Error('scoped metadata changed while sealing');
    }
    const blobRef = previous?.blobRef ?? (kind === 'item' ? randomBytes(32).toString('hex') : null);
    const row = { kind, objectId, keyId, blobRef, sealed };
    this.db.transaction(() => {
      this.metadata.put(row);
      this.metadata.project(row, projection);
      createManifestDebtStore(this.db).save(true);
    })();
  }

  /** New scoped items never pass their plaintext metadata through photos or FTS. */
  async insertPhoto(photo: PhotoInsert, metadataKeyId: number, spaceId?: string): Promise<void> {
    if (photo.keyId !== metadataKeyId) throw new Error('scoped photo and metadata must use the same item key');
    const document = z.json().parse(JSON.parse(JSON.stringify(photo)) as unknown);
    const projection = projectionFor('item', photo.id, document);
    const entry = this.keys.get(metadataKeyId);
    const key = this.store.migrationKey(metadataKeyId);
    if (entry?.kind !== 'item' || !entry.present || key === undefined) throw new Error('scoped metadata key is unavailable for writing');
    const sealed = await sealScopedMetadata(key, { libraryId: this.libraryId, kind: 'item', objectId: photo.id }, document);
    if (this.store.migrationKey(metadataKeyId)?.key !== key.key || this.keys.get(metadataKeyId)?.present !== true) {
      throw new Error('scoped metadata key changed while sealing');
    }
    if (this.metadata.get('item', photo.id) !== undefined) throw new Error('scoped item already exists');
    const blobRef = randomBytes(32).toString('hex');
    const row = { kind: 'item' as const, objectId: photo.id, keyId: metadataKeyId, blobRef, sealed };
    const placeholder: PhotoInsert = {
      id: photo.id,
      fileName: '[locked]',
      fileKind: 'other',
      width: 0,
      height: 0,
      bytes: photo.bytes,
      contentHash: blobRef,
      derivativeKey: blobRef,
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
      importedAt: photo.importedAt,
      importSource: 'scoped',
      keyId: photo.keyId,
    };
    this.db.transaction(() => {
      this.metadata.put(row);
      this.photos.insert(placeholder);
      if (spaceId !== undefined) this.metadata.assignSpace(photo.id, spaceId);
      this.metadata.project(row, projection);
      createManifestDebtStore(this.db).save(true);
    })();
  }

  async refreshKey(keyId: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const row of this.metadata.byKey(keyId)) await this.refresh(row, signal);
    for (const row of this.metadata.itemsInSpacesByKey(keyId)) await this.refresh(row, signal);
  }

  async refreshAll(signal?: AbortSignal): Promise<readonly string[]> {
    const photoIds: string[] = [];
    let after: { kind: string; objectId: string } | null = null;
    for (;;) {
      signal?.throwIfAborted();
      const rows = this.metadata.present(after, 16);
      for (const row of rows) {
        if (!(await this.refresh(row, signal))) continue;
        if (row.kind === 'item') photoIds.push(row.objectId);
        else {
          for (const item of this.metadata.itemsInSpacesByKey(row.keyId, row.objectId)) {
            if (await this.refresh(item, signal)) photoIds.push(item.objectId);
          }
        }
      }
      const last = rows.at(-1);
      if (last === undefined || rows.length < 16) break;
      after = { kind: last.kind, objectId: last.objectId };
    }
    return photoIds;
  }

  private async refresh(row: ScopedMetadataRow, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    try {
      const key = this.store.resolver()(row.keyId);
      if (key === undefined) return false;
      const document = await openScopedMetadata(
        this.store.resolver(),
        { libraryId: this.libraryId, kind: row.kind, objectId: row.objectId },
        row.sealed,
      );
      signal?.throwIfAborted();
      if (this.store.resolver()(row.keyId) !== key) return false;
      this.metadata.project(row, projectionFor(row.kind, row.objectId, document));
      return this.metadata.projection(row.kind, row.objectId) !== undefined;
    } catch {
      // Corrupt or unavailable custody stays locked; no unauthenticated data
      // is allowed into the projection.
      return false;
    }
  }

  /** Candidate imports are accepted only when they authenticate a document. */
  async probe(keyId: number, candidate: Buffer): Promise<boolean> {
    const entry = this.keys.get(keyId);
    if (entry === undefined) return false;
    const resolver: KeyResolver = Object.assign((id: number) => (id === keyId ? candidate : undefined), {
      byReference: (ref: { keyRef: string; version: number }) =>
        ref.keyRef === entry.keyRef && ref.version === entry.version ? { id: keyId, key: candidate } : undefined,
    });
    for (const row of this.metadata.byKey(keyId)) {
      try {
        await openScopedMetadata(resolver, { libraryId: this.libraryId, kind: row.kind, objectId: row.objectId }, row.sealed);
        return true;
      } catch {
        // Continue until a document authenticates.
      }
    }
    return false;
  }
}
