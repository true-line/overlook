import { localScopedCiphertexts, prepareScopedCloudApply } from './cloud-scoped-apply.js';
import type { ScopedCloudCustody } from '../library/scoped-cloud-custody.js';
import { addAbortSignal } from 'node:stream';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { BlobStore } from '../blobs/blob-store.js';
import { isProtectedBlobKind } from '../blobs/protected-blob-store.js';
import type { KeyStore } from '../crypto/keystore.js';
import { keyResolverForId } from '../crypto/envelope-key-resolver.js';
import { PhotosRepository } from '../db/photos-repository.js';
import { queryAll, run } from '../db/sql.js';
import type { ProtectedRuntime } from '../library/protected-runtime.js';
import { canonicalJson } from '../../shared/library/edit-revision.js';
import type { CloudValue } from '../../shared/backup/cloud-sync-merge.js';
import type { StorageProvider } from './provider.js';
import { cloudCatalogSchema, materializeCloudCatalog } from './cloud-catalog.js';
import { snapshotCloudCatalog } from './cloud-catalog-snapshot.js';
import { CloudObjectStore } from './cloud-object-store.js';
import { localCloudSidecarDigests } from './cloud-local-bindings.js';
import { applyCloudPhotos } from './cloud-photo-apply.js';
import { applyCloudLibraryData } from './cloud-library-data-apply.js';
import type { CloudRemoteCatalog } from './cloud-sync-coordinator.js';
import type { createCloudSyncStateStore } from './cloud-sync-state.js';

interface LocalOriginal {
  id: string;
  ownerId: string;
  keyId: number;
  hash: string;
  status: string;
}
export interface CloudApplyOptions {
  readonly scoped?: ScopedCloudCustody | undefined;
  readonly db: BetterSqlite3.Database;
  readonly blobs: BlobStore;
  readonly keys: KeyStore;
  readonly protected: Pick<ProtectedRuntime, 'cloudSyncBinding' | 'cancel'>;
  readonly provider: StorageProvider;
  readonly objects: CloudObjectStore;
  readonly store: ReturnType<typeof createCloudSyncStateStore>;
  readonly authorityId: number;
  readonly admit: () => void;
  readonly changed: (ids: readonly string[], hashes: readonly string[], disclosurePolicyChanged?: boolean) => void;
}

/** Downloads only new/reacquired custody; existing local or offloaded originals
 * retain their own authenticated binding until a committed publication adopts
 * another one. All links are no-replace and verified before catalog apply. */
