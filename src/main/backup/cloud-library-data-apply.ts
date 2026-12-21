import { restoreDisclosureConfiguration } from '../disclosure/disclosure-backup.js';
import { randomUUID } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { ActivityRepository } from '../activity/activity-repository.js';
import { setAlbumTags, refreshInheritedVisibility } from '../db/album-tree-repository.js';
import { refreshInAllPhotos, verifyInAllPhotos } from '../db/album-visibility-repository.js';
import { writeGalleryPolicy } from '../db/gallery-policy-repository.js';
import { ProvenanceRepository } from '../db/provenance-repository.js';
import { KeyringRepository } from '../db/keyring-repository.js';
import { queryGet, run, runNamed } from '../db/sql.js';
import { canonicalJson } from '../../shared/library/edit-revision.js';
import { hashEditRevision } from '../db/edit-revision-repository.js';
import { cloudCatalogSchema, projectCloudCatalog, type CloudCatalog } from './cloud-catalog.js';
import type { CloudBackupManifest } from './cloud-manifest.js';

type Table =
  'collections' | 'boards' | 'edit_revisions' | 'protected_album_records' | 'protected_photo_records' | 'protected_remote_objects';
interface Context {
  readonly db: BetterSqlite3.Database;
  readonly manifest: CloudBackupManifest;
  readonly previous: CloudCatalog;
  readonly target: CloudCatalog;
}
function upsert(db: BetterSqlite3.Database, table: Table, values: Record<string, unknown>, keys: readonly string[]): void {
  const columns = Object.keys(values);
  if (![table, ...columns, ...keys].every((value) => /^[a-z_]+$/u.test(value))) throw new Error('Invalid cloud projection column.');
  runNamed(
    db,
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((column) => `@${column}`).join(', ')})
    ON CONFLICT (${keys.join(', ')}) DO UPDATE SET ${columns
      .filter((column) => !keys.includes(column))
      .map((column) => `${column} = excluded.${column}`)
      .join(', ')}`,
    values,
  );
}
function delta<T>(before: readonly T[], after: readonly T[], identity: (value: T) => string): Set<string> {
  const known = new Map(before.map((value) => [identity(value), canonicalJson(value)]));
  return new Set(after.filter((value) => known.get(identity(value)) !== canonicalJson(value)).map(identity));
}

function applyCollections({ db, manifest, previous, target }: Context): void {
  const changed = new Set([
    ...delta(previous.albums, target.albums, (row) => row.id),
    ...delta(previous.folders, target.folders, (row) => row.id),
    ...delta(previous.smartAlbums, target.smartAlbums, (row) => row.id),
    ...delta(previous.albumTree, target.albumTree, (row) => row.albumId),
  ]);
  const priorOrder = new Map(previous.collectionOrder.map((id, index) => [id, index]));
  for (const [index, id] of target.collectionOrder.entries()) if (priorOrder.get(id) !== index) changed.add(id);
  const hidden = new Set(target.hiddenAlbumIds);
  const priorHidden = new Set(previous.hiddenAlbumIds);
  for (const id of [...priorHidden, ...hidden]) if (priorHidden.has(id) !== hidden.has(id)) changed.add(id);
  const priorAlbums = new Map(previous.albums.map((row) => [row.id, row]));
  const placements = new Map(manifest.albumTree.map((row) => [row.albumId, row]));
  const members = new Set<string>();
  for (const album of manifest.albums.filter((row) => changed.has(row.id))) {
    const placement = placements.get(album.id);
    upsert(
      db,
      'collections',
      {
        id: album.id,
        name: album.name,
        created_at: album.createdAt,
        position: album.position,
        kind: 'album',
        parent_id: placement?.parentId ?? null,
        inherits_visibility: placement?.inheritsVisibility === true ? 1 : 0,
        show_in_all_photos: hidden.has(album.id) ? 0 : 1,
        predicate: null,
      },
      ['id'],
    );
    for (const id of [...(priorAlbums.get(album.id)?.photoIds ?? []), ...album.photoIds]) members.add(id);
    run(db, 'DELETE FROM collection_photos WHERE album_id = ?', album.id);
    for (const [position, id] of album.photoIds.entries())
      run(db, 'INSERT INTO collection_photos (album_id, photo_id, position) VALUES (?, ?, ?)', album.id, id, position);
    setAlbumTags(db, album.id, placement?.tags ?? [], randomUUID);
  }
  for (const folder of manifest.folders.filter((row) => changed.has(row.id))) {
    upsert(
      db,
      'collections',
      {
        id: folder.id,
        name: folder.name,
        created_at: folder.createdAt,
        position: folder.position,
        kind: 'folder',
        parent_id: folder.parentId,
        inherits_visibility: 0,
        show_in_all_photos: folder.showInAllPhotos ? 1 : 0,
        predicate: null,
      },
      ['id'],
    );
    setAlbumTags(db, folder.id, folder.tags, randomUUID);
  }
  for (const album of manifest.smartAlbums.filter((row) => changed.has(row.id))) {
    upsert(
      db,
      'collections',
      {
        id: album.id,
        name: album.name,
        created_at: album.createdAt,
        position: album.position,
        kind: 'smart',
        parent_id: album.parentId,
        inherits_visibility: 0,
        show_in_all_photos: 1,
        predicate: JSON.stringify(album.predicate),
      },
      ['id'],
    );
    setAlbumTags(db, album.id, album.tags, randomUUID);
  }
  const ids = new Set([...manifest.albums, ...manifest.folders, ...manifest.smartAlbums].map((row) => row.id));
  for (const row of [...previous.albums, ...previous.folders, ...previous.smartAlbums])
    if (!ids.has(row.id)) {
      for (const id of priorAlbums.get(row.id)?.photoIds ?? []) members.add(id);
      run(db, 'DELETE FROM collections WHERE id = ?', row.id);
    }
  const visibilityChanged =
    canonicalJson([...priorHidden].sort()) !== canonicalJson([...hidden].sort()) ||
    canonicalJson(previous.folders.map((row) => [row.id, row.parentId, row.showInAllPhotos])) !==
      canonicalJson(target.folders.map((row) => [row.id, row.parentId, row.showInAllPhotos])) ||
    canonicalJson(previous.albumTree.map((row) => [row.albumId, row.parentId, row.inheritsVisibility])) !==
      canonicalJson(target.albumTree.map((row) => [row.albumId, row.parentId, row.inheritsVisibility]));
  if (visibilityChanged) {
    refreshInheritedVisibility(db);
    verifyInAllPhotos(db);
  } else refreshInAllPhotos(db, members);
  if (canonicalJson(previous.galleryPolicy) !== canonicalJson(target.galleryPolicy)) writeGalleryPolicy(db, manifest.galleryPolicy);
}

function applyHistory({ db, manifest, previous, target }: Context): void {
  const changed = delta(previous.editRevisions, target.editRevisions, (row) => row.id);
  const revisions = new Map(manifest.editRevisions.filter((row) => changed.has(row.id)).map((row) => [row.id, row]));
  const children = new Map<string, string[]>();
  const incoming = new Map([...revisions.keys()].map((id) => [id, 0]));
  for (const revision of revisions.values())
    if (revision.parentId !== null && revisions.has(revision.parentId)) {
      const items = children.get(revision.parentId) ?? [];
      items.push(revision.id);
      children.set(revision.parentId, items);
      incoming.set(revision.id, 1);
    }
  const ready = [...revisions.keys()].filter((id) => incoming.get(id) === 0);
  let written = 0;
  while (ready.length > 0) {
    const id = ready.pop();
    if (id === undefined) break;
    const revision = revisions.get(id);
    if (revision === undefined) throw new Error('Cloud revision disappeared.');
    const document = canonicalJson(revision.document);
    const existing = queryGet<{ document: string; photoId: string; parentId: string | null; createdAt: string }>(
      db,
      'SELECT document, photo_id AS photoId, parent_id AS parentId, created_at AS createdAt FROM edit_revisions WHERE id = ?',
      id,
    );
    if (
      existing !== undefined &&
      (existing.document !== document ||
        existing.photoId !== revision.photoId ||
        existing.parentId !== revision.parentId ||
        existing.createdAt !== revision.createdAt)
    )
      throw new Error('An immutable edit revision changed.');
    if (existing === undefined)
      upsert(
        db,
        'edit_revisions',
        {
          id,
          photo_id: revision.photoId,
          parent_id: revision.parentId,
          document,
          hash: hashEditRevision(document),
          created_at: revision.createdAt,
        },
        ['id'],
      );
    written += 1;
    for (const child of children.get(id) ?? []) {
      incoming.set(child, 0);
      ready.push(child);
    }
  }
  if (written !== revisions.size) throw new Error('Cloud revision history contains a cycle.');
  for (const photo of manifest.photos) {
    const head = target.editHeads[photo.id] ?? null;
    if ((previous.editHeads[photo.id] ?? null) !== head)
      run(db, 'UPDATE photos SET edit_head = ? WHERE id = ? AND edit_head IS NOT ?', head, photo.id, head);
  }
}

function applyOtherData({ db, manifest, previous, target }: Context): void {
  const provenance = delta(previous.provenance, target.provenance, (row) => row.photoId);
  new ProvenanceRepository(db).restore(manifest.provenance.filter((row) => provenance.has(row.photoId)));
  const changedFamilies = delta(previous.variantFamilies, target.variantFamilies, (row) => row.contentHash);
  for (const family of manifest.variantFamilies.filter((row) => changedFamilies.has(row.contentHash)))
    run(
      db,
      `INSERT INTO variant_families (content_hash, representative_id) VALUES (?, ?) ON CONFLICT(content_hash) DO UPDATE SET representative_id = excluded.representative_id`,
      family.contentHash,
      family.representativeId,
    );
  const families = new Set(target.variantFamilies.map((row) => row.contentHash));
  for (const family of previous.variantFamilies)
    if (!families.has(family.contentHash)) run(db, 'DELETE FROM variant_families WHERE content_hash = ?', family.contentHash);
  const sidecarId = (row: { readonly photoId: string; readonly hash: string }): string => JSON.stringify([row.photoId, row.hash]);
  const sidecars = new Set(target.sidecars.map(sidecarId));
  for (const row of previous.sidecars)
    if (!sidecars.has(sidecarId(row))) run(db, 'DELETE FROM photo_sidecars WHERE photo_id = ? AND content_hash = ?', row.photoId, row.hash);
  const changedSidecars = delta(previous.sidecars, target.sidecars, sidecarId);
  for (const row of manifest.sidecars.filter((value) => changedSidecars.has(sidecarId(value))))
    run(
      db,
      `INSERT INTO photo_sidecars (photo_id, owner_id, role, file_name, content_hash, bytes, key_id, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(photo_id,content_hash) DO UPDATE SET owner_id=excluded.owner_id,role=excluded.role,file_name=excluded.file_name,bytes=excluded.bytes,key_id=excluded.key_id`,
      row.photoId,
      row.ownerId,
      row.role,
      row.fileName,
      row.hash,
      row.bytes,
      row.keyId,
      manifest.generatedAt,
    );
  const boards = new Set(target.boards.map((row) => row.id));
  for (const row of previous.boards) if (!boards.has(row.id)) run(db, 'DELETE FROM boards WHERE id = ?', row.id);
  const changedBoards = delta(previous.boards, target.boards, (row) => row.id);
  for (const row of manifest.boards.filter((value) => changedBoards.has(value.id)))
    upsert(
      db,
      'boards',
      {
        id: row.id,
        title: row.title,
        notes: row.notes,
        board_width: row.size.width,
        board_height: row.size.height,
        background: row.background,
        placements: JSON.stringify(row.placements),
        position: row.position,
        created_at: row.createdAt,
      },
      ['id'],
    );
  const activity = new ActivityRepository(db);
  const events = new Set(previous.activity.map((row) => row.eventId));
  for (const { sequence: _sequence, schemaVersion: _schema, ...event } of manifest.activity.filter((row) => !events.has(row.eventId)))
    activity.append(event);
  const keyring = new KeyringRepository(db);
  const changedKeys = delta(previous.keyring, target.keyring, (row) => `${row.keyRef}:${String(row.version)}`);
  for (const key of manifest.keyring) if (changedKeys.has(`${key.keyRef}:${String(key.version)}`)) keyring.setLabel(key.keyId, key.label);
}

interface ProtectedApplyOptions {
  readonly revokeProtected: () => void;
  readonly protectedObjectLocal: (albumId: string, ref: string, kind: string) => boolean;
}
function applyProtected({ db, manifest, previous, target }: Context, options: ProtectedApplyOptions): void {
  const changedAlbums = delta(previous.protectedAlbums, target.protectedAlbums, (row) => row.id);
  const changedPhotos = delta(previous.protectedPhotos, target.protectedPhotos, (row) => row.id);
  if (
    changedAlbums.size > 0 ||
    changedPhotos.size > 0 ||
    previous.protectedAlbums.length !== target.protectedAlbums.length ||
    previous.protectedPhotos.length !== target.protectedPhotos.length
  )
    options.revokeProtected();
  const albums = new Set(target.protectedAlbums.map((row) => row.id));
  const photos = new Set(target.protectedPhotos.map((row) => row.id));
  for (const row of previous.protectedPhotos)
    if (!photos.has(row.id)) run(db, 'DELETE FROM protected_photo_records WHERE photo_id = ?', row.id);
  for (const row of previous.protectedAlbums)
    if (!albums.has(row.id)) run(db, 'DELETE FROM protected_album_records WHERE album_id = ?', row.id);
  for (const row of manifest.protectedAlbums.filter((value) => changedAlbums.has(value.id)))
    upsert(
      db,
      'protected_album_records',
      {
        album_id: row.id,
        record_version: 1,
        migration_state: 'active',
        credential_generation: row.credentialGeneration,
        metadata_generation: row.metadataGeneration,
        credential_record: Buffer.from(row.credentialRecord, 'base64'),
        sealed_metadata: Buffer.from(row.sealedMetadata, 'base64'),
        created_at: row.createdAt,
        updated_at: row.updatedAt,
        manifest_dirty: 1,
      },
      ['album_id'],
    );
  const priorPhotos = new Map(previous.protectedPhotos.map((row) => [row.id, row]));
  for (const row of manifest.protectedPhotos.filter((value) => changedPhotos.has(value.id))) {
    upsert(
      db,
      'protected_photo_records',
      {
        photo_id: row.id,
        album_id: row.albumId,
        record_version: 1,
        blob_ref: row.blobRef,
        sealed_metadata: Buffer.from(row.sealedMetadata, 'base64'),
        has_thumb: row.objects.some((object) => object.kind === 'thumb') ? 1 : 0,
        has_mid: row.objects.some((object) => object.kind === 'mid') ? 1 : 0,
        created_at: row.createdAt,
        updated_at: row.updatedAt,
        manifest_dirty: 1,
      },
      ['photo_id'],
    );
    const kinds = new Set(row.objects.map((object) => object.kind));
    for (const object of priorPhotos.get(row.id)?.objects ?? [])
      if (!kinds.has(object.kind)) run(db, 'DELETE FROM protected_remote_objects WHERE photo_id = ? AND kind = ?', row.id, object.kind);
    for (const object of row.objects)
      upsert(
        db,
        'protected_remote_objects',
        {
          photo_id: row.id,
          kind: object.kind,
          status: options.protectedObjectLocal(row.albumId, row.blobRef, object.kind) ? 'synced' : 'offloaded',
          dirty: 0,
          ciphertext_sha256: object.sha256,
          ciphertext_bytes: object.bytes,
          last_backup_at: manifest.generatedAt,
        },
        ['photo_id', 'kind'],
      );
  }
}

/** Catalog-only apply inside the reconciler transaction. The caller verifies
 * required ciphertext first. This function never deletes physical envelopes. */
export function applyCloudLibraryData(
  options: ProtectedApplyOptions & {
    readonly db: BetterSqlite3.Database;
    readonly manifest: CloudBackupManifest;
    readonly previous: CloudCatalog;
  },
): void {
  const context = { ...options, target: cloudCatalogSchema.parse(projectCloudCatalog(options.manifest)) };
  context.db.pragma('defer_foreign_keys = ON');
  applyCollections(context);
  applyHistory(context);
  applyOtherData(context);
  applyProtected(context, options);
  if ('disclosurePolicy' in options.manifest) restoreDisclosureConfiguration(options.db, options.manifest);
}
