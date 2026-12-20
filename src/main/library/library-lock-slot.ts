import { acquireLibraryLock } from './library-lock.js';
import { releaseLibraryLockAfter } from '../crypto/library-shutdown.js';

/** Keeps one process lock across recovery, ordinary open and explicit migration. */
export class LibraryLockSlot {
  release: (() => void) | undefined;
  constructor(
    private readonly dataDir: () => string,
    private readonly instanceId: string,
  ) {}

  readonly claim = (): void => {
    this.release ??= acquireLibraryLock(this.dataDir(), this.instanceId);
  };

  async close(work: () => Promise<void>): Promise<void> {
    await releaseLibraryLockAfter(work, this.release ?? (() => undefined));
    this.release = undefined;
  }
}
