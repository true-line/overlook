import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { CredentialAnchor, CredentialAnchorStore } from './app-lock-credentials.js';
import { readStoredLibraryId } from '../library/library-id.js';

export function fixtureAppLockAnchor(
  harnessEnv: (name: string) => string | undefined,
  profile: string,
  dataDir: string,
): { anchorStore?: CredentialAnchorStore } {
  if (harnessEnv('OVERLOOK_APP_LOCK_TEST_ANCHOR') !== '1') return {};
  return {
    anchorStore: new TestFileCredentialAnchorStore(() => {
      const id = harnessEnv('OVERLOOK_E2E_CLONE') === '1' ? readStoredLibraryId(dataDir) : null;
      return join(profile, id === null ? 'app-lock-test-anchor.json' : `app-lock-test-anchor-${id}.json`);
    }),
  };
}

/** Explicit unpackaged-test seam. Production never selects this adapter;
 * it exists so E2E can persist restart state without modifying a developer's
 * Keychain or depending on CI desktop credential services. */
export class TestFileCredentialAnchorStore implements CredentialAnchorStore {
  constructor(private readonly location: string | (() => string)) {}

  private get path(): string {
    return typeof this.location === 'string' ? this.location : this.location();
  }

  isAvailable(): boolean {
    return true;
  }

  read(): CredentialAnchor | null {
    if (!existsSync(this.path)) return null;
    try {
      const value = JSON.parse(readFileSync(this.path, 'utf8')) as CredentialAnchor;
      return typeof value.libraryId === 'string' && Number.isSafeInteger(value.generation) && /^[0-9a-f]{64}$/u.test(value.recordHash)
        ? value
        : null;
    } catch {
      return null;
    }
  }

  write(anchor: CredentialAnchor): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, JSON.stringify(anchor), { mode: 0o600 });
    renameSync(temporary, this.path);
  }

  clear(): void {
    rmSync(this.path, { force: true });
  }
}
