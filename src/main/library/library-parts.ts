import type { ScopedCloudCustody } from './scoped-cloud-custody.js';
import type { BlobStore } from '../blobs/blob-store.js';
import type { KeyStore } from '../crypto/keystore.js';
import type { openLibraryDatabase } from '../db/database.js';
import type { ProtectedRuntime } from './protected-runtime.js';

export interface LibraryParts {
  readonly scoped?: ScopedCloudCustody | undefined;
  readonly db: ReturnType<typeof openLibraryDatabase>;
  readonly blobStore: BlobStore;
  readonly blobStoreReady: Promise<void>;
  readonly keyStore: KeyStore;
  readonly protected: ProtectedRuntime;
}
