import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { generateHybridIdentity, generateX25519Identity } from 'age-encryption';

import type { PortableOpenCredential, PortablePasswordConfirmation, PortableProtection } from '../../../shared/ipc/portable-channels.js';
import { assertStrongPassword } from '../../crypto/password-kdf.js';
import type { AgeCredential, PortableAgeProfile } from './age-profile.js';
import { PortableCredentialError } from './credential-problem.js';
import { openIdentityFile, saveIdentityFile } from './identity-file.js';
import type { PortableKeyring } from './keyring.js';
import { extractPortablePackage, verifyPortablePackage } from './open-package.js';
import { identifyPortableDirectory, type PortableDirectory, type PortableStages } from './staging.js';

export interface PortableExportRunIntent {
  readonly protection: PortableProtection;
  readonly resumeExisting?: boolean | undefined;
  readonly password: PortablePasswordConfirmation | undefined;
  readonly directory: PortableDirectory | undefined;
  readonly destinationSignal: AbortSignal | undefined;
}

interface PortablePackageServiceOptions {
  readonly allowed: () => boolean;
  readonly blocked: readonly string[];
  readonly profile: string;
  readonly stages: PortableStages;
  readonly keys: PortableKeyring;
  readonly pickKeyFile: () => Promise<string | null>;
  readonly pickPackage: () => Promise<string | null>;
  readonly pickExtraction: () => Promise<string | null>;
  readonly saveKeyFile: () => Promise<string | null>;
  readonly confirmForget: () => Promise<boolean>;
}

async function waitForPicker<T>(signal: AbortSignal, choose: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => undefined;
  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Portable operation was cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([aborted, choose()]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class PortablePackageService {
  private active: AbortController | undefined;
  private pending: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: PortablePackageServiceOptions) {}

  async export<T>(
    mode: PortableProtection,
    input: PortablePasswordConfirmation,
    signal: AbortSignal,
    produce: (credential: AgeCredential, signal: AbortSignal, admit: () => void) => Promise<T>,
  ): Promise<T | null> {
    if (input.password !== input.confirmation) throw new Error('Confirm the password before encrypting');
    assertStrongPassword(input.password);
    return this.perform(async (activeSignal, admit) => {
      if (mode === 'password') return produce({ kind: 'password', value: input.password }, activeSignal, admit);
      const target = await waitForPicker(activeSignal, this.options.saveKeyFile);
      admit();
      if (target === null) return null;
      const identity = mode === 'generated-hybrid' ? await generateHybridIdentity() : await generateX25519Identity();
      admit();
      await saveIdentityFile(this.options.stages, target, identity, input.password, this.options.blocked, activeSignal);
      admit();
      return produce({ kind: 'identity', value: identity }, activeSignal, admit);
    }, signal);
  }

  async list() {
    this.requireOpen();
    const available = await this.options.keys.available();
    this.requireOpen();
    return { available, keys: await this.options.keys.list(() => this.requireOpen()) };
  }

  remember(password: string, label: string): Promise<{ remembered: boolean }> {
    return this.perform(async (signal, admit) => {
      if (!(await this.options.keys.available())) throw new Error('Remembering keys requires a secure operating system key store');
      admit();
      const source = await waitForPicker(signal, this.options.pickPackage);
      admit();
      if (source === null) return { remembered: false };
      const verified = await verifyPortablePackage(
        source,
        (profile) => this.credential({ kind: 'file', password }, profile, signal, admit),
        signal,
      );
      admit();
      if (verified?.kind !== 'identity') return { remembered: false };
      await this.options.keys.remember(verified.value, label, admit);
      return { remembered: true };
    });
  }

  forget(id: string): Promise<{ removed: boolean }> {
    return this.perform(async (signal, admit) => {
      const confirm = await waitForPicker(signal, this.options.confirmForget);
      admit();
      if (!confirm) return { removed: false };
      await this.options.keys.remove(id, admit);
      return { removed: true };
    });
  }

  open(input: PortableOpenCredential, extract: boolean): Promise<{ verified: boolean; path: string | null }> {
    return this.perform(async (signal, admit) => {
      const source = await waitForPicker(signal, this.options.pickPackage);
      admit();
      if (source === null) return { verified: false, path: null };
      const credential = (profile: PortableAgeProfile): Promise<AgeCredential | null> => this.credential(input, profile, signal, admit);
      if (!extract) {
        const verified = await verifyPortablePackage(source, credential, signal);
        admit();
        return { verified: verified !== null, path: null };
      }
      const output = await waitForPicker(signal, this.options.pickExtraction);
      admit();
      if (output === null) return { verified: false, path: null };
      const destination = await identifyPortableDirectory(output);
      const scratch = path.join(this.options.profile, 'portable-ciphertext');
      await mkdir(scratch, { recursive: true, mode: 0o700 });
      admit();
      const extracted = await extractPortablePackage({
        source,
        destination,
        scratch,
        credential,
        blocked: this.options.blocked,
        stages: this.options.stages,
        signal,
        admit,
      });
      return { verified: extracted !== null, path: extracted };
    });
  }

  cancel(): void {
    this.active?.abort();
  }

  close(): void {
    this.closed = true;
    this.cancel();
  }

  async drain(): Promise<void> {
    await this.pending.catch(() => undefined);
  }

  private requireOpen(): void {
    if (this.closed || !this.options.allowed()) throw new Error('Unlock the current library before using encrypted exports');
  }

  private async credential(
    input: PortableOpenCredential,
    profile: PortableAgeProfile,
    signal: AbortSignal,
    admit: () => void,
  ): Promise<AgeCredential | null> {
    admit();
    if (input.kind === 'password') {
      if (profile !== 'scrypt') throw new PortableCredentialError('credential-profile-mismatch');
      return { kind: 'password', value: input.password };
    }
    if (profile === 'scrypt') throw new PortableCredentialError('credential-profile-mismatch');
    if (input.kind === 'remembered') {
      return { kind: 'identity', value: await this.options.keys.release(input.id, admit, profile) };
    }
    const file = await waitForPicker(signal, this.options.pickKeyFile);
    admit();
    if (file === null) return null;
    const identity = await openIdentityFile(file, input.password, signal);
    admit();
    return { kind: 'identity', value: identity };
  }

  private perform<T>(run: (signal: AbortSignal, admit: () => void) => Promise<T>, external?: AbortSignal): Promise<T> {
    this.requireOpen();
    external?.throwIfAborted();
    if (this.active !== undefined) throw new Error('Another encrypted package operation is in progress');
    const controller = new AbortController();
    const cancel = (): void => controller.abort(external?.reason);
    external?.addEventListener('abort', cancel, { once: true });
    this.active = controller;
    const signal = controller.signal;
    const admit = (): void => {
      signal.throwIfAborted();
      this.requireOpen();
    };
    const result = Promise.resolve()
      .then(async () => {
        await this.options.stages.recover();
        admit();
        return run(signal, admit);
      })
      .finally(() => {
        external?.removeEventListener('abort', cancel);
        this.active = undefined;
      });
    this.pending = result;
    return result;
  }
}
