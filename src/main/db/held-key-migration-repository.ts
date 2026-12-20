import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import { queryAll, queryGet, run } from './sql.js';
import { storedEnvelopeSchema, type StoredEnvelope } from '../blobs/stored-envelope.js';
import type { EnvelopeMigrationCatalog } from '../crypto/held-key-envelope-migration.js';

const CANDIDATE = `(p.key_id = @source OR EXISTS (SELECT 1 FROM retained_photo_keys r WHERE r.photo_id = p.id AND r.key_id = @source)
  OR EXISTS (SELECT 1 FROM photo_sidecars c WHERE c.photo_id = p.id AND c.key_id = @source))`;

/** No numbered schema change: the encrypted file journal owns transition state. */
export class HeldKeyMigrationRepository implements EnvelopeMigrationCatalog {
  constructor(private readonly db: BetterSqlite3.Database) {}

  assertOrdinary(source: number): void {
    const scoped = queryGet<{ found: number }>(
      this.db,
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'scoped_metadata'",
    );
    if (
      scoped !== undefined &&
      queryGet(
        this.db,
        `SELECT 1 FROM photos p JOIN scoped_metadata s
      ON s.kind = 'item' AND s.object_id = p.id WHERE ${CANDIDATE} LIMIT 1`,
        { source },
      ) !== undefined
    )
      throw new Error('scoped item custody requires its own migration');
    if (
      queryGet(
        this.db,
        `SELECT 1 FROM photos p WHERE ${CANDIDATE}
      AND NOT EXISTS (SELECT 1 FROM ordinary_visible_photos visible WHERE visible.id = p.id) LIMIT 1`,
        { source },
      ) !== undefined
    )
      throw new Error('a source owner is in a protected migration');
  }

  page(source: number, after: StoredEnvelope | null, limit = 32): readonly StoredEnvelope[] {
    const rows = queryAll<StoredEnvelope>(
      this.db,
      `WITH objects AS (
      SELECT 'original' AS kind, p.content_hash AS address, coalesce(p.asset_owner_id, p.id) AS ownerId FROM photos p WHERE ${CANDIDATE}
      UNION SELECT 'thumb', p.derivative_key, p.id FROM photos p WHERE ${CANDIDATE}
      UNION SELECT 'mid', p.derivative_key, p.id FROM photos p WHERE ${CANDIDATE}
      UNION SELECT 'sidecar', c.content_hash, coalesce(c.owner_id, c.photo_id) FROM photo_sidecars c
        WHERE c.key_id = @source
    ) SELECT kind, address, ownerId FROM objects
      WHERE (kind, address, ownerId) > (@kind, @address, @ownerId) ORDER BY kind, address, ownerId LIMIT @limit`,
      { source, kind: after?.kind ?? '', address: after?.address ?? '', ownerId: after?.ownerId ?? '', limit },
    );
    return rows.map((row) => storedEnvelopeSchema.parse(row));
  }

  private owners(object: StoredEnvelope): string {
    if (object.kind === 'original') return 'p.content_hash = @address AND coalesce(p.asset_owner_id, p.id) = @ownerId';
    if (object.kind === 'sidecar')
      return `EXISTS (SELECT 1 FROM photo_sidecars c WHERE c.photo_id = p.id
      AND c.content_hash = @address AND coalesce(c.owner_id, c.photo_id) = @ownerId)`;
    return 'p.derivative_key = @address AND p.id = @ownerId';
  }

