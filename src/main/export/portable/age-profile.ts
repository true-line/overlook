import { Decrypter, Encrypter, identityToRecipient } from 'age-encryption';

export const PASSWORD_WORK_FACTOR = 17;
export const MAX_IDENTITY_FILE_BYTES = 4 * 1024;
const MAX_HEADER_BYTES = 1024;
const AGE_VERSION = 'age-encryption.org/v1';

export type AgeCredential = { readonly kind: 'password'; readonly value: string } | { readonly kind: 'identity'; readonly value: string };

export interface AgeOperation {
  readonly direction: 'encrypt' | 'decrypt';
  readonly credential: AgeCredential;
  readonly input: ReadableStream<Uint8Array>;
}

function validateHeader(header: string, credential: AgeCredential): void {
  const [version, recipient, wrapped, mac, end] = header.split('\n');
  const expected = credential.kind === 'password' ? /^-> scrypt [A-Za-z0-9+/]{22} 17$/u : /^-> X25519 [A-Za-z0-9+/]{43}$/u;
  if (
    version !== AGE_VERSION ||
    recipient === undefined ||
    !expected.test(recipient) ||
    wrapped === undefined ||
    !/^[A-Za-z0-9+/]{43}$/u.test(wrapped) ||
    mac === undefined ||
    !/^--- [A-Za-z0-9+/]{43}$/u.test(mac) ||
    end !== '' ||
    header.split('\n').length !== 5
  ) {
    throw new Error('Unsupported portable age header');
  }
}

/** Admit only the bounded writer profile before handing input to age. The
 * library remains responsible for parsing and authenticating the age stream. */
async function admittedInput(input: ReadableStream<Uint8Array>, credential: AgeCredential): Promise<ReadableStream<Uint8Array>> {
  const reader = input.getReader();
  const header = Buffer.alloc(MAX_HEADER_BYTES);
  let length = 0;
  let lines = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) throw new Error('Incomplete portable age header');
      const chunk = read.value;
      for (const [index, byte] of chunk.entries()) {
        if (length === header.length) throw new Error('Portable age header exceeds its limit');
        header[length++] = byte;
        if (byte === 10 && ++lines === 4) {
          validateHeader(header.subarray(0, length).toString('latin1'), credential);
          return new ReadableStream<Uint8Array>({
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
        }
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

export async function transformAge(operation: AgeOperation): Promise<ReadableStream<Uint8Array>> {
  const { credential } = operation;
  if (credential.kind === 'password' && credential.value.length === 0) throw new Error('The portable export password is missing');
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

  const input = await admittedInput(operation.input, credential);
  const decrypter = new Decrypter();
  if (credential.kind === 'password') decrypter.addPassphrase(credential.value);
  else decrypter.addIdentity(credential.value);
  return decrypter.decrypt(input);
}

export async function canonicalPortableIdentity(value: string): Promise<string> {
  const identity = value.endsWith('\n') ? value.slice(0, -1) : value;
  if (value.length > 128 || !/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/u.test(identity)) throw new Error('Invalid portable identity');
  await identityToRecipient(identity);
  return identity;
}
