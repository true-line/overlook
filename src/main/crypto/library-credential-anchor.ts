import { readStoredLibraryId } from '../library/library-id.js';
import {
  sameCredentialAnchor,
  type CredentialAnchor,
  type CredentialAnchorLookup,
  type CredentialAnchorStore,
} from './app-lock-credentials.js';
import { OsCredentialAnchorStore, type OsCredentialAnchorStoreOptions } from './credential-anchor.js';

interface LibraryCredentialAnchorOptions extends Omit<OsCredentialAnchorStoreOptions, 'account'> {
  readonly withMigrationLock?: ((work: () => boolean) => boolean) | undefined;
}

/** ADR-0017 §3 account migration. Reads may consult path custody until an
 * authenticated master release has committed the library account. */
export class LibraryCredentialAnchorStore implements CredentialAnchorStore {
  private readonly legacy: OsCredentialAnchorStore;
  private retiredFor: string | undefined;

  constructor(private readonly options: LibraryCredentialAnchorOptions) {
    this.legacy = new OsCredentialAnchorStore(options);
  }

  libraryId(): string | null {
    return readStoredLibraryId(this.options.dataDir);
  }

  isAvailable(): boolean {
    return this.legacy.isAvailable();
  }

  read(): CredentialAnchor | null {
    const result = this.readForUnlock();
    return result.state === 'found' ? result.anchor : null;
  }

  readForUnlock(): CredentialAnchorLookup {
    const id = this.libraryId();
    if (id !== null) {
      const canonical = this.forLibrary(id).lookup();
      if (canonical.state === 'retired') return { state: 'missing' };
      if (canonical.state === 'found' && canonical.anchor.libraryId !== id) return { state: 'unavailable' };
      if (canonical.state !== 'missing') return canonical;
    }
    const legacy = this.legacy.lookup();
    return legacy.state === 'retired' ? { state: 'missing' } : legacy;
  }

  write(anchor: CredentialAnchor): void {
    if (this.libraryId() !== anchor.libraryId) throw new Error('Cannot anchor credentials for a different library');
    this.forLibrary(anchor.libraryId).write(anchor);
  }

  migrateAfterUnlock(expected: CredentialAnchor): boolean {
    const id = this.libraryId();
    if (id !== expected.libraryId) return false;
    const canonical = this.forLibrary(id);
    try {
      const current = canonical.lookup();
      if (current.state === 'found') {
        if (!sameCredentialAnchor(current.anchor, expected) || !canonical.confirms(expected)) return false;
        this.retryCleanup(expected);
        return true;
      }
      if (current.state !== 'missing') return false;
      const migrate = (): boolean => this.migrate(canonical, expected);
      return this.options.withMigrationLock?.(migrate) ?? migrate();
    } catch {
      return false;
    }
  }

  private migrate(canonical: OsCredentialAnchorStore, expected: CredentialAnchor): boolean {
    if (this.libraryId() !== expected.libraryId) return false;
    const current = canonical.lookup();
    if (current.state === 'missing') {
      if (!sameCredentialAnchor(this.legacy.read(), expected)) return false;
      canonical.write(expected);
    } else if (current.state !== 'found' || !sameCredentialAnchor(current.anchor, expected)) {
      return false;
    }
    if (!canonical.confirms(expected)) return false;
    this.retireLegacy(expected);
    return true;
  }

  private retryCleanup(expected: CredentialAnchor): void {
    if (this.retiredFor === expected.libraryId) return;
    try {
      const cleanup = (): boolean => this.retireLegacy(expected);
      if (this.options.withMigrationLock === undefined) cleanup();
      else this.options.withMigrationLock(cleanup);
    } catch {
      // Another open can retry cleanup after taking the library lock.
    }
  }

  private retireLegacy(expected: CredentialAnchor): boolean {
    // Cleanup can be retried after a crash or refused deletion. Canonical
    // custody is authoritative, including after a later legacy path change.
    try {
      if (this.legacy.retireMatching((candidate) => sameCredentialAnchor(candidate, expected))) this.retiredFor = expected.libraryId;
    } catch {
      // OS cleanup must not invalidate the read-back canonical commitment.
    }
    return true;
  }

  clear(): void {
    const id = this.libraryId();
    if (id === null) throw new Error('Cannot clear an anchor without a library identity');
    if (!this.legacy.retireMatching((anchor) => anchor.libraryId === id))
      throw new Error('OS credential store refused to clear legacy custody');
    const canonical = this.forLibrary(id);
    canonical.clear();
    if (canonical.lookup().state !== 'missing') throw new Error('OS credential store refused to clear the library anchor');
    this.retiredFor = undefined;
  }

  private forLibrary(id: string): OsCredentialAnchorStore {
    return new OsCredentialAnchorStore({ ...this.options, account: id });
  }
}
