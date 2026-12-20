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
import { markDirty } from '../backup/sync-ledger.js';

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
    private readonly photos: Pick<PhotosRepository, 'insert' | 'get'>,
  ) {}

  async put(kind: ScopedMetadataKind, objectId: string, keyId: number, document: ScopedMetadata, signal?: AbortSignal): Promise<void> {
    const publish = await this.preparePut(kind, objectId, keyId, document, signal);
    publish();
  }

  async read(kind: ScopedMetadataKind, objectId: string, signal?: AbortSignal): Promise<ScopedMetadata> {
    return (await this.readBound(kind, objectId, signal)).document;
  }

  async readBound(
    kind: ScopedMetadataKind,
    objectId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly row: ScopedMetadataRow; readonly document: ScopedMetadata }> {
    signal?.throwIfAborted();
    const row = this.metadata.get(kind, objectId);
    const key = row === undefined ? undefined : this.store.resolver()(row.keyId);
    if (row === undefined || key === undefined || (kind === 'item' && this.photos.get(objectId)?.locked === true))
      throw new Error('scoped metadata custody is unavailable');
    const document = await openScopedMetadata(this.store.resolver(), { libraryId: this.libraryId, kind, objectId }, row.sealed);
    signal?.throwIfAborted();
    if (this.store.resolver()(row.keyId) !== key || !this.metadata.get(kind, objectId)?.sealed.equals(row.sealed))
      throw new Error('scoped metadata changed while reading');
    projectionFor(kind, objectId, document);
    return { row, document };
  }

  /** Seal before entering a batch's synchronous publication transaction. */
  async preparePut(
    kind: ScopedMetadataKind,
    objectId: string,
    keyId: number,
    document: ScopedMetadata,
    signal?: AbortSignal,
    expected?: ScopedMetadataRow,
  ): Promise<() => void> {
    signal?.throwIfAborted();
    projectionFor(kind, objectId, document);
    const entry = this.keys.get(keyId);
    const key = this.store.migrationKey(keyId);
    if (entry?.kind !== kind || !entry.present || key === undefined) throw new Error('scoped metadata key is unavailable for writing');
    const previous = this.metadata.get(kind, objectId);
    if (
      expected !== undefined &&
      (previous === undefined ||
        previous.kind !== expected.kind ||
        previous.objectId !== expected.objectId ||
        previous.keyId !== expected.keyId ||
        !previous.sealed.equals(expected.sealed))
    )
      throw new Error('scoped metadata changed before sealing');
    let nextDocument = document;
    const previousKey = previous === undefined ? undefined : this.store.resolver()(previous.keyId);
    if (previous !== undefined && previousKey === undefined) throw new Error('scoped metadata custody is unavailable');
    if (previous !== undefined && kind === 'item') {
      const old = itemProjectionSchema.parse(await this.read(kind, objectId, signal));
      const next = itemProjectionSchema.parse(document);
      nextDocument = { ...z.record(z.string(), z.json()).parse(document), metadataVersion: (old.metadataVersion ?? 1) + 1 };
      if (
        old.contentHash !== next.contentHash ||
        (old.derivativeKey ?? old.contentHash) !== (next.derivativeKey ?? next.contentHash) ||
        (old.assetOwnerId ?? null) !== (next.assetOwnerId ?? null) ||
        (old.variantSourceId ?? null) !== (next.variantSourceId ?? null)
      ) {
        throw new Error('changing a scoped original requires a separate custody operation');
      }
    } else if (previous !== undefined) {
      await this.read(kind, objectId, signal);
    }
    const projection = projectionFor(kind, objectId, nextDocument);
    const sealed = await sealScopedMetadata(key, { libraryId: this.libraryId, kind, objectId }, nextDocument);
    // A key can be removed during the asynchronous seal. Do not publish work
    // made under revoked custody, even if the same identity was reimported.
    const blobRef = previous?.blobRef ?? (kind === 'item' ? randomBytes(32).toString('hex') : null);
    const row = { kind, objectId, keyId, blobRef, sealed };
    return () => {
      signal?.throwIfAborted();
      if (
        this.store.migrationKey(keyId)?.key !== key.key ||
        this.keys.get(keyId)?.present !== true ||
        (previous !== undefined && this.store.resolver()(previous.keyId) !== previousKey)
      ) {
        throw new Error('scoped metadata key changed while sealing');
      }
      const current = this.metadata.get(kind, objectId);
      if (
        (previous === undefined) !== (current === undefined) ||
        (previous !== undefined && (current?.keyId !== previous.keyId || !current.sealed.equals(previous.sealed))) ||
        (kind === 'item' && this.photos.get(objectId)?.locked === true)
      ) {
        throw new Error('scoped metadata changed while sealing');
      }
      this.db.transaction(() => {
        if (previous === undefined) this.metadata.put(row);
        else this.metadata.replaceAuthenticated(row, previous);
        this.metadata.project(row, projection);
        if (kind === 'item') markDirty(this.db, objectId);
        createManifestDebtStore(this.db).save(true);
      })();
    };
  }

  /** New scoped items never pass their plaintext metadata through photos or FTS. */
  async insertPhoto(
    photo: PhotoInsert,
    metadataKeyId: number,
    spaceId?: string,
    options: { readonly blobRef?: string; readonly signal?: AbortSignal } = {},
  ): Promise<void> {
    const { signal } = options;
    signal?.throwIfAborted();
    if (photo.keyId !== metadataKeyId) throw new Error('scoped photo and metadata must use the same item key');
    if (photo.variantSourceId != null || (photo.assetOwnerId != null && photo.assetOwnerId !== photo.id))
      throw new Error('scoped item associations require their own sealed custody operation');
    const blobRef = z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .parse(options.blobRef ?? randomBytes(32).toString('hex'));
    const document = z.json().parse(JSON.parse(JSON.stringify({ ...photo, derivativeKey: blobRef })) as unknown);
    const projection = projectionFor('item', photo.id, document);
    const entry = this.keys.get(metadataKeyId);
    const key = this.store.migrationKey(metadataKeyId);
    if (entry?.kind !== 'item' || !entry.present || key === undefined) throw new Error('scoped metadata key is unavailable for writing');
    const sealed = await sealScopedMetadata(key, { libraryId: this.libraryId, kind: 'item', objectId: photo.id }, document);
    signal?.throwIfAborted();
    if (this.store.migrationKey(metadataKeyId)?.key !== key.key || this.keys.get(metadataKeyId)?.present !== true) {
      throw new Error('scoped metadata key changed while sealing');
    }
    if (this.metadata.get('item', photo.id) !== undefined) throw new Error('scoped item already exists');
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
    for (const kind of ['space', 'item'] as const) {
      let after = '';
      for (;;) {
        signal?.throwIfAborted();
        const rows = this.metadata.affectedByKey(keyId, kind, after, 16);
        for (const row of rows) await this.refresh(row, signal);
        const last = rows.at(-1);
        if (last === undefined || rows.length < 16) break;
        after = last.objectId;
      }
    }
  }

  async refreshAll(signal?: AbortSignal): Promise<readonly string[]> {
    const photoIds: string[] = [];
    for (const kind of ['space', 'item'] as const) {
      let after = '';
      for (;;) {
        signal?.throwIfAborted();
        const rows = this.metadata.presentPage(kind, after, 16);
        for (const row of rows) {
          if ((await this.refresh(row, signal)) && kind === 'item') photoIds.push(row.objectId);
        }
        const last = rows.at(-1);
        if (last === undefined || rows.length < 16) break;
        after = last.objectId;
      }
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
  async probe(keyId: number, candidate: Buffer, signal?: AbortSignal): Promise<boolean> {
    const entry = this.keys.get(keyId);
    if (entry === undefined) return false;
    const resolver: KeyResolver = Object.assign((id: number) => (id === keyId ? candidate : undefined), {
      byReference: (ref: { keyRef: string; version: number }) =>
        ref.keyRef === entry.keyRef && ref.version === entry.version ? { id: keyId, key: candidate } : undefined,
    });
    for (const kind of ['space', 'item'] as const) {
      let after = '';
      for (;;) {
        signal?.throwIfAborted();
        const rows = this.metadata.byKeyPage(keyId, kind, after, 16);
        for (const row of rows) {
          try {
            await openScopedMetadata(resolver, { libraryId: this.libraryId, kind: row.kind, objectId: row.objectId }, row.sealed);
            signal?.throwIfAborted();
            return true;
          } catch {
            // Continue until a bounded page supplies an authentic document.
          }
        }
        const last = rows.at(-1);
        if (last === undefined || rows.length < 16) break;
        after = last.objectId;
      }
    }
    return false;
  }
}
