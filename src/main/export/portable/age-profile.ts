import { Decrypter, Encrypter, identityToRecipient } from 'age-encryption';

import { PortableCredentialError } from './credential-problem.js';

export const PASSWORD_WORK_FACTOR = 17;
export const MAX_IDENTITY_FILE_BYTES = 4 * 1024;
export const MAX_IDENTITY_PLAINTEXT_BYTES = 128;
const LEGACY_HEADER_BYTES = 1024;
const MAX_HEADER_BYTES = 2048;
const AGE_VERSION = 'age-encryption.org/v1';

export type PortableIdentityProfile = 'x25519' | 'mlkem768x25519';
export type PortableAgeProfile = 'scrypt' | PortableIdentityProfile;
export type AgeCredential = { readonly kind: 'password'; readonly value: string } | { readonly kind: 'identity'; readonly value: string };

export interface AgeOperation {
  readonly direction: 'encrypt' | 'decrypt';
  readonly credential: AgeCredential;
  readonly input: ReadableStream<Uint8Array>;
}

function canonicalBase64(value: string, bytes: number): boolean {
  const decoded = Buffer.from(value, 'base64');
  return decoded.length === bytes && decoded.toString('base64').replace(/=+$/u, '') === value;
}

function invalidCredential(): PortableCredentialError {
  return new PortableCredentialError('invalid-package-or-credential');
}

function genericStanzaBody(lines: readonly string[]): boolean {
  const last = lines.at(-1);
  return (
    last !== undefined &&
    last.length < 64 &&
    canonicalBase64(last, Math.floor((last.length * 3) / 4)) &&
    lines.slice(0, -1).every((line) => line.length === 64 && canonicalBase64(line, 48))
  );
}

function profileOfHeader(header: string): PortableAgeProfile {
  const [version, recipient, ...body] = header.split('\n');
  if (version !== AGE_VERSION) {
    if (version !== undefined && /^age-encryption\.org\/v[0-9]+$/u.test(version)) {
      throw new PortableCredentialError('unsupported-profile');
    }
    throw invalidCredential();
  }
  if (body.pop() !== '') throw invalidCredential();
  const mac = body.pop();
  if (recipient === undefined || mac === undefined || !/^--- [A-Za-z0-9+/]{43}$/u.test(mac)) throw invalidCredential();
  const stanza = /^-> ([!-~]+)(?: [!-~]+)*$/u.exec(recipient)?.[1];
  if (stanza === undefined) throw invalidCredential();
  if (stanza !== 'scrypt' && stanza !== 'X25519' && stanza !== 'mlkem768x25519') {
    if (!genericStanzaBody(body) || !canonicalBase64(mac.slice(4), 32)) throw invalidCredential();
    throw new PortableCredentialError('unsupported-profile');
  }
  const [wrapped] = body;
  if (body.length !== 1 || wrapped === undefined || !/^[A-Za-z0-9+/]{43}$/u.test(wrapped)) throw invalidCredential();
  if (header.length <= LEGACY_HEADER_BYTES) {
    if (/^-> scrypt [A-Za-z0-9+/]{22} 17$/u.test(recipient)) return 'scrypt';
    if (/^-> X25519 [A-Za-z0-9+/]{43}$/u.test(recipient)) return 'x25519';
  }
  const hybrid = /^-> mlkem768x25519 ([A-Za-z0-9+/]{1494})$/u.exec(recipient)?.[1];
  if (hybrid !== undefined && canonicalBase64(hybrid, 1120) && canonicalBase64(wrapped, 32) && canonicalBase64(mac.slice(4), 32)) {
    return 'mlkem768x25519';
  }
  throw invalidCredential();
}

/** Admit only the bounded writer profile before handing input to age. The
 * library remains responsible for parsing and authenticating the age stream. */
