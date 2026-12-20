import { createHash } from 'node:crypto';
import { addAbortSignal } from 'node:stream';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import type { BlobStore } from '../blobs/blob-store.js';
import { queryGet } from '../db/sql.js';
import type { CloudObjectBinding } from './cloud-object-store.js';

/** Capture ownership before asynchronous upload preparation. Sharing plaintext
 * content does not authorize changing the ciphertext's AAD or key identity. */
export function cloudLocalIdentity(
  db: BetterSqlite3.Database,
  logical: string,
): Pick<CloudObjectBinding, 'ownerId' | 'keyRef' | 'keyVersion'> {
  const original = /^blobs\/[a-f0-9]{2}\/([a-f0-9]{64})$/u.exec(logical);
  const sidecar = /^sidecars\/([A-Za-z0-9_-]+)\/([a-f0-9]{64})$/u.exec(logical);
  const row =
    original === null
      ? sidecar === null
        ? undefined
        : queryGet<{ ownerId: string; keyRef: string; keyVersion: number }>(
            db,
            `SELECT coalesce(s.owner_id, s.photo_id) AS ownerId, k.key_ref AS keyRef, k.version AS keyVersion
     FROM photo_sidecars s JOIN keys k ON k.id = s.key_id WHERE coalesce(s.owner_id, s.photo_id) = ? AND s.content_hash = ? LIMIT 1`,
            sidecar[1],
            sidecar[2],
          )
      : queryGet<{ ownerId: string; keyRef: string; keyVersion: number }>(
          db,
          `SELECT coalesce(p.asset_owner_id, p.id) AS ownerId, k.key_ref AS keyRef, k.version AS keyVersion FROM main.ordinary_visible_photos p
       JOIN keys k ON k.id = p.key_id JOIN sync_ledger l ON l.photo_id = p.id
       WHERE p.content_hash = ? AND l.status != 'offloaded' ORDER BY p.id LIMIT 1`,
          original[1],
        );
  if (original !== null || sidecar !== null) {
    if (row === undefined) throw new Error('Local cloud upload has no admitted ciphertext identity.');
    return row;
  }
  return {};
}

export async function localCloudSidecarDigests(
  blobs: BlobStore,
  paths: readonly string[],
  signal: AbortSignal,
): Promise<ReadonlyMap<string, { sha256: string; bytes: number }>> {
  const result = new Map<string, { sha256: string; bytes: number }>();
  for (const path of paths) {
    signal.throwIfAborted();
    const match = /^sidecars\/([A-Za-z0-9_-]+)\/([a-f0-9]{64})$/u.exec(path);
    if (match?.[1] === undefined || match[2] === undefined) throw new Error('Invalid local cloud companion path.');
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = addAbortSignal(signal, blobs.getEncryptedSidecarStream(match[1], match[2]));
    try {
      for await (const value of stream) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
        hash.update(chunk);
        bytes += chunk.length;
      }
    } finally {
      stream.destroy();
    }
    result.set(path, { sha256: hash.digest('hex'), bytes });
  }
  return result;
}
