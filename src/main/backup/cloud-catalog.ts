import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  backupManifestV16Schema,
  protectedBackupObjectV3Schema,
  protectedBackupPhotoV3Schema,
  type BackupManifestV16,
} from './backup-manifest.js';
import { backupManifestAlbumV2Schema, backupManifestPhotoV13Schema } from './backup-manifest-photo.js';
import { backupManifestSidecarV16Schema } from './backup-manifest-sidecars.js';
import { backupManifestKeyringEntryV15Schema } from './backup-manifest-keyring.js';
import { backupManifestEditRevisionV11Schema } from './backup-manifest-edit-revisions.js';
import { coverageTotals } from './backup-manifest-coverage.js';
import { cloudValueSchema, type CloudValue } from '../../shared/backup/cloud-sync-merge.js';
import type { CloudBundle } from './cloud-sync-format.js';

const byId = <T extends { readonly id: string }>(rows: readonly T[]): T[] => [...rows].sort((a, b) => a.id.localeCompare(b.id));
const photoSchema = backupManifestPhotoV13Schema
  .omit({ keyId: true, blobPath: true, derivativeKey: true, assetOwnerId: true, metadataVersion: true })
  .extend({ coverage: z.literal('excluded').optional(), encryptionDomain: z.string().min(1) });
const sidecarSchema = backupManifestSidecarV16Schema
  .omit({ keyId: true, blobPath: true, ciphertext: true })
  .extend({ keyRef: z.string().regex(/^[a-f0-9]{32}$/u), version: z.number().int().positive() });
export const cloudCatalogSchema = z
  .strictObject(backupManifestV16Schema.shape)
  .omit({
    schema: true,
    databaseSchema: true,
    generatedAt: true,
    keyIds: true,
    totals: true,
    coverage: true,
    photos: true,
    sidecars: true,
    keyring: true,
    editRevisions: true,
  })
  .extend({
    photos: z.array(photoSchema),
    sidecars: z.array(sidecarSchema),
    protectedPhotos: z.array(
      protectedBackupPhotoV3Schema.extend({ objects: z.array(protectedBackupObjectV3Schema.omit({ status: true })) }),
    ),
    keyring: z.array(backupManifestKeyringEntryV15Schema.omit({ keyId: true, origin: true, fingerprint: true })),
    editRevisions: z.array(backupManifestEditRevisionV11Schema.omit({ current: true })),
    activity: z.array(z.strictObject(backupManifestV16Schema.shape.activity.unwrap().element.shape).omit({ sequence: true })),
    editHeads: z.record(z.string(), z.string().nullable()),
    albums: z.array(backupManifestAlbumV2Schema.omit({ position: true })),
    folders: z.array(backupManifestV16Schema.shape.folders.unwrap().element.omit({ position: true })),
    smartAlbums: z.array(backupManifestV16Schema.shape.smartAlbums.unwrap().element.omit({ position: true })),
    collectionOrder: z.array(z.string().min(1)),
  });
export type CloudCatalog = z.output<typeof cloudCatalogSchema>;

/** Compare user facts, not local handles, counters, preview addresses, or
 * a different device's offload state. Stable references identify keys. */
