import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { CloudBackupManifest } from './cloud-manifest.js';
import { isExcludedManifestPhoto } from './backup-manifest-coverage.js';
import { queryAll, queryGet, run, runNamed } from '../db/sql.js';
import type { SyncStatus } from '../../shared/library/types.js';

interface LocalPhoto {
  readonly id: string;
  readonly hash: string;
  readonly owner: string | null;
  readonly keyId: number;
  readonly derivative: string;
  readonly status: SyncStatus;
}

/** Metadata apply never rewrites a valid local original or borrows a foreign
 * envelope owner for it. The caller owns the enclosing catalog transaction. */
export function applyCloudPhotos(options: {
  readonly db: BetterSqlite3.Database;
  readonly manifest: CloudBackupManifest;
  readonly hasLocalOriginal: (hash: string, photoId?: string) => boolean;
  readonly authorityId: number;
  /** Verified encrypted custody; scoped objects stay locked until key authentication. */
  readonly verifiedLocal?: ReadonlyMap<string, { readonly ownerId: string; readonly keyId: number }>;
  readonly now: string;
  readonly changes: { readonly updated: ReadonlySet<string>; readonly removed: ReadonlySet<string> };
}): void {
  const { db, manifest } = options;
  if (queryGet<{ state: string }>(db, 'SELECT state FROM custody_authorities WHERE id = ?', options.authorityId)?.state !== 'bound')
    throw new Error('Cloud custody authority is not bound.');
  const scopedItems = new Set(
    'scopedMetadata' in manifest ? manifest.scopedMetadata.filter((entry) => entry.kind === 'item').map((entry) => entry.objectId) : [],
  );
  const desired = manifest.photos.filter((photo) => options.changes.updated.has(photo.id));
  if (desired.length !== options.changes.updated.size) throw new Error('Cloud photo delta contains an unknown identity.');
  const rows = queryAll<LocalPhoto>(
    db,
    `SELECT p.id, p.content_hash AS hash, p.asset_owner_id AS owner,
    p.key_id AS keyId, p.derivative_key AS derivative, l.status FROM main.ordinary_visible_photos p JOIN sync_ledger l ON l.photo_id = p.id
    WHERE p.content_hash IN (SELECT value FROM json_each(@hashes)) OR p.id IN (SELECT value FROM json_each(@updated)) OR p.id IN (SELECT value FROM json_each(@removed)) ORDER BY p.id`,
    {
      hashes: JSON.stringify([...new Set(desired.map((photo) => photo.contentHash))]),
      updated: JSON.stringify([...options.changes.updated]),
      removed: JSON.stringify([...options.changes.removed]),
    },
  );
  const local = new Map(rows.map((row) => [row.id, row]));
  const custody = new Map<string, LocalPhoto>();
  for (const row of rows)
    if (row.status !== 'offloaded' && !custody.has(row.hash) && options.hasLocalOriginal(row.hash, row.id)) custody.set(row.hash, row);
  const targets = new Set(manifest.photos.map((photo) => photo.id));
  for (const row of rows)
    if (options.changes.removed.has(row.id) && !targets.has(row.id)) {
      if (row.status === 'offloaded') {
        if (!options.verifiedLocal?.has(row.hash) || !options.hasLocalOriginal(row.hash, row.id))
          throw new Error('Retrieve the original before accepting a cloud deletion.');
        run(db, "UPDATE sync_ledger SET status = 'local', custody_authority_id = NULL, dirty = 1 WHERE photo_id = ?", row.id);
      }
      run(db, 'UPDATE photos SET deleted_at = COALESCE(deleted_at, ?) WHERE id = ?', options.now, row.id);
    }
  for (const photo of desired) {
    const previous = local.get(photo.id);
    if (previous !== undefined && previous.hash !== photo.contentHash)
      throw new Error('Original replacement requires the existing recovery ceremony.');
    const source = custody.get(photo.contentHash);
    const verified = options.verifiedLocal?.get(photo.contentHash);
    const excluded = isExcludedManifestPhoto(photo);
    if (excluded && previous?.status === 'offloaded' && source === undefined && verified === undefined)
      throw new Error('Retrieve the local-only original before accepting this cloud exclusion.');
    const keyId = source?.keyId ?? verified?.keyId ?? photo.keyId;
    const owner = source === undefined ? (verified?.ownerId ?? photo.assetOwnerId ?? photo.id) : (source.owner ?? source.id);
    const importedKeywords = photo.importedKeywords ?? [];
    const userTags = photo.userTags ?? [];
    const suppressed = new Set((photo.suppressedKeywords ?? []).map((value) => value.toLowerCase()));
    const values = {
      id: photo.id,
      file_name: photo.fileName,
      file_kind: photo.fileKind,
      width: photo.width,
      height: photo.height,
      bytes: photo.bytes,
      content_hash: photo.contentHash,
      camera: photo.camera,
      lens: photo.lens,
      iso: photo.iso,
      aperture: photo.aperture,
      shutter: photo.shutter,
      focal_length: photo.focalLength,
      taken_at: photo.takenAt,
      gps_lat: photo.gpsLat,
      gps_lon: photo.gpsLon,
      place: photo.place,
      imported_at: photo.importedAt,
      import_source: photo.importSource,
      favorite: photo.favorite ? 1 : 0,
      is_original: photo.isOriginal === true ? 1 : 0,
      key_id: keyId,
      deleted_at: photo.deletedAt,
      media_info: photo.mediaInfo == null ? null : JSON.stringify(photo.mediaInfo),
      user_title: photo.title ?? null,
      user_description: photo.description ?? null,
      imported_keywords: JSON.stringify(importedKeywords),
      user_tags: JSON.stringify(userTags),
      suppressed_keywords: JSON.stringify(photo.suppressedKeywords ?? []),
      metadata_tags_search: [...importedKeywords, ...userTags].filter((tag) => !suppressed.has(tag.toLowerCase())).join(' '),
      metadata_version: 1,
      derivative_key: previous?.derivative ?? photo.derivativeKey ?? photo.contentHash,
      variant_source_id: photo.variantSourceId ?? null,
      asset_owner_id: scopedItems.has(photo.id) ? null : owner,
      original_failure: excluded && source === undefined && verified === undefined ? 'missing-original' : null,
      restored_exclusion_at: excluded && source === undefined && verified === undefined ? options.now : null,
      preview_repair_pending: previous === undefined ? 1 : 0,
      preview_missing: previous === undefined ? 1 : 0,
    };
    const columns = Object.keys(values);
    const preserve = new Set([
      'id',
      'content_hash',
      'metadata_version',
      'original_failure',
      'restored_exclusion_at',
      'preview_repair_pending',
      'preview_missing',
    ]);
    runNamed(
      db,
      `INSERT INTO photos (${columns.join(', ')}) VALUES (${columns.map((column) => `@${column}`).join(', ')})
      ON CONFLICT(id) DO UPDATE SET ${columns
        .filter((column) => !preserve.has(column))
        .map((column) => `${column} = excluded.${column}`)
        .join(', ')}, metadata_version = photos.metadata_version + ${scopedItems.has(photo.id) ? '0' : '1'}`,
      values,
    );
    if (previous === undefined) {
      const status = source !== undefined || verified !== undefined ? 'local' : excluded ? 'error' : 'offloaded';
      run(
        db,
        `INSERT INTO sync_ledger (photo_id, status, last_backup_at, dirty, coverage, coverage_origin, coverage_since, custody_authority_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        photo.id,
        status,
        excluded ? null : manifest.generatedAt,
        (source !== undefined || verified !== undefined) && !excluded ? 1 : 0,
        excluded ? 'excluded' : 'included',
        excluded ? 'user' : null,
        excluded ? options.now : null,
        status === 'offloaded' ? options.authorityId : null,
      );
    } else {
      if (previous.keyId !== keyId)
        run(db, 'INSERT OR IGNORE INTO retained_photo_keys (photo_id, key_id) VALUES (?, ?)', photo.id, previous.keyId);
      if (excluded)
        run(
          db,
          `UPDATE sync_ledger SET coverage = 'excluded', coverage_origin = 'user', coverage_since = ?, dirty = 0,
        status = CASE WHEN status = 'offloaded' THEN 'local' ELSE status END, custody_authority_id = NULL WHERE photo_id = ?`,
          options.now,
          photo.id,
        );
      else
        run(
          db,
          `UPDATE sync_ledger SET coverage = 'included', coverage_origin = NULL, coverage_since = NULL,
        dirty = CASE WHEN status = 'offloaded' THEN dirty ELSE 1 END WHERE photo_id = ?`,
          photo.id,
        );
    }
  }
}
