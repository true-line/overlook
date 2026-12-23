import type Database from 'better-sqlite3-multiple-ciphers';

import { CustodyAuthorityRepository } from '../backup/custody-authority-repository.js';
import { createManifestDebtStore } from '../backup/manifest-debt.js';
import { SyncLedger } from '../backup/sync-ledger.js';
import type { WrappedKeyRecord } from '../crypto/keystore.js';
import { SidecarRepository } from '../db/sidecar-repository.js';
import { queryAll, queryGet, run, runNamed } from '../db/sql.js';
import { assetOwnerOf } from '../../shared/library/asset-owner.js';
import type { CloneOriginal } from './clone-originals.js';
import { snapshotProtectedClone } from './clone-protected.js';

export class CloneCatalogError extends Error {
  override readonly name = 'CloneCatalogError';
}

// Clone state is an allowlist. Source key records, provider claims, pending
// operations and caches must never be imported by copying the SQLCipher file.
const CATALOG_TABLES = [
  'photos',
  'collections',
  'collection_photos',
  'collection_tags',
  'collection_tag_links',
  'boards',
  'edit_revisions',
  'photo_provenance',
  'variant_families',
  'disclosure_overrides',
] as const;

type CatalogTable = (typeof CATALOG_TABLES)[number] | 'gallery_policy' | 'disclosure_policy' | 'photo_sidecars';
type CatalogValue = string | number | bigint | Buffer | null;
type CatalogRow = Record<string, CatalogValue>;

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function copyTable(source: Database.Database, clone: Database.Database, table: CatalogTable, overrides: CatalogRow = {}): void {
  const tableInfo = `PRAGMA table_info(${identifier(table)})`;
  const names = queryAll<{ name: string }>(clone, tableInfo).map(({ name }) => name);
  const sourceNames = new Set(queryAll<{ name: string }>(source, tableInfo).map(({ name }) => name));
  if (sourceNames.size !== names.length || !names.every((name) => sourceNames.has(name))) {
    throw new CloneCatalogError(`Source catalog schema does not match the destination for ${table}.`);
  }
  const columns = names.map(identifier);
  const target = `INSERT INTO ${identifier(table)} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
  const select = source.prepare<[], CatalogRow>(`SELECT ${columns.join(', ')} FROM ${identifier(table)}`);
  const insert = clone.prepare(target);
  for (const row of select.iterate()) {
    const values = { ...row, ...overrides };
    insert.run(...names.map((name) => values[name]));
  }
}

/** Only the ordinary snapshot has a destination custody implementation here.
 * Refuse the entire snapshot when it contains another custody domain. */
export function assertCloneCatalog(source: Database.Database, protectedAllowed = false): void {
  const guarded = queryGet<{ present: number }>(
    source,
    `SELECT (NOT @protectedAllowed AND (
           EXISTS (SELECT 1 FROM protected_album_records)
           OR EXISTS (SELECT 1 FROM protected_photo_records)
           OR EXISTS (SELECT 1 FROM protected_remote_objects)))
         OR EXISTS (SELECT 1 FROM protected_album_records WHERE migration_state <> 'active')
         OR EXISTS (SELECT 1 FROM protected_photo_migrations)
         OR EXISTS (SELECT 1 FROM scoped_metadata)
         OR EXISTS (SELECT 1 FROM scoped_item_spaces)
         OR EXISTS (SELECT 1 FROM interop_records)
         OR EXISTS (SELECT 1 FROM interop_albums) AS present`,
    { protectedAllowed: Number(protectedAllowed) },
  );
  if (guarded?.present !== 0) throw new CloneCatalogError('The source has custody that this clone staging path cannot transfer.');
}

interface ClonePhotoRow {
  readonly id: string;
  readonly assetOwnerId: string | null;
  readonly contentHash: string;
  readonly bytes: number;
}

export function cloneOriginals(source: Database.Database): readonly CloneOriginal[] {
  const ledger = new SyncLedger(source);
  const authorities = new CustodyAuthorityRepository(source);
  return queryAll<ClonePhotoRow>(
    source,
    'SELECT id, asset_owner_id AS assetOwnerId, content_hash AS contentHash, bytes FROM photos ORDER BY id',
  ).map((photo) => ({
    photoId: photo.id,
    ownerId: assetOwnerOf(photo),
    contentHash: photo.contentHash,
    bytes: photo.bytes,
    authority: ledger.requiresRemoteCustody(photo.id) ? authorities.forPhoto(photo.id) : undefined,
  }));
}

function copyCoverage(source: Database.Database, clone: Database.Database): void {
  const coverage = source.prepare<
    [],
    { id: string; coverage: string | null; origin: string | null; since: string | null }
  >(`SELECT p.id, l.coverage, l.coverage_origin AS origin, l.coverage_since AS since
        FROM photos p LEFT JOIN sync_ledger l ON l.photo_id = p.id`);
  for (const row of coverage.iterate()) {
    const included = row.coverage === 'included' || row.coverage === null;
    runNamed(
      clone,
      `INSERT INTO sync_ledger (photo_id, status, dirty, coverage, coverage_origin, coverage_since)
       VALUES (@id, 'local', @dirty, @coverage, @origin, @since)`,
      {
        id: row.id,
        coverage: included ? 'included' : 'excluded',
        dirty: included ? 1 : 0,
        origin: included ? null : row.origin,
        since: included ? null : row.since,
      },
    );
  }
}

export function stageCloneCatalog(source: Database.Database, clone: Database.Database, key: WrappedKeyRecord, protectedLibraryId?: string) {
  return source.transaction(() => {
    assertCloneCatalog(source, protectedLibraryId !== undefined);
    const protectedAlbums = protectedLibraryId === undefined ? [] : snapshotProtectedClone(source, protectedLibraryId);
    const originals = cloneOriginals(source);
    const sidecars = new SidecarRepository(source).allRows();
    clone.transaction(() => {
      clone.pragma('defer_foreign_keys = ON');
      runNamed(
        clone,
        `INSERT INTO keys (id, wrapped_key, created_at, key_ref, version, kind, origin)
         VALUES (@id, @wrappedKey, @createdAt, @keyRef, @version, 'library', 'local')`,
        { ...key, keyRef: key.keyRef ?? null, version: key.version ?? 1 },
      );
      for (const table of CATALOG_TABLES) {
        copyTable(
          source,
          clone,
          table,
          table === 'photos'
            ? {
                key_id: key.id,
                original_failure: null,
                local_custody_failure: null,
                local_custody_fingerprint: null,
                local_custody_verified_at: null,
                preview_failure: null,
                preview_repair_pending: 0,
                preview_missing: 0,
              }
            : {},
        );
      }
      run(
        clone,
        `UPDATE photos SET preview_repair_pending = 1, preview_missing = 1
           WHERE file_kind IN ('jpeg', 'png', 'raw', 'heic', 'gif', 'webp')`,
      );
      copyTable(source, clone, 'photo_sidecars', { key_id: key.id });
      run(clone, 'DELETE FROM gallery_policy');
      run(clone, 'DELETE FROM disclosure_policy');
      copyTable(source, clone, 'gallery_policy');
      copyTable(source, clone, 'disclosure_policy');
      copyCoverage(source, clone);
      createManifestDebtStore(clone, () => new Date()).save(true);
    })();
    return { originals, sidecars, protectedAlbums };
  })();
}