export function projectCloudCatalog(
  manifest: Omit<BackupManifestV16, 'sidecars'> & {
    readonly sidecars: readonly Omit<BackupManifestV16['sidecars'][number], 'blobPath' | 'ciphertext'>[];
  },
): CloudValue {
  const keys = new Map(manifest.keyring.map((key) => [key.keyId, key]));
  const heads = new Map(manifest.editRevisions.filter((revision) => revision.current).map((revision) => [revision.photoId, revision.id]));
  return cloudValueSchema.parse(
    cloudCatalogSchema.strip().parse({
      ...manifest,
      protectedAlbums: byId(manifest.protectedAlbums),
      protectedPhotos: byId(manifest.protectedPhotos).map((photo) => ({
        ...photo,
        objects: [...photo.objects].sort((a, b) => a.path.localeCompare(b.path)).map(({ status: _status, ...object }) => object),
      })),
      boards: byId(manifest.boards),
      albumTree: [...manifest.albumTree].sort((a, b) => a.albumId.localeCompare(b.albumId)),
      provenance: [...manifest.provenance].sort((a, b) => a.photoId.localeCompare(b.photoId)),
      variantFamilies: [...manifest.variantFamilies].sort((a, b) => a.contentHash.localeCompare(b.contentHash)),
      activity: [...manifest.activity].sort((a, b) => a.eventId.localeCompare(b.eventId)).map(({ sequence: _sequence, ...event }) => event),
      collectionOrder: [...manifest.albums, ...manifest.folders, ...manifest.smartAlbums]
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
        .map((row) => row.id),
      albums: byId(manifest.albums).map(({ position: _position, ...row }) => row),
      folders: byId(manifest.folders).map(({ position: _position, ...row }) => row),
      smartAlbums: byId(manifest.smartAlbums).map(({ position: _position, ...row }) => row),
      photos: byId(manifest.photos).map((photo) => {
        const key = keys.get(photo.keyId);
        if (key === undefined) throw new Error('Cloud photo key is missing.');
        return photoSchema.strip().parse({
          ...photo,
          mediaInfo: photo.mediaInfo ?? null,
          title: photo.title ?? null,
          description: photo.description ?? null,
          userTags: photo.userTags ?? [],
          importedKeywords: photo.importedKeywords ?? [],
          suppressedKeywords: photo.suppressedKeywords ?? [],
          encryptionDomain: key.kind === 'library' ? 'library' : `${key.keyRef}:${String(key.version)}`,
        });
      }),
      sidecars: manifest.sidecars.map((sidecar) => {
        const key = keys.get(sidecar.keyId);
        if (key === undefined) throw new Error('Cloud companion key is missing.');
        return sidecarSchema.strip().parse({ ...sidecar, keyRef: key.keyRef, version: key.version });
      }),
      keyring: [...manifest.keyring]
        .sort((a, b) => a.keyRef.localeCompare(b.keyRef) || a.version - b.version)
        .map(({ keyId: _id, origin: _origin, fingerprint: _fingerprint, ...key }) => key),
      editRevisions: byId(manifest.editRevisions).map(({ current: _current, ...revision }) => revision),
      editHeads: Object.fromEntries(manifest.photos.map((photo) => [photo.id, heads.get(photo.id) ?? null])),
    }),
  );
}

/** Compile actual envelope owner/key from verified immutable bindings. All
 * variants of one original name the same physical ciphertext. */
