import type { Readable } from 'node:stream';
import { ProviderError, type StorageProvider } from './provider.js';

/** A listed logical path is not proof of its current sealing generation. */
export async function ensureCurrentSidecar(options: {
  readonly provider: Pick<StorageProvider, 'verify'>;
  readonly path: string;
  readonly fileName: string;
  readonly signal: AbortSignal | undefined;
  readonly admit: () => void;
  readonly stream: () => Readable;
  readonly hash: (stream: Readable) => Promise<{ sha256: string; bytes: number }>;
  readonly listed: () => Promise<boolean>;
  readonly upload: (open: () => Readable) => Promise<unknown>;
  readonly audit: (line: string) => void;
}): Promise<void> {
  options.admit();
  const local = await options.hash(options.stream());
  options.admit();
  let remote: Awaited<ReturnType<StorageProvider['verify']>> | null = null;
  if (await options.listed()) {
    try {
      remote = await options.provider.verify(options.path, options.signal);
    } catch (error) {
      if (!(error instanceof ProviderError && error.kind === 'not-found')) throw error;
    }
  }
  options.admit();
  if (remote === null || remote.sha256 !== local.sha256 || remote.bytes !== local.bytes) {
    await options.upload(() => {
      options.admit();
      return options.stream();
    });
    options.admit();
    remote = await options.provider.verify(options.path, options.signal);
  }
  options.admit();
  if (remote.sha256 !== local.sha256 || remote.bytes !== local.bytes) {
    options.audit(`VERIFY-MISMATCH sidecar=${options.path}`);
    throw new ProviderError(`verify mismatch for ${options.fileName}`, 'corrupt');
  }
}
