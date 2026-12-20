import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { recoverHeldKeyMigrations } from './held-key-startup.js';
import type { SafeStorageLike } from './keystore.js';

/** A positive presence probe takes the process lock before journal access.
 * A negative probe must not fall through to recovery: a live writer could
 * create the directory meanwhile. Ordinary open then takes its usual lock. */
export async function openHeldKeyLibrary(
  options: {
    readonly dataDir: string;
    readonly libraryId: string;
    readonly safeStorage: SafeStorageLike;
    readonly claim: () => void;
    readonly open: (master?: Buffer) => void | Promise<void>;
  },
  master?: Buffer,
): Promise<void> {
  if (existsSync(join(options.dataDir, 'key-migrations'))) {
    options.claim();
    await recoverHeldKeyMigrations({
      dataDir: options.dataDir,
      libraryId: options.libraryId,
      safeStorage: options.safeStorage,
      ...(master === undefined ? {} : { master }),
    });
  }
  await options.open(master);
}
