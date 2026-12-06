import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { providerIdSchema } from '../../shared/backup/provider-descriptor.js';
import { createActiveProvider } from './active-provider.js';
import { ProviderError, type StorageProvider } from './provider.js';

const SOURCE_FILE = 'cloud-backup-source';
export const CLOUD_SOURCE_READ_ONLY =
  'This cloud backup is read-only for the synced copy. Choose another provider to back up local changes.';

export function recordCloudBackupSource(dataDir: string, providerId: string): void {
  writeFileSync(join(dataDir, SOURCE_FILE), providerIdSchema.parse(providerId), { flag: 'wx' });
}

export function readCloudBackupSource(dataDir: string): string | null {
  try {
    return providerIdSchema.parse(readFileSync(join(dataDir, SOURCE_FILE), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Reads stay available. A snapshot can never publish to the source home's namespace. */
export function protectCloudBackupSource(provider: StorageProvider, sourceId: string): StorageProvider {
  const forward = createActiveProvider({
    registry: { get: () => provider },
    activeId: () => provider.id,
    defaultId: () => provider.id,
  });
  const refuse = () => Promise.reject<never>(new ProviderError(CLOUD_SOURCE_READ_ONLY, 'auth', 'provider', true));
  return {
    ...forward,
    put: refuse,
    copyIfAbsent: provider.copyIfAbsent === undefined ? undefined : refuse,
    delete: refuse,
    forLibrary: (id) => {
      const scoped = provider.forLibrary(id);
      return id === sourceId ? protectCloudBackupSource(scoped, sourceId) : scoped;
    },
  };
}
