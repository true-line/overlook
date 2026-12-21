import { createHash } from 'node:crypto';
import { addAbortSignal, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { z } from 'zod';
import type { BlobStore } from '../blobs/blob-store.js';
import type { KeyStore } from '../crypto/keystore.js';
import { createDecryptStream } from '../crypto/envelope.js';
import { keyResolverForId } from '../crypto/envelope-key-resolver.js';
import { openScopedMetadata } from '../crypto/scoped-metadata.js';
import { ScopedMetadataRepository } from '../db/scoped-metadata-repository.js';
import { PhotosRepository } from '../db/photos-repository.js';
import { run } from '../db/sql.js';
import type { ScopedCloudCustody } from '../library/scoped-cloud-custody.js';
import { canonicalJson } from '../../shared/library/edit-revision.js';
import type { CloudCatalog } from './cloud-catalog.js';
import type { CloudBackupManifest } from './cloud-manifest.js';
import type { CloudBundle } from './cloud-sync-format.js';

type Claim = { readonly sha256: string; readonly bytes: number };
type Local = { readonly id: string; readonly hash: string; readonly keyId: number; readonly status: string };
interface Options {
  readonly db: BetterSqlite3.Database;
  readonly blobs: BlobStore;
  readonly keys: KeyStore;
  readonly scoped?: ScopedCloudCustody | undefined;
  readonly admit: () => void;
}
async function digest(stream: Readable, signal: AbortSignal): Promise<Claim> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of addAbortSignal(signal, stream)) {
    signal.throwIfAborted();
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    bytes += value.length;
    hash.update(value);
  }
  return { sha256: hash.digest('hex'), bytes };
}

/** Unpublished local originals need a local ciphertext claim, never a pretend
 * remote binding. This is used only by the local-apply compiler. */
export async function localScopedCiphertexts(
  options: Options,
  target: CloudCatalog,
  objects: CloudBundle['objects'],
  signal: AbortSignal,
): Promise<ReadonlyMap<string, Claim>> {
  const result = new Map<string, Claim>();
  const photos = new PhotosRepository(options.db);
  const byId = new Map(target.photos.map((photo) => [photo.id, photo]));
  for (const entry of target.scopedMetadata ?? []) {
    signal.throwIfAborted();
    options.admit();
    if (
      entry.kind !== 'item' ||
      entry.blobRef === null ||
      byId.get(entry.objectId)?.coverage === 'excluded' ||
      photos.scopedOriginalRef(entry.objectId) !== entry.blobRef
    )
      continue;
    const path = `blobs/${entry.blobRef.slice(0, 2)}/${entry.blobRef}`;
    if (objects[path] !== undefined) continue;
    if (options.blobs.hasOriginal(entry.blobRef, entry.objectId))
      result.set(entry.blobRef, await digest(options.blobs.getEncryptedStream(entry.blobRef, entry.objectId), signal));
    else if (options.scoped?.originals.has(entry.blobRef))
      result.set(entry.blobRef, await options.scoped.originals.ciphertextInfo(entry.blobRef, signal));
  }
  signal.throwIfAborted();
  options.admit();
  return result;
}

/** Stage SHA-bound ciphertext before SQL. Missing keys do not discard it;
 * only authenticated metadata and original custody may later project/play. */
