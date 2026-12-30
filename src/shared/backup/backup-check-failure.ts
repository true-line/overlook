export const backupCheckFailures = ['auth', 'quota', 'unavailable'] as const;
export type BackupCheckFailure = (typeof backupCheckFailures)[number];
