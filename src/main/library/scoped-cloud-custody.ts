import type { ScopedOriginalStore } from '../blobs/scoped-original-store.js';

/** Main-only bridge. Cloud IO drains with its runtime; projection work drains
 * with the keyring before either owner can release library custody. */
export interface ScopedCloudCustody {
  readonly originals: ScopedOriginalStore;
  readonly refresh: (keyIds: readonly number[]) => Promise<void>;
}
