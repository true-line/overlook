import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultLibrarySettings } from '../../shared/settings/settings.js';

const ACTIVATED = 'cloud-sync-source-activated';

/** Sync & Open has already authorized this exact source; keep it selected.
 * The installer owns the new staging directory, so exclusive writes cannot
 * replace an existing library's settings. */
export function initializeCloudSourceSettings(dataDir: string, providerId: string): void {
  if (providerId !== 'pcloud') return;
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ ...defaultLibrarySettings, providerId }), { flag: 'wx' });
  writeFileSync(join(dataDir, ACTIVATED), providerId, { flag: 'wx' });
}

/** One-time upgrade of the old source ban. Later deliberate disconnects stay
 * disconnected; an explicitly selected different provider is never replaced. */
export function migrateCloudSourceSelection(
  options: { readonly dataDir: () => string; readonly providerId: () => string | null; readonly setProviderId: (id: string) => void },
  writable: boolean,
  accountKnown: boolean,
): void {
  const dataDir = options.dataDir();
  if (!writable || !accountKnown || existsSync(join(dataDir, ACTIVATED))) return;
  if (options.providerId() === null) options.setProviderId('pcloud');
  writeFileSync(join(dataDir, ACTIVATED), 'pcloud', { flag: 'wx' });
}
