import type { StorageProvider } from './provider.js';

export interface ProviderBuildOptions {
  readonly mockRootDir: string;
  readonly fault: string | undefined;
  readonly libraryId?: string | undefined;
  readonly wrapPCloud?: (provider: StorageProvider) => StorageProvider;
}
