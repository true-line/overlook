import { heldKeyAdmission } from './held-key-admission.js';
import { recoverHeldKeyMigrations } from './held-key-startup.js';
import type { SafeStorageLike } from './keystore.js';

/** Lock acquisition precedes even inspecting the migration directory. A live
 * writer's durable journal must never be mistaken for abandoned work. */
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
  options.claim();
  heldKeyAdmission.recovery(options.dataDir, true);
  await recoverHeldKeyMigrations({
    dataDir: options.dataDir,
    libraryId: options.libraryId,
    safeStorage: options.safeStorage,
    ...(master === undefined ? {} : { master }),
  });
  heldKeyAdmission.recovery(options.dataDir, false);
  await options.open(master);
}
