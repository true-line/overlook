import { createHash } from 'node:crypto';
import { variantDerivativeKey } from '../db/variant-repository.js';
import type { ProtectedMigrationItem, ProtectedPhotoMigrationRepository } from '../db/protected-photo-migration-repository.js';
import type { BlobStore } from '../blobs/blob-store.js';
import type { ProtectedBlobStore } from '../blobs/protected-blob-store.js';
import { openProtectedPhotoMetadata, type ProtectedPhotoMetadata } from './protected-photo-metadata.js';
import type { EnvelopeKey, KeyResolver } from './envelope.js';
import { observeKeyResolver, withEnvelopeKey } from './envelope-key-resolver.js';

export interface UnprotectItemLayout {
  readonly ownerPhotoId: string;
  readonly derivativeKey: string;
}

interface PreparedUnprotectSource {
  readonly photoId: string;
  readonly sourceBlobRef: string;
  readonly contentHash: string;
  readonly sealedMetadata: Buffer;
  readonly metadata: ProtectedPhotoMetadata;
  readonly hasThumb: boolean;
  readonly hasMid: boolean;
}

function chooseBatchOwnerId(group: readonly PreparedUnprotectSource[]): string {
  const sorted = [...group].sort((a, b) => a.photoId.localeCompare(b.photoId));
  const groupIds = new Set(sorted.map((entry) => entry.photoId));
  const explicitRoot = sorted.find(
    (entry) =>
      entry.metadata.version === 2 && entry.metadata.photo.variantSourceId === null && (entry.metadata.photo.assetOwnerId ?? null) === null,
  );
  if (explicitRoot !== undefined) return explicitRoot.photoId;
  const externalAncestor = sorted.find(
    (entry) =>
      entry.metadata.version === 2 &&
      entry.metadata.photo.variantSourceId !== undefined &&
      (entry.metadata.photo.variantSourceId === null || !groupIds.has(entry.metadata.photo.variantSourceId)),
  );
  return (externalAncestor ?? sorted[0]!).photoId;
}

export function unprotectBatchLayout(items: readonly ProtectedMigrationItem[]): ReadonlyMap<string, UnprotectItemLayout> {
  const ownerByHash = new Map<string, string>();
  const layout = new Map<string, UnprotectItemLayout>();
  for (const item of items) {
    if (item.sourceAssetOwnerId !== undefined && item.sourceDerivativeRef !== undefined) {
      layout.set(item.photoId, { ownerPhotoId: item.sourceAssetOwnerId, derivativeKey: item.sourceDerivativeRef });
      continue;
    }
    const existingOwner = ownerByHash.get(item.targetBlobRef);
    if (existingOwner === undefined) {
      ownerByHash.set(item.targetBlobRef, item.photoId);
      layout.set(item.photoId, { ownerPhotoId: item.photoId, derivativeKey: item.targetBlobRef });
    } else {
      layout.set(item.photoId, {
        ownerPhotoId: existingOwner,
        derivativeKey: variantDerivativeKey(item.photoId, item.targetBlobRef),
      });
    }
  }
  return layout;
}

export function prepareUnprotectItems(
  input: { albumId: string; albumKey: Buffer; photoIds: readonly string[] },
  libraryId: string,
  migrationId: string,
  migrations: ProtectedPhotoMigrationRepository,
  blobs: BlobStore,
): readonly Omit<ProtectedMigrationItem, 'phase'>[] {
  const opened: PreparedUnprotectSource[] = input.photoIds.map((photoId) => {
    const source = migrations.getProtected(photoId);
    if (source === undefined || source.albumId !== input.albumId) throw new Error(`protected photo ${photoId} is unavailable`);
    const metadata = openProtectedPhotoMetadata({ libraryId, albumId: input.albumId, photoId }, input.albumKey, source.sealedMetadata);
    return {
      photoId,
      sourceBlobRef: source.blobRef,
      contentHash: metadata.photo.contentHash,
      sealedMetadata: source.sealedMetadata,
      metadata,
      hasThumb: source.hasThumb,
      hasMid: source.hasMid,
    };
  });
  const groups = new Map<string, PreparedUnprotectSource[]>();
  for (const entry of opened) {
    const group = groups.get(entry.contentHash) ?? [];
    group.push(entry);
    groups.set(entry.contentHash, group);
  }
  const owners = new Map(
    [...groups].map(([hash, group]) => [
      hash,
      {
        shared: migrations.ordinaryAsset(hash),
        owner: chooseBatchOwnerId(group),
      },
    ]),
  );
  return opened.map((entry) => {
    const target = owners.get(entry.contentHash)!;
    const ownerPhotoId = target.shared?.ownerId ?? target.owner;
    // Shared returns never reuse a sibling or a stale previous return's previews.
    const derivativeKey =
      target.shared === undefined
        ? entry.photoId === ownerPhotoId
          ? entry.contentHash
          : variantDerivativeKey(entry.photoId, entry.contentHash)
        : createHash('sha256')
            .update(JSON.stringify(['unprotect', migrationId, entry.photoId]))
            .digest('hex');
    return {
      photoId: entry.photoId,
      sourceBlobRef: entry.sourceBlobRef,
      sourceAssetOwnerId: ownerPhotoId,
      sourceDerivativeRef: derivativeKey,
      targetBlobRef: entry.contentHash,
      ...(target.shared === undefined ? {} : { sharedOriginalKeyId: target.shared.keyId }),
      // A durable list of absent companion targets, recorded before any publication.
      targetSidecarRefs: (entry.metadata.version === 2 ? (entry.metadata.sidecars ?? []) : [])
        .filter((sidecar) => !blobs.hasSidecar(ownerPhotoId, sidecar.contentHash))
        .map((sidecar) => sidecar.contentHash),
      sealedTargetMetadata: entry.sealedMetadata,
      hasThumb: entry.hasThumb,
      hasMid: entry.hasMid,
    };
  });
}

