import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { queryAll, queryGet, run, runNamed } from './sql.js';
import { PHOTO_KEY_PRESENT_SQL } from './retained-photo-keys.js';
import type { KeyKind, KeyOrigin } from '../../shared/keyring/types.js';

// The keyring registry (#517, ADR-0032 §2): non-secret facts about every key
// the library references. Presence is a per-device fact reconciled from the
// KeyStore at every open, import and removal; the rows themselves survive a
// key's removal because photos and sidecars keep naming the key id.

export interface KeyringRow {
  readonly id: number;
  readonly keyRef: string;
  readonly version: number;
  readonly kind: KeyKind;
  readonly origin: KeyOrigin;
  readonly label: string | null;
  readonly fingerprint: string | null;
  readonly createdAt: string;
  /** The write key: retired_at IS NULL and material present. */
  readonly active: boolean;
  readonly present: boolean;
}

export interface KeyringUsage {
  readonly photos: number;
  readonly sidecars: number;
  readonly metadata: number;
  readonly bytes: number;
}

export interface KeyringRegistration {
  readonly id: number;
  readonly keyRef: string;
  readonly version: number;
  readonly kind: KeyKind;
  readonly origin: KeyOrigin;
  readonly fingerprint: string | null;
  readonly createdAt: string;
  /** Null for the write key; the first retirement timestamp is kept. */
  readonly retiredAt: string | null;
  readonly present: boolean;
}

interface RawRow {
  id: number;
  key_ref: string;
  version: number;
  kind: KeyKind;
  origin: KeyOrigin;
  label: string | null;
  fingerprint: string | null;
  created_at: string;
  retired_at: string | null;
  material_present: number;
}

const COLUMNS = `id, key_ref, version, kind, origin, label, fingerprint, created_at, retired_at, material_present FROM keys`;

function toRow(row: RawRow): KeyringRow {
  return {
    id: row.id,
    keyRef: row.key_ref,
    version: row.version,
    kind: row.kind,
    origin: row.origin,
    label: row.label,
    fingerprint: row.fingerprint,
    createdAt: row.created_at,
    active: row.retired_at === null && row.material_present === 1,
    present: row.material_present === 1,
  };
}

export class KeyringRepository {
  constructor(private readonly db: BetterSqlite3.Database) {}

  list(): readonly KeyringRow[] {
    return queryAll<RawRow>(this.db, `SELECT ${COLUMNS} ORDER BY id`).map(toRow);
  }

  get(id: number): KeyringRow | undefined {
    const row = queryGet<RawRow>(this.db, `SELECT ${COLUMNS} WHERE id = ?`, id);
    return row === undefined ? undefined : toRow(row);
  }

  /** The row an exported key file names — its (key_ref, version) pair. */
  byRef(keyRef: string, version: number): KeyringRow | undefined {
    const row = queryGet<RawRow>(this.db, `SELECT ${COLUMNS} WHERE key_ref = ? AND version = ?`, keyRef, version);
    return row === undefined ? undefined : toRow(row);
  }

  /** Everything sealed under the key, Trash included: removal strands all of it. */
  usage(id: number): KeyringUsage {
    const photos = queryGet<{ count: number; bytes: number | null }>(
      this.db,
      `SELECT count(*) AS count, sum(bytes) AS bytes FROM photos p WHERE key_id = @id
       OR EXISTS (SELECT 1 FROM retained_photo_keys r WHERE r.photo_id = p.id AND r.key_id = @id)
       OR EXISTS (SELECT 1 FROM scoped_metadata s WHERE s.kind = 'item' AND s.object_id = p.id AND s.key_id = @id)
       OR EXISTS (SELECT 1 FROM scoped_item_spaces link JOIN scoped_metadata s
         ON s.kind = 'space' AND s.object_id = link.space_id WHERE link.photo_id = p.id AND s.key_id = @id)`,
      { id },
    );
    const sidecars = queryGet<{ count: number; bytes: number | null }>(
      this.db,
      `SELECT count(*) AS count, sum(bytes) AS bytes FROM photo_sidecars WHERE key_id = ?`,
      id,
    );
    const metadata = queryGet<{ count: number; bytes: number | null }>(
      this.db,
      'SELECT count(*) AS count, sum(length(sealed)) AS bytes FROM scoped_metadata WHERE key_id = ?',
      id,
    );
    return {
      photos: photos?.count ?? 0,
      sidecars: sidecars?.count ?? 0,
      metadata: metadata?.count ?? 0,
      bytes: (photos?.bytes ?? 0) + (sidecars?.bytes ?? 0) + (metadata?.bytes ?? 0),
    };
  }