export async function prepareScopedCloudApply(
  options: Options & {
    readonly previous: CloudCatalog;
    readonly target: CloudCatalog;
    readonly manifest: CloudBackupManifest;
    readonly local: ReadonlyMap<string, Local>;
    readonly objects: CloudBundle['objects'];
    readonly read: (path: string) => Promise<Readable>;
  },
  signal: AbortSignal,
) {
  const { manifest, scoped, blobs, keys, db } = options;
  const entries = 'scopedMetadata' in manifest ? manifest.scopedMetadata : [];
  const prior = new Map(
    (options.previous.scopedMetadata ?? []).map((entry) => [JSON.stringify([entry.kind, entry.objectId]), canonicalJson(entry)]),
  );
  const changed = (options.target.scopedMetadata ?? []).filter(
    (entry) => prior.get(JSON.stringify([entry.kind, entry.objectId])) !== canonicalJson(entry),
  );
  const changedIds = new Set(changed.map((entry) => JSON.stringify([entry.kind, entry.objectId])));
  const priorPhotos = new Map(options.previous.photos.map((photo) => [photo.id, canonicalJson(photo)]));
  const nextPhotos = new Map(options.target.photos.map((photo) => [photo.id, canonicalJson(photo)]));
  for (const entry of options.target.scopedMetadata ?? [])
    if (entry.kind === 'item' && priorPhotos.get(entry.objectId) !== nextPhotos.get(entry.objectId))
      changedIds.add(JSON.stringify(['item', entry.objectId]));
  const targetSpaces = new Set(entries.filter((entry) => entry.kind === 'space').map((entry) => entry.objectId));
  const removedSpaces = (options.previous.scopedMetadata ?? []).filter(
    (entry) => entry.kind === 'space' && !targetSpaces.has(entry.objectId),
  );
  const changedSpaces = new Set(changed.filter((entry) => entry.kind === 'space').map((entry) => entry.objectId));
  const affected = new Set(changed.filter((entry) => entry.kind === 'item').map((entry) => entry.objectId));
  const scopeIds = new Set(
    [...entries, ...(options.previous.scopedMetadata ?? [])].filter((entry) => entry.kind === 'item').map((entry) => entry.objectId),
  );
  for (const entry of options.target.scopedMetadata ?? [])
    if (entry.kind === 'item' && entry.spaceId !== null && changedSpaces.has(entry.spaceId)) affected.add(entry.objectId);
  if (scopeIds.size + entries.length > 0 && scoped === undefined) throw new Error('Scoped cloud custody is unavailable.');
  const verified = new Map<string, { ownerId: string; keyId: number }>();
  const registry = new ScopedMetadataRepository(db);
  const byPhoto = new Map(manifest.photos.map((photo) => [photo.id, photo]));
  const stagedClaims = new Map<string, Claim>();
  const refreshKeys = new Set<number>();
  const publications: Array<() => void> = [];
  for (const entry of entries) {
    signal.throwIfAborted();
    options.admit();
    if (!changedIds.has(JSON.stringify([entry.kind, entry.objectId]))) continue;
    refreshKeys.add(entry.keyId);
    const held = keys.resolver()(entry.keyId);
    const document =
      held === undefined
        ? undefined
        : await openScopedMetadata(
            keys.resolver(),
            {
              libraryId: manifest.libraryId,
              kind: entry.kind,
              objectId: entry.objectId,
            },
            Buffer.from(entry.sealedMetadata, 'base64'),
          );
    if (document !== undefined && entry.kind === 'space') z.record(z.string(), z.json()).parse(document);
    const row = {
      kind: entry.kind,
      objectId: entry.objectId,
      keyId: entry.keyId,
      blobRef: entry.blobRef,
      sealed: Buffer.from(entry.sealedMetadata, 'base64'),
    };
    const previous = registry.get(entry.kind, entry.objectId);
    if (previous !== undefined && previous.blobRef !== entry.blobRef)
      throw new Error('Scoped original replacement requires recovery review.');
    publications.push(() => (previous === undefined ? registry.put(row) : registry.replaceAuthenticated(row, previous)));
    if (entry.kind !== 'item') continue;
    const photo = byPhoto.get(entry.objectId);
    if (photo === undefined || entry.blobRef === null || scoped === undefined)
      throw new Error('Scoped cloud item has no original identity.');
    refreshKeys.add(photo.keyId);
    const ref = entry.blobRef,
      path = `blobs/${ref.slice(0, 2)}/${ref}`;
    const local = options.local.get(photo.id);
    if (local !== undefined && (local.hash !== ref || local.keyId !== photo.keyId))
      throw new Error('Scoped cloud original custody changed.');
    const excluded = 'coverage' in photo && photo.coverage === 'excluded';
    if (local?.status === 'offloaded' && !excluded) continue;
    if (excluded && local === undefined) continue;
    const binding = options.objects[path];
    const claim = entry.ciphertext ?? binding;
    const active = blobs.hasOriginal(ref, photo.id);
    if (active) {
      const actual = await digest(blobs.getEncryptedStream(ref, photo.id), signal);
      if (claim !== undefined && claim !== null && (claim.sha256 !== actual.sha256 || claim.bytes !== actual.bytes))
        throw new Error('Repair the scoped local original before accepting cloud changes.');
      stagedClaims.set(ref, actual);
    } else {
      if (claim === undefined || claim === null) throw new Error('Scoped cloud original has no retained ciphertext claim.');
      if (!(await scoped.originals.verify(ref, claim, signal)))
        await scoped.originals.restore(ref, addAbortSignal(signal, await options.read(path)), claim, signal);
      stagedClaims.set(ref, { sha256: claim.sha256, bytes: claim.bytes });
    }
    if (document !== undefined && keys.hasKey(photo.keyId)) {
      const facts = z
        .object({
          id: z.literal(photo.id),
          contentHash: z.string().regex(/^[a-f0-9]{64}$/u),
          derivativeKey: z.literal(ref),
          assetOwnerId: z.null().optional(),
          variantSourceId: z.null().optional(),
        })
        .parse(document);
      const hash = createHash('sha256');
      await pipeline(
        active ? blobs.getEncryptedStream(ref, photo.id) : scoped.originals.encryptedStream(ref, signal),
        createDecryptStream(keyResolverForId(keys.resolver(), photo.keyId), { photoId: photo.id }),
        hash,
        { signal },
      );
      if (hash.digest('hex') !== facts.contentHash) throw new Error('Scoped cloud original does not match its sealed metadata.');
    }
    signal.throwIfAborted();
    options.admit();
    verified.set(ref, { ownerId: photo.id, keyId: photo.keyId });
  }
  // Removed offloaded items must retain their encrypted original locally before
  // a remote deletion can advance this device's retention frontier.
  for (const entry of options.previous.scopedMetadata ?? []) {
    if (entry.kind !== 'item' || byPhoto.has(entry.objectId) || entry.blobRef === null || scoped === undefined) continue;
    const local = options.local.get(entry.objectId);
    if (local?.status !== 'offloaded') continue;
    const path = `blobs/${entry.blobRef.slice(0, 2)}/${entry.blobRef}`,
      claim = options.objects[path];
    if (claim === undefined) throw new Error('Retrieve the scoped original before accepting a cloud deletion.');
    if (!(await scoped.originals.verify(entry.blobRef, claim, signal)))
      await scoped.originals.restore(entry.blobRef, addAbortSignal(signal, await options.read(path)), claim, signal);
    verified.set(entry.blobRef, { ownerId: entry.objectId, keyId: local.keyId });
    refreshKeys.add(local.keyId);
  }
  signal.throwIfAborted();
  options.admit();
  return {
    scopeIds,
    verified,
    affected: [...affected],
    hasLocal: (ref: string, id?: string): boolean => (id !== undefined && verified.get(ref)?.ownerId === id) || blobs.hasOriginal(ref, id),
    beforePhotos: () => {
      for (const entry of removedSpaces) {
        run(db, "DELETE FROM temp.scoped_metadata_cache WHERE kind = 'space' AND object_id = ?", entry.objectId);
        // Linked retained items keep their containing-space custody. The FK
        // refuses deletion until the existing item-removal ceremony settles it.
        run(db, "DELETE FROM scoped_metadata WHERE kind = 'space' AND object_id = ?", entry.objectId);
      }
      for (const publish of publications) publish();
    },
    afterPhotos: () => {
      for (const entry of entries) {
        if (entry.kind !== 'item' || !changedIds.has(JSON.stringify([entry.kind, entry.objectId]))) continue;
        run(db, 'DELETE FROM scoped_item_spaces WHERE photo_id = ?', entry.objectId);
        if (entry.spaceId !== null) registry.assignSpace(entry.objectId, entry.spaceId);
        const claim = entry.blobRef === null ? undefined : stagedClaims.get(entry.blobRef);
        if (entry.blobRef !== null && claim !== undefined)
          registry.recordVerifiedBlob(entry.objectId, entry.blobRef, claim.sha256, claim.bytes);
      }
    },
    committed: async () => {
      signal.throwIfAborted();
      options.admit();
      if (refreshKeys.size > 0) await scoped?.refresh([...refreshKeys]);
      signal.throwIfAborted();
      options.admit();
    },
  };
}