export async function prepareCloudApply(
  options: CloudApplyOptions,
  value: CloudValue,
  remote: CloudRemoteCatalog,
  signal: AbortSignal,
): Promise<{ readonly apply: () => void; readonly committed: () => Promise<void> }> {
  const { db, blobs, keys } = options;
  options.admit();
  signal.throwIfAborted();
  const previous = cloudCatalogSchema.parse(snapshotCloudCatalog(db, remote.head.libraryId));
  const target = cloudCatalogSchema.parse(value);
  const before = new Map(previous.photos.map((photo) => [photo.id, canonicalJson(photo)]));
  const updated = new Set(target.photos.filter((photo) => before.get(photo.id) !== canonicalJson(photo)).map((photo) => photo.id));
  const priorScoped = new Map(
    (previous.scopedMetadata ?? []).map((entry) => [JSON.stringify([entry.kind, entry.objectId]), canonicalJson(entry)]),
  );
  for (const entry of target.scopedMetadata ?? [])
    if (entry.kind === 'item' && priorScoped.get(JSON.stringify([entry.kind, entry.objectId])) !== canonicalJson(entry))
      updated.add(entry.objectId);
  const targets = new Set(target.photos.map((photo) => photo.id));
  const removed = new Set(previous.photos.filter((photo) => !targets.has(photo.id)).map((photo) => photo.id));
  const own = options.objects.snapshot();
  const selected = { ...remote.bundle.objects, ...own };
  const reader = new CloudObjectStore({
    provider: options.provider,
    objects: selected,
    save: () => {
      throw new Error('Cloud apply reader is immutable.');
    },
    signal: () => signal,
  });
  const localSidecars = await localCloudSidecarDigests(
    blobs,
    target.sidecars.map((row) => `sidecars/${row.ownerId}/${row.hash}`).filter((path) => selected[path] === undefined),
    signal,
  );
  options.admit();
  signal.throwIfAborted();
  const localScoped = await localScopedCiphertexts(options, target, selected, signal);
  const manifest = materializeCloudCatalog(value, {
    template: new PhotosRepository(db).scopedManifestSnapshot(),
    objects: selected,
    generatedAt: new Date().toISOString(),
    localApply: true,
    localSidecars,
    localScopedCiphertexts: localScoped,
  });
  const localRows = queryAll<LocalOriginal>(
    db,
    `SELECT p.id, coalesce(p.asset_owner_id, p.id) AS ownerId, p.key_id AS keyId, p.content_hash AS hash, l.status
     FROM main.ordinary_visible_photos p JOIN sync_ledger l ON l.photo_id = p.id WHERE p.content_hash IN
     (SELECT value FROM json_each(@hashes)) OR p.id IN (SELECT value FROM json_each(@removed)) ORDER BY p.id`,
    {
      hashes: JSON.stringify([...new Set(manifest.photos.filter((photo) => updated.has(photo.id)).map((photo) => photo.contentHash))]),
      removed: JSON.stringify([...removed]),
    },
  );
  const scopePlan = await prepareScopedCloudApply(
    {
      ...options,
      previous,
      target,
      manifest,
      local: new Map(localRows.map((row) => [row.id, row])),
      objects: selected,
      read: (path) => reader.getStream(path, signal),
    },
    signal,
  );
  const byId = new Map(localRows.map((row) => [row.id, row]));
  const local = new Map<string, LocalOriginal>();
  for (const row of localRows) if (row.status !== 'offloaded' && blobs.hasOriginal(row.hash, row.id)) local.set(row.hash, row);
  const verified = new Map(scopePlan.verified);
  const restoredHashes = new Set<string>();
  for (const photo of manifest.photos.filter((row) => updated.has(row.id) && !scopePlan.scopeIds.has(row.id))) {
    signal.throwIfAborted();
    options.admit();
    const source = local.get(photo.contentHash);
    if (source !== undefined) {
      if (!(await blobs.verifyOriginal(photo.contentHash, keyResolverForId(keys.resolver(), source.keyId), source.ownerId, signal)))
        throw new Error('Repair the local original before accepting cloud changes.');
      verified.set(photo.contentHash, { ownerId: source.ownerId, keyId: source.keyId });
      continue;
    }
    const excluded = 'coverage' in photo;
    const existing = byId.get(photo.id);
    if (existing !== undefined && existing.status === 'offloaded' && !excluded) continue;
    if (excluded && existing === undefined) continue; // Metadata-only exclusion honestly remains locally missing.
    const ownerId = existing?.ownerId ?? photo.assetOwnerId ?? photo.id;
    const keyId = existing?.keyId ?? photo.keyId;
    if (existing !== undefined && existing.hash !== photo.contentHash) throw new Error('Original replacement requires recovery review.');
    const path = `blobs/${photo.contentHash.slice(0, 2)}/${photo.contentHash}`;
    const remoteStream =
      selected[path] === undefined ? await options.provider.getStream(path, signal) : await reader.getStream(path, signal);
    await blobs.restoreOriginal(photo.contentHash, addAbortSignal(signal, remoteStream), keyResolverForId(keys.resolver(), keyId), ownerId);
    signal.throwIfAborted();
    options.admit();
    verified.set(photo.contentHash, { ownerId, keyId });
    restoredHashes.add(photo.contentHash);
  }
  for (const row of localRows.filter((row) => removed.has(row.id) && row.status === 'offloaded' && !scopePlan.scopeIds.has(row.id))) {
    signal.throwIfAborted();
    options.admit();
    const path = `blobs/${row.hash.slice(0, 2)}/${row.hash}`;
    await blobs.restoreOriginal(
      row.hash,
      addAbortSignal(signal, await reader.getStream(path, signal)),
      keyResolverForId(keys.resolver(), row.keyId),
      row.ownerId,
    );
    signal.throwIfAborted();
    options.admit();
    verified.set(row.hash, { ownerId: row.ownerId, keyId: row.keyId });
    restoredHashes.add(row.hash);
  }
  const sidecarFacts = new Map(target.sidecars.map((row) => [JSON.stringify([row.photoId, row.ownerId, row.hash]), row]));
  const protectedFacts = new Map(target.protectedPhotos.map((row) => [row.id, row]));
  const priorSidecars = new Map(previous.sidecars.map((row) => [JSON.stringify([row.photoId, row.ownerId, row.hash]), canonicalJson(row)]));
  for (const sidecar of manifest.sidecars) {
    const fact = sidecarFacts.get(JSON.stringify([sidecar.photoId, sidecar.ownerId, sidecar.hash]));
    if (fact !== undefined && priorSidecars.get(JSON.stringify([sidecar.photoId, sidecar.ownerId, sidecar.hash])) === canonicalJson(fact))
      continue;
    signal.throwIfAborted();
    options.admit();
    const resolver = keyResolverForId(keys.resolver(), sidecar.keyId);
    if (await blobs.verifySidecar(sidecar.ownerId, sidecar.hash, resolver)) continue;
    await blobs.restoreSidecar(
      sidecar.ownerId,
      sidecar.hash,
      addAbortSignal(signal, await reader.getStream(sidecar.blobPath, signal)),
      resolver,
    );
  }
  const protectedCustody = options.protected.cloudSyncBinding();
  await protectedCustody.ready;
  const priorProtected = new Map(previous.protectedPhotos.map((row) => [row.id, row]));
  for (const photo of manifest.protectedPhotos) {
    const prior = priorProtected.get(photo.id);
    if (prior !== undefined && canonicalJson(prior) === canonicalJson(protectedFacts.get(photo.id))) continue;
    for (const object of photo.objects) {
      signal.throwIfAborted();
      options.admit();
      if (!isProtectedBlobKind(object.kind)) throw new Error('Invalid protected cloud object.');
      const old = prior?.objects.find((row) => row.kind === object.kind);
      if (!protectedCustody.has(photo.albumId, photo.blobRef, object.kind) && old?.sha256 === object.sha256 && old.bytes === object.bytes)
        continue;
      if (protectedCustody.has(photo.albumId, photo.blobRef, object.kind)) {
        const info = await protectedCustody.ciphertextInfo(photo.albumId, photo.blobRef, object.kind);
        if (info.sha256 === object.sha256 && info.bytes === object.bytes) continue;
      }
      await protectedCustody.restoreEncrypted({
        albumId: photo.albumId,
        blobRef: photo.blobRef,
        kind: object.kind,
        ciphertext: addAbortSignal(signal, await reader.getStream(object.path, signal)),
        sha256: object.sha256,
        bytes: object.bytes,
      });
    }
  }
  if (
    canonicalJson(previous.protectedAlbums) !== canonicalJson(target.protectedAlbums) ||
    canonicalJson(previous.protectedPhotos) !== canonicalJson(target.protectedPhotos)
  )
    await protectedCustody.revoke();
  options.admit();
  signal.throwIfAborted();
  const editChanged = Object.keys(target.editHeads).filter((id) => previous.editHeads[id] !== target.editHeads[id]);
  const ids = [...new Set([...updated, ...removed, ...editChanged, ...scopePlan.affected])];
  const hashes = new Map(target.photos.map((photo) => [photo.id, photo.contentHash]));
  for (const id of editChanged) {
    const hash = hashes.get(id);
    if (hash !== undefined) restoredHashes.add(hash);
  }
  return {
    apply: () => {
      options.admit();
      signal.throwIfAborted();
      scopePlan.beforePhotos();
      applyCloudPhotos({
        db,
        manifest,
        authorityId: options.authorityId,
        hasLocalOriginal: scopePlan.hasLocal,
        verifiedLocal: verified,
        changes: { updated, removed },
        now: manifest.generatedAt,
      });
      scopePlan.afterPhotos();
      applyCloudLibraryData({
        db,
        manifest,
        previous,
        revokeProtected: () => options.protected.cancel(),
        protectedObjectLocal: (albumId, ref, kind) => isProtectedBlobKind(kind) && protectedCustody.has(albumId, ref, kind),
      });
      options.store.update((state) => ({ ...state, objects: selected }));
    },
    committed: async () => {
      await scopePlan.committed();
      if (signal.aborted) return;
      options.admit();
      options.objects.replace(selected);
      if (canonicalJson(previous) !== canonicalJson(target))
        options.changed(
          ids,
          [...restoredHashes],
          canonicalJson(previous.disclosurePolicy ?? null) !== canonicalJson(target.disclosurePolicy ?? null) ||
            canonicalJson(previous.disclosureOverrides ?? null) !== canonicalJson(target.disclosureOverrides ?? null),
        );
    },
  };
}