  commit(object: StoredEnvelope, sourceId: number, targetId: number): void {
    const params = { ...object, source: sourceId, target: targetId };
    const owners = this.owners(object);
    this.db.transaction(() => {
      this.assertOrdinary(sourceId);
      const count = queryGet<{ n: number }>(this.db, `SELECT count(*) AS n FROM photos p WHERE ${owners}`, params)?.n ?? 0;
      if (count === 0) throw new Error('held-key physical envelope has no current owner');
      if (object.kind === 'original') {
        const conflict = queryGet(
          this.db,
          `SELECT 1 FROM photos p WHERE p.content_hash = @address
          AND (coalesce(p.asset_owner_id, p.id) <> @ownerId OR p.key_id NOT IN (@source, @target)) LIMIT 1`,
          params,
        );
        if (conflict !== undefined) throw new Error('shared original custody changed');
        run(
          this.db,
          `INSERT OR IGNORE INTO retained_photo_keys(photo_id, key_id)
          SELECT p.id, @source FROM photos p WHERE ${owners}`,
          params,
        );
        run(
          this.db,
          `UPDATE photos SET key_id = @target, local_custody_fingerprint = NULL,
          local_custody_verified_at = NULL, local_custody_failure = NULL WHERE id IN (SELECT p.id FROM photos p WHERE ${owners})`,
          params,
        );
      } else if (object.kind === 'sidecar') {
        if (
          queryGet(
            this.db,
            `SELECT 1 FROM photo_sidecars c WHERE c.content_hash = @address
          AND coalesce(c.owner_id, c.photo_id) = @ownerId AND c.key_id NOT IN (@source, @target) LIMIT 1`,
            params,
          ) !== undefined
        )
          throw new Error('shared companion custody changed');
        run(
          this.db,
          `UPDATE photo_sidecars SET key_id = @target
          WHERE content_hash = @address AND coalesce(owner_id, photo_id) = @ownerId`,
          params,
        );
      } else {
        if (queryGet(this.db, 'SELECT 1 FROM photos WHERE derivative_key = @address AND id <> @ownerId LIMIT 1', params) !== undefined)
          throw new Error('derivative ownership is ambiguous');
        run(
          this.db,
          `INSERT OR IGNORE INTO retained_photo_keys(photo_id, key_id)
          SELECT p.id, @target FROM photos p WHERE ${owners} AND p.key_id <> @target`,
          params,
        );
      }
      // Explicit verified custody replacement is outside the upload state
      // machine. It invalidates the current remote claim without touching
      // exclusions, old immutable remote versions or their recovery bundles.
      if (object.kind === 'original' || object.kind === 'sidecar') {
        run(
          this.db,
          `UPDATE sync_ledger SET status = 'local', dirty = 1, last_backup_at = NULL, custody_authority_id = NULL
          WHERE photo_id IN (SELECT p.id FROM photos p WHERE ${owners})`,
          params,
        );
      } else {
        run(this.db, `UPDATE sync_ledger SET dirty = 1 WHERE photo_id IN (SELECT p.id FROM photos p WHERE ${owners})`, params);
      }
    })();
  }

  committed(object: StoredEnvelope, targetId: number): boolean {
    const params = { ...object, target: targetId };
    const owner = this.owners(object);
    const rows = queryGet<{ total: number; matching: number }>(
      this.db,
      `SELECT count(*) AS total,
      coalesce(sum(CASE WHEN ${
        object.kind === 'sidecar'
          ? `NOT EXISTS (SELECT 1 FROM photo_sidecars c
        WHERE c.photo_id = p.id AND c.content_hash = @address AND coalesce(c.owner_id, c.photo_id) = @ownerId AND c.key_id <> @target)`
          : object.kind === 'original'
            ? 'p.key_id = @target'
            : `p.key_id = @target OR EXISTS (
          SELECT 1 FROM retained_photo_keys r WHERE r.photo_id = p.id AND r.key_id = @target)`
      } THEN 1 ELSE 0 END), 0) AS matching
      FROM photos p WHERE ${owner}`,
      params,
    );
    return rows !== undefined && rows.total > 0 && rows.total === rows.matching;
  }

  photoPage(
    source: number,
    afterId: string,
    limit = 32,
  ): readonly { id: string; contentHash: string; derivativeKey: string; ownerId: string }[] {
    return queryAll(
      this.db,
      `SELECT p.id, p.content_hash AS contentHash, p.derivative_key AS derivativeKey,
      coalesce(p.asset_owner_id, p.id) AS ownerId FROM photos p WHERE p.id > @afterId AND ${CANDIDATE} ORDER BY p.id LIMIT @limit`,
      { source, afterId, limit },
    );
  }

  dropRetainedSource(photoId: string, sourceId: number): void {
    run(this.db, 'DELETE FROM retained_photo_keys WHERE photo_id = ? AND key_id = ?', photoId, sourceId);
  }

  offloadedOriginals(source: number): number {
    return (
      queryGet<{ n: number }>(
        this.db,
        `SELECT count(*) AS n FROM photos p JOIN sync_ledger l ON l.photo_id = p.id
      WHERE p.key_id = ? AND l.status = 'offloaded'`,
        source,
      )?.n ?? 0
    );
  }

  remoteOwners(source: number): number {
    return (
      queryGet<{ n: number }>(
        this.db,
        `SELECT count(*) AS n FROM photos p JOIN sync_ledger l ON l.photo_id = p.id
      WHERE ${CANDIDATE} AND (l.status <> 'local' OR l.last_backup_at IS NOT NULL)`,
        { source },
      )?.n ?? 0
    );
  }

  companions(photoId: string, after: string, limit = 32): readonly StoredEnvelope[] {
    return queryAll<StoredEnvelope>(
      this.db,
      `SELECT 'sidecar' AS kind, content_hash AS address,
      coalesce(owner_id, photo_id) AS ownerId FROM photo_sidecars WHERE photo_id = @photoId
      AND content_hash > @after ORDER BY content_hash LIMIT @limit`,
      { photoId, after, limit },
    );
  }
}