export interface UnprotectCopyPorts {
  readonly ordinary: BlobStore;
  readonly protected: ProtectedBlobStore;
  readonly migrations: ProtectedPhotoMigrationRepository;
}

export async function copyUnprotectTarget(
  ports: UnprotectCopyPorts,
  migrationId: string,
  albumId: string,
  albumKey: Buffer,
  item: ProtectedMigrationItem,
  layout: UnprotectItemLayout,
  metadata: ProtectedPhotoMetadata,
  activeKey: EnvelopeKey,
  fallback: KeyResolver | undefined,
  migrationKey: ((id: number) => EnvelopeKey | undefined) | undefined,
): Promise<void> {
  const resolver = withEnvelopeKey(activeKey, fallback);
  const writeId = item.targetWriteKeyId ?? activeKey.id;
  const writableKey = (id: number) => (id === activeKey.id ? activeKey : migrationKey?.(id));
  const writeKey = writableKey(writeId);
  if (writeKey === undefined || writeKey.id !== writeId) throw new Error('ordinary copy generation is unavailable');
  ports.migrations.recordTargetWriteKey(migrationId, writeId);
  const shared = item.sharedOriginalKeyId !== undefined;
  if (shared) {
    if (!(await ports.protected.verify(albumId, item.sourceBlobRef, 'original', albumKey, item.targetBlobRef))) {
      throw new Error('protected source original failed verification');
    }
    if (!ports.ordinary.hasOriginal(item.targetBlobRef)) {
      const keyId = item.sharedOriginalKeyId;
      const key = writableKey(keyId);
      if (key === undefined || key.id !== keyId) throw new Error('shared ordinary asset key is unavailable');
      // Repair existing ordinary custody. A concurrent publication is never replaced.
      const repaired = await ports.ordinary.putOriginal(
        ports.protected.getStream(albumId, item.sourceBlobRef, 'original', albumKey),
        key,
        layout.ownerPhotoId,
      );
      if (repaired.contentHash !== item.targetBlobRef) throw new Error('ordinary original content hash changed');
    }
    await verifyUnprotectOriginal(ports.ordinary, item, layout, resolver);
  } else if (item.photoId === layout.ownerPhotoId) {
    const written = await ports.ordinary.putOriginal(
      ports.protected.getStream(albumId, item.sourceBlobRef, 'original', albumKey),
      writeKey,
      layout.ownerPhotoId,
    );
    if (written.contentHash !== item.targetBlobRef || written.keyId !== writeId)
      throw new Error('ordinary target did not use the copy generation');
  } else if (!(await ports.protected.verify(albumId, item.sourceBlobRef, 'original', albumKey, item.targetBlobRef))) {
    throw new Error('protected source original failed verification');
  }
  for (const kind of ['thumb', 'mid'] as const) {
    const written = await ports.ordinary.putThumb(
      ports.protected.getStream(albumId, item.sourceBlobRef, kind, albumKey),
      writeKey,
      item.photoId,
      layout.derivativeKey,
      kind,
    );
    if (written.keyId !== writeId) throw new Error('ordinary derivative copy generation conflicts');
  }
  for (const sidecar of metadata.version === 2 ? (metadata.sidecars ?? []) : []) {
    const written = await ports.ordinary.putSidecar(
      ports.protected.getSidecarStream(albumId, item.sourceBlobRef, sidecar.contentHash, albumKey),
      writeKey,
      layout.ownerPhotoId,
    );
    if (
      written.contentHash !== sidecar.contentHash ||
      !(await ports.ordinary.verifySidecar(layout.ownerPhotoId, sidecar.contentHash, resolver))
    ) {
      throw new Error('ordinary target sidecar failed verification');
    }
  }
}

export async function verifyUnprotectOriginal(
  blobs: BlobStore,
  item: ProtectedMigrationItem,
  layout: UnprotectItemLayout,
  resolver: KeyResolver,
): Promise<number> {
  const expected = item.sharedOriginalKeyId ?? item.targetWriteKeyId;
  let authenticatedKeyId: number | undefined;
  const valid = await blobs.verifyOriginal(
    item.targetBlobRef,
    observeKeyResolver(resolver, (id, available) => {
      if (available) authenticatedKeyId = id;
    }),
    layout.ownerPhotoId,
  );
  if (!valid || authenticatedKeyId === undefined || (expected !== undefined && authenticatedKeyId !== expected)) {
    throw new Error('ordinary destination failed verification');
  }
  return authenticatedKeyId;
}

export async function cleanupUnprotectTarget(
  ports: UnprotectCopyPorts,
  item: ProtectedMigrationItem,
  layout: UnprotectItemLayout,
): Promise<void> {
  if (item.sharedOriginalKeyId === undefined && ports.migrations.countOrdinaryBlobOwners(item.targetBlobRef) === 0) {
    await ports.ordinary.deleteOriginal(item.targetBlobRef);
    await ports.ordinary.deleteThumbs(item.targetBlobRef);
  }
  if (layout.derivativeKey !== item.targetBlobRef) await ports.ordinary.deleteThumbs(layout.derivativeKey);
  if (item.sharedOriginalKeyId === undefined) {
    if (!ports.migrations.hasOrdinarySidecarOwner(layout.ownerPhotoId)) await ports.ordinary.deleteSidecars(layout.ownerPhotoId);
  } else {
    for (const hash of item.targetSidecarRefs ?? []) {
      if (!ports.migrations.hasOrdinarySidecar(layout.ownerPhotoId, hash)) await ports.ordinary.deleteSidecar(layout.ownerPhotoId, hash);
    }
  }
}