export function materializeCloudCatalog(
  value: CloudValue,
  options: {
    readonly template: Pick<BackupManifestV16, 'databaseSchema' | 'keyring' | 'photos'>;
    readonly objects: CloudBundle['objects'];
    readonly generatedAt: string;
    /** Apply may preserve an existing local original before it is uploaded. */
    readonly localApply?: boolean;
    readonly localSidecars?: ReadonlyMap<string, { readonly sha256: string; readonly bytes: number }>;
  },
): BackupManifestV16 {
  const catalog = cloudCatalogSchema.parse(value);
  const local = new Map(options.template.photos.map((photo) => [photo.id, photo]));
  const keys = new Map(options.template.keyring.map((key) => [`${key.keyRef}:${String(key.version)}`, key]));
  const keyById = new Map(options.template.keyring.map((key) => [key.keyId, key]));
  const defaultKey = options.template.keyring[0]?.keyId;
  if (defaultKey === undefined) throw new Error('Cloud catalog has no held key registry.');
  const photos = catalog.photos.map((photo) => {
    const { encryptionDomain, ...metadata } = photo;
    const original = local.get(photo.id);
    const logical = `blobs/${photo.contentHash.slice(0, 2)}/${photo.contentHash}`;
    const binding = options.objects[logical];
    const localOnly = options.localApply === true && original?.contentHash === photo.contentHash && binding === undefined;
    const reference = binding?.keyRef === undefined ? undefined : `${binding.keyRef}:${String(binding.keyVersion ?? 1)}`;
    const keyId =
      reference === undefined ? (original?.keyId ?? keys.get(encryptionDomain)?.keyId ?? defaultKey) : keys.get(reference)?.keyId;
    if (
      keyId === undefined ||
      (photo.coverage !== 'excluded' && !localOnly && (binding === undefined || binding.ownerId === undefined || reference === undefined))
    )
      throw new Error('Cloud original has no verified custody binding.');
    if (photo.coverage !== 'excluded' && !localOnly && encryptionDomain !== 'library' && reference !== encryptionDomain)
      throw new Error('Cloud original encryption domain requires conflict review.');
    const heldKey = keyById.get(keyId);
    const actualDomain =
      heldKey?.kind === 'library' ? 'library' : heldKey === undefined ? null : `${heldKey.keyRef}:${String(heldKey.version)}`;
    if (actualDomain !== encryptionDomain) throw new Error('Cloud original key crosses its encryption domain.');
    const derivativeKey =
      original?.contentHash === photo.contentHash && original.derivativeKey !== undefined
        ? original.derivativeKey
        : createHash('sha256').update(`cloud-photo:${photo.id}`).digest('hex');
    return {
      ...metadata,
      keyId,
      derivativeKey,
      assetOwnerId: binding?.ownerId ?? original?.assetOwnerId ?? photo.id,
      ...(photo.coverage === 'excluded' ? {} : { blobPath: logical }),
    };
  });
  const sidecars = catalog.sidecars.map((sidecar) => {
    const { keyRef, version, ...metadata } = sidecar;
    const key = keys.get(`${keyRef}:${String(version)}`);
    const blobPath = `sidecars/${sidecar.ownerId}/${sidecar.hash}`;
    const binding = options.objects[blobPath] ?? (options.localApply === true ? options.localSidecars?.get(blobPath) : undefined);
    if (key === undefined || binding === undefined) throw new Error('Cloud companion binding is unavailable.');
    const remoteBinding = options.objects[blobPath];
    if (
      remoteBinding !== undefined &&
      (remoteBinding.ownerId !== sidecar.ownerId || remoteBinding.keyRef !== keyRef || remoteBinding.keyVersion !== version)
    )
      throw new Error('Cloud companion ciphertext identity changed.');
    return { ...metadata, keyId: key.keyId, blobPath, ciphertext: { sha256: binding.sha256, bytes: binding.bytes } };
  });
  const { editHeads, collectionOrder, ...fields } = catalog;
  const collectionIds = new Set([...catalog.albums, ...catalog.folders, ...catalog.smartAlbums].map((row) => row.id));
  const ordered = [...new Set(collectionOrder)].filter((id) => collectionIds.has(id));
  const seen = new Set(ordered);
  for (const id of [...collectionIds].sort())
    if (!seen.has(id)) {
      ordered.push(id);
      seen.add(id);
    }
  const positions = new Map(ordered.map((id, position) => [id, position]));
  return backupManifestV16Schema.parse({
    ...fields,
    schema: 16,
    databaseSchema: options.template.databaseSchema,
    generatedAt: options.generatedAt,
    protectedPhotos: catalog.protectedPhotos.map((photo) => ({
      ...photo,
      objects: photo.objects.map((object) => {
        const binding = options.objects[object.path];
        if (binding === undefined || binding.sha256 !== object.sha256 || binding.bytes !== object.bytes)
          throw new Error('Protected cloud ciphertext does not match its inventory.');
        return { ...object, status: 'synced' as const };
      }),
    })),
    activity: [...catalog.activity]
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.eventId.localeCompare(b.eventId))
      .map((event, index) => ({ ...event, sequence: index + 1 })),
    photos,
    sidecars,
    albums: catalog.albums.map((row) => ({ ...row, position: positions.get(row.id) })),
    folders: catalog.folders.map((row) => ({ ...row, position: positions.get(row.id) })),
    smartAlbums: catalog.smartAlbums.map((row) => ({ ...row, position: positions.get(row.id) })),
    keyring: catalog.keyring.map((key) => {
      const entry = keys.get(`${key.keyRef}:${String(key.version)}`);
      if (entry === undefined) throw new Error('Cloud key registry was not reconciled.');
      return { ...key, keyId: entry.keyId, origin: entry.origin, fingerprint: entry.fingerprint };
    }),
    keyIds: [...new Set(photos.map((photo) => photo.keyId))].sort((a, b) => a - b),
    totals: { photos: photos.length, bytes: photos.reduce((sum, photo) => sum + photo.bytes, 0), albums: catalog.albums.length },
    coverage: coverageTotals(photos),
    editRevisions: catalog.editRevisions.map((revision) => ({ ...revision, current: editHeads[revision.photoId] === revision.id })),
  });
}
