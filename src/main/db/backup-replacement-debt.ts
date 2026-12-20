/** Historical backup time records a previously recoverable owner, not a proof
 * of its replacement bytes. Status stays local until fresh verification. */
export const LOCAL_REPLACEMENT_DEBT_SQL = `(l.status IN ('local', 'error', 'syncing') AND l.dirty = 1 AND l.last_backup_at IS NOT NULL)`;
export const BACKUP_UPLOAD_OWNER_SQL = `(p.deleted_at IS NULL OR ${LOCAL_REPLACEMENT_DEBT_SQL})`;