export async function admitAgeInput(input: ReadableStream<Uint8Array>): Promise<{
  readonly profile: PortableAgeProfile;
  readonly input: ReadableStream<Uint8Array>;
}> {
  const reader = input.getReader();
  const header = Buffer.alloc(MAX_HEADER_BYTES);
  let length = 0;
  let lineStart = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) throw invalidCredential();
      const chunk = read.value;
      for (const [index, byte] of chunk.entries()) {
        if (length === header.length) throw invalidCredential();
        header[length++] = byte;
        if (byte === 10) {
          const closesHeader = header.toString('latin1', lineStart, Math.min(lineStart + 4, length - 1)) === '--- ';
          lineStart = length;
          if (!closesHeader) continue;
          const profile = profileOfHeader(header.subarray(0, length).toString('latin1'));
          const replay = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(header.subarray(0, length));
              if (index + 1 < chunk.length) controller.enqueue(chunk.subarray(index + 1));
            },
            async pull(controller) {
              const next = await reader.read();
              if (next.done) controller.close();
              else controller.enqueue(next.value);
            },
            cancel: (reason: unknown) => reader.cancel(reason),
          });
          return { profile, input: replay };
        }
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

export function profileOfIdentity(identity: string): PortableIdentityProfile {
  if (/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/u.test(identity) && identity.length === 74) return 'x25519';
  if (/^AGE-SECRET-KEY-PQ-1[0-9A-Z]{58}$/u.test(identity) && identity.length === 77) return 'mlkem768x25519';
  if (
    identity.length <= MAX_IDENTITY_PLAINTEXT_BYTES &&
    /^(?:AGE-SECRET-KEY-(?!(?:PQ-)?1)[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-|AGE-PLUGIN-[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-)1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{7,}$/u.test(
      identity,
    )
  ) {
    throw new PortableCredentialError('unsupported-profile');
  }
  throw invalidCredential();
}

export function requireAgeCredential(profile: PortableAgeProfile, credential: AgeCredential): void {
  const actual = credential.kind === 'password' ? 'scrypt' : profileOfIdentity(credential.value);
  if (profile !== actual) throw new PortableCredentialError('credential-profile-mismatch');
}

function authenticatedStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch {
        // Transferable streams preserve the message, but can lose the subclass.
        controller.error(invalidCredential());
      }
    },
    cancel: (reason: unknown) => reader.cancel(reason),
  });
}

export async function transformAge(operation: AgeOperation): Promise<ReadableStream<Uint8Array>> {
  const { credential } = operation;
  if (credential.kind === 'password' && credential.value.length === 0) throw invalidCredential();
  if (operation.direction === 'encrypt') {
    const encrypter = new Encrypter();
    if (credential.kind === 'password') {
      encrypter.setScryptWorkFactor(PASSWORD_WORK_FACTOR);
      encrypter.setPassphrase(credential.value);
    } else {
      encrypter.addRecipient(await identityToRecipient(credential.value));
    }
    return encrypter.encrypt(operation.input);
  }

  const admitted = await admitAgeInput(operation.input);
  try {
    requireAgeCredential(admitted.profile, credential);
    const decrypter = new Decrypter();
    if (credential.kind === 'password') decrypter.addPassphrase(credential.value);
    else decrypter.addIdentity(credential.value);
    return authenticatedStream(await decrypter.decrypt(admitted.input));
  } catch (error) {
    await admitted.input.cancel().catch(() => undefined);
    throw error instanceof PortableCredentialError ? error : invalidCredential();
  }
}

export async function validatedPortableIdentity(value: string): Promise<{
  readonly identity: string;
  readonly profile: PortableIdentityProfile;
  readonly recipient: string;
}> {
  const identity = value.endsWith('\n') ? value.slice(0, -1) : value;
  if (Buffer.byteLength(value, 'utf8') > MAX_IDENTITY_PLAINTEXT_BYTES || /[^\x21-\x7e]/u.test(identity)) throw invalidCredential();
  const profile = profileOfIdentity(identity);
  try {
    return { identity, profile, recipient: await identityToRecipient(identity) };
  } catch {
    throw invalidCredential();
  }
}

export async function canonicalPortableIdentity(value: string): Promise<string> {
  return (await validatedPortableIdentity(value)).identity;
}
