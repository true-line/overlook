/** Historical backup time records a previously recoverable owner, not a proof
 * of replacement bytes. Original custody keeps its state; dirty publication
 * debt includes companion-only changes until fresh verification. */
export const RETAINED_BACKUP_DEBT_SQL = `(l.status IN ('local', 'error', 'syncing', 'synced') AND l.dirty = 1 AND l.last_backup_at IS NOT NULL)`;
export const BACKUP_UPLOAD_OWNER_SQL = `(p.deleted_at IS NULL OR ${RETAINED_BACKUP_DEBT_SQL})`;
