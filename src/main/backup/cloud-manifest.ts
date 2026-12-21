import type { BackupManifestV16 } from './backup-manifest.js';
import type { BackupManifestV18 } from './backup-manifest-disclosure.js';
import type { BackupManifestV17 } from './backup-manifest-scoped.js';

/** Ordinary catalogs keep their wire version; scoped custody requires 17. */
export type CloudBackupManifest = BackupManifestV16 | BackupManifestV17 | BackupManifestV18;