/** Remote bindings can change while the device retains valid local ciphertext.
 * Only offloaded handles follow the newly acknowledged provider copy; local
 * originals keep their physical owner/key, including derivative key retention. */
export function applyAcknowledgedCloudBindings(
  db: BetterSqlite3.Database,
  objects: ReturnType<CloudObjectStore['snapshot']>,
  authorityId: number,
): void {
  const rows = queryAll<{ id: string; hash: string; keyId: number; ownerId: string }>(
    db,
    `SELECT p.id, p.content_hash AS hash, p.key_id AS keyId, coalesce(p.asset_owner_id, p.id) AS ownerId FROM photos p
     JOIN sync_ledger l ON l.photo_id = p.id WHERE l.status = 'offloaded' AND l.custody_authority_id = @authorityId`,
    { authorityId },
  );
  const keys = new Map(
    queryAll<{ id: number; keyRef: string; version: number }>(db, 'SELECT id, key_ref AS keyRef, version FROM keys').map((key) => [
      `${key.keyRef}:${String(key.version)}`,
      key.id,
    ]),
  );
  for (const row of rows) {
    const binding = objects[`blobs/${row.hash.slice(0, 2)}/${row.hash}`];
    if (binding?.ownerId === undefined || binding.keyRef === undefined)
      throw new Error('Offloaded cloud original has no committed binding.');
    const keyId = keys.get(`${binding.keyRef}:${String(binding.keyVersion ?? 1)}`);
    if (keyId === undefined) throw new Error('Offloaded cloud key has no local handle.');
    if (keyId === row.keyId && binding.ownerId === row.ownerId) continue;
    if (keyId !== row.keyId) run(db, 'INSERT OR IGNORE INTO retained_photo_keys (photo_id, key_id) VALUES (?, ?)', row.id, row.keyId);
    run(db, 'UPDATE photos SET key_id = ?, asset_owner_id = ? WHERE id = ?', keyId, binding.ownerId, row.id);
  }
}