  /** Photo ids whose original or a sidecar is sealed under the key. */
  photoIds(id: number): readonly string[] {
    return queryAll<{ id: string }>(
      this.db,
      `SELECT id FROM photos WHERE key_id = @id
       UNION SELECT photo_id AS id FROM retained_photo_keys WHERE key_id = @id
       UNION SELECT photo_id AS id FROM photo_sidecars WHERE key_id = @id
       UNION SELECT s.object_id AS id FROM scoped_metadata s JOIN photos p ON p.id = s.object_id
         WHERE s.kind = 'item' AND s.key_id = @id
       UNION SELECT link.photo_id AS id FROM scoped_item_spaces link JOIN scoped_metadata s
         ON s.kind = 'space' AND s.object_id = link.space_id WHERE s.key_id = @id
       ORDER BY id`,
      { id },
    ).map((row) => row.id);
  }

  /** Metadata with no photo row still represents an object that will lock. */
  standaloneMetadataCount(id: number): number {
    return (
      queryGet<{ count: number }>(
        this.db,
        `SELECT count(*) AS count FROM scoped_metadata s WHERE s.key_id = ?
       AND (s.kind = 'space' OR NOT EXISTS (SELECT 1 FROM photos p WHERE p.id = s.object_id))`,
        id,
      )?.count ?? 0
    );
  }

  wasRemoved(id: number): boolean {
    return queryGet(this.db, 'SELECT 1 FROM key_custody_removals WHERE key_id = ?', id) !== undefined;
  }

  markRemoved(id: number): void {
    run(this.db, 'INSERT OR IGNORE INTO key_custody_removals (key_id) VALUES (?)', id);
  }

  clearRemoval(id: number): void {
    run(this.db, 'DELETE FROM key_custody_removals WHERE key_id = ?', id);
  }

  /** Count usable objects, not merely rows naming one of several required keys. */
  availableObjectCount(id: number): number {
    const photos =
      queryGet<{ count: number }>(
        this.db,
        `SELECT count(*) AS count FROM ordinary_visible_photos p LEFT JOIN keys k ON k.id = p.key_id
       WHERE (${PHOTO_KEY_PRESENT_SQL}) = 1 AND p.id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(this.photoIds(id)),
      )?.count ?? 0;
    const metadata =
      queryGet<{ count: number }>(
        this.db,
        `SELECT count(*) AS count FROM scoped_metadata s JOIN keys k ON k.id = s.key_id
       JOIN temp.scoped_metadata_cache c ON c.kind = s.kind AND c.object_id = s.object_id
       WHERE s.key_id = ? AND k.material_present = 1 AND (s.kind = 'space'
         OR NOT EXISTS (SELECT 1 FROM photos p WHERE p.id = s.object_id))`,
        id,
      )?.count ?? 0;
    return photos + metadata;
  }

  lockedIds(): readonly number[] {
    return queryAll<{ id: number }>(this.db, `SELECT id FROM keys WHERE material_present = 0 ORDER BY id`).map((row) => row.id);
  }

  /** Upserts registry facts from custody. The label is user-owned and never
   * overwritten here; a stored fingerprint survives a key's absence. */
  register(entries: readonly KeyringRegistration[]): void {
    this.db.transaction(() => {
      for (const entry of entries) {
        runNamed(
          this.db,
          `INSERT INTO keys (id, wrapped_key, created_at, retired_at, kind, key_ref, version, fingerprint, origin, material_present)
           VALUES (@id, 'keystore-managed', @createdAt, @retiredAt, @kind, @keyRef, @version, @fingerprint, @origin, @present)
           ON CONFLICT (id) DO UPDATE SET
             retired_at = CASE WHEN excluded.retired_at IS NULL THEN NULL ELSE COALESCE(keys.retired_at, excluded.retired_at) END,
             kind = excluded.kind,
             key_ref = excluded.key_ref,
             version = excluded.version,
             fingerprint = COALESCE(excluded.fingerprint, keys.fingerprint),
             origin = excluded.origin,
             material_present = excluded.material_present`,
          { ...entry, present: entry.present ? 1 : 0 },
        );
      }
    })();
  }

  setPresent(id: number, present: boolean): void {
    run(this.db, `UPDATE keys SET material_present = ? WHERE id = ?`, present ? 1 : 0, id);
  }

  /** Marks every row the custody store no longer holds as absent. */
  markAbsentExcept(presentIds: readonly number[]): void {
    run(this.db, `UPDATE keys SET material_present = 0 WHERE id NOT IN (SELECT value FROM json_each(?))`, JSON.stringify(presentIds));
  }

  setLabel(id: number, label: string | null): void {
    run(this.db, `UPDATE keys SET label = ? WHERE id = ?`, label, id);
  }
}
