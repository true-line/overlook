import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';

import { Decrypter, Encrypter, generateHybridIdentity, generateX25519Identity } from 'age-encryption';
import { withAgeStream } from '../../src/main/export/portable/age-worker.js';
import { packageMemberHeader, ArchiveInput } from '../../src/main/export/portable/archive-profile.js';
import { openIdentityFile, saveIdentityFile } from '../../src/main/export/portable/identity-file.js';
import { extractPortablePackage, verifyPortablePackage } from '../../src/main/export/portable/open-package.js';
import { PortableArchiveWriter, readPortableArchive } from '../../src/main/export/portable/package-archive.js';
import { identifyPortableDirectory, PortableStages, PortableSpaceError } from '../../src/main/export/portable/staging.js';
import { PortablePackageService } from '../../src/main/export/portable/service.js';
import { admitAgeInput, type AgeCredential } from '../../src/main/export/portable/age-profile.js';
import { PortableKeyring } from '../../src/main/export/portable/keyring.js';
import { publishStagedDirectory } from '../../src/main/filesystem/exclusive-directory.js';

const PASSWORD = 'Synthetic-Portable-Test_2026';
const PATH = 'files/' + 'été'.repeat(16) + '.jpg';
const input = Buffer.from('synthetic original bytes '.repeat(6000));
const SIGNAL = new AbortController().signal;
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function world(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'overlook-portable-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const scratch = path.join(root, 'scratch');
  const target = path.join(root, 'output');
  await mkdir(scratch);
  await mkdir(target);
  return { root, scratch, target, stages: new PortableStages(path.join(root, 'journal')) };
}

async function packageFile(file: string, credential: AgeCredential): Promise<void> {
  const writer = new PortableArchiveWriter(SIGNAL);
  const encrypted = withAgeStream('encrypt', credential, writer.stream, SIGNAL, (cipher) =>
    pipeline(cipher, createWriteStream(file, { flags: 'wx' })),
  );
  void encrypted.catch((error: unknown) => writer.stream.destroy(error instanceof Error ? error : undefined));
  try {
    await writer.append(
      {
        role: 'photo',
        path: PATH,
        bytes: input.length,
        mediaType: 'image/jpeg',
        asset: 'a1',
        variant: 'v1',
        revision: null,
      },
      Readable.from([input]),
      digest(input),
    );
    await writer.finish({ mode: 'original', provenance: [], compatibilityLosses: [] });
    await encrypted;
  } finally {
    writer.stream.destroy();
    await encrypted.catch(() => undefined);
  }
}

test('password package round-trips the exact original, checks EOF and publishes an extracted directory', async (t) => {
  const { root, scratch, target, stages } = await world(t);
  const source = path.join(root, 'bundle.age');
  const credential = { kind: 'password', value: PASSWORD } as const;
  await packageFile(source, credential);
  const ciphertext = await readFile(source);
  const decrypter = new Decrypter();
  decrypter.addPassphrase(PASSWORD);
  const plain = await decrypter.decrypt(ciphertext);
  const manifest = await readPortableArchive(Readable.from([plain]), ciphertext.length, SIGNAL);
  assert.equal(manifest.members[0]?.sha256, digest(input));

  const destination = await identifyPortableDirectory(target);
  const extracted = await extractPortablePackage({
    source,
    scratch,
    destination,
    blocked: [],
    stages,
    credential,
    signal: SIGNAL,
    admit() {},
  });
  assert(extracted !== null);
  assert.deepEqual(await readFile(path.join(extracted, PATH.slice(6))), input);
  assert.deepEqual(await readdir(scratch), []);
  assert.deepEqual(await readdir(path.join(root, 'journal')), []);
  assert.deepEqual(await readFile(source), ciphertext);

  await assert.rejects(verifyPortablePackage(source, { kind: 'password', value: 'other-password' }, SIGNAL));
  await assert.rejects(verifyPortablePackage(source, { kind: 'password', value: '' }, SIGNAL));
  const truncated = path.join(root, 'truncated.age');
  await writeFile(truncated, ciphertext.subarray(0, -1));
  await assert.rejects(
    extractPortablePackage({
      source: truncated,
      scratch,
      destination,
      blocked: [],
      stages,
      credential,
      signal: SIGNAL,
      admit() {},
    }),
  );
  assert.deepEqual(await readdir(target), [path.basename(extracted)]);
  assert.deepEqual(await readdir(scratch), []);

  const tampered = Buffer.from(ciphertext);
  const last = tampered.length - 1;
  tampered[last] = (tampered[last] ?? 0) ^ 1;
  await writeFile(truncated, tampered);
  await assert.rejects(verifyPortablePackage(truncated, credential, SIGNAL));

  const controller = new AbortController();
  let guards = 0;
  await assert.rejects(
    extractPortablePackage({
      source,
      scratch,
      destination,
      blocked: [],
      stages,
      credential,
      signal: controller.signal,
      admit() {
        if (++guards === 3) controller.abort();
        controller.signal.throwIfAborted();
      },
    }),
  );
  assert.equal(guards, 3);
  assert.deepEqual(await readdir(target), [path.basename(extracted)]);
  assert.deepEqual(await readdir(scratch), []);
  assert.deepEqual(await readdir(path.join(root, 'journal')), []);
});

test('one sealed identity recovers a generated-key package without access to a library', async (t) => {
  const { root, stages } = await world(t);
  const identity = await generateX25519Identity();
  const key = path.join(root, 'share.key.age');
  await saveIdentityFile(stages, key, identity, PASSWORD, [], SIGNAL);
  const credential = { kind: 'identity', value: identity } as const;
  const data = path.join(root, 'bundle.age');
  await packageFile(data, credential);
  const restored = await openIdentityFile(key, PASSWORD, SIGNAL);
  assert.equal(restored, identity);
  await verifyPortablePackage(data, { kind: 'identity', value: restored }, SIGNAL);
  await assert.rejects(openIdentityFile(key, 'wrong-key-passphrase', SIGNAL));
  await assert.rejects(verifyPortablePackage(data, { kind: 'identity', value: await generateX25519Identity() }, SIGNAL));
});

test('reads frozen v1 password and generated-key packages', async (t) => {
  const { root } = await world(t);
  const fixturePath = path.resolve(import.meta.dirname, '../../../tests/fixtures/portable-export/v1.json');
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as Record<
    'password' | 'member' | 'contents' | 'passwordPackage' | 'identityPackage' | 'identityFile',
    string
  >;
  const identityPath = path.join(root, 'fixture.key.age');
  await writeFile(identityPath, Buffer.from(fixture.identityFile, 'base64'));
  const identity = await openIdentityFile(identityPath, fixture.password, SIGNAL);
  const cases: readonly [AgeCredential, string][] = [
    [{ kind: 'password', value: fixture.password }, fixture.passwordPackage],
    [{ kind: 'identity', value: identity }, fixture.identityPackage],
  ];
  for (const [credential, encoded] of cases) {
    const sealed = Buffer.from(encoded, 'base64');
    const manifest = await withAgeStream('decrypt', credential, Readable.from([sealed]), SIGNAL, (plain) =>
      readPortableArchive(plain, sealed.length, SIGNAL),
    );
    assert.equal(manifest.version, 1);
    assert.equal(manifest.members[0]?.path, `files/${fixture.member}`);
    assert.equal(manifest.members[0]?.sha256, digest(Buffer.from(fixture.contents)));
  }
});

test('admits the frozen hybrid profile across chunk boundaries and rejects unknown or oversized headers before credentials', async (t) => {
  const { root } = await world(t);
  const fixture = JSON.parse(await readFile('tests/fixtures/portable-export/hybrid.json', 'utf8')) as Record<
    'hybridPackage' | 'identityFile' | 'password' | 'packageSha256' | 'identityFileSha256',
    string
  >;
  const ciphertext = Buffer.from(fixture.hybridPackage, 'base64');
  const sealed = Buffer.from(fixture.identityFile, 'base64');
  assert.equal(digest(ciphertext), fixture.packageSha256);
  assert.equal(digest(sealed), fixture.identityFileSha256);
  const packagePath = path.join(root, 'hybrid.age');
  const identityPath = path.join(root, 'hybrid.key.age');
  await writeFile(packagePath, ciphertext);
  await writeFile(identityPath, sealed);

  const parts: Buffer[] = [];
  for (let offset = 0; offset < ciphertext.length; offset += 17) parts.push(ciphertext.subarray(offset, offset + 17));
  const admitted = await admitAgeInput(Readable.toWeb(Readable.from(parts)));
  assert.equal(admitted.profile, 'mlkem768x25519');
  assert.deepEqual(await buffer(Readable.fromWeb(admitted.input)), ciphertext);
  const identity = await openIdentityFile(identityPath, fixture.password, SIGNAL);
  await verifyPortablePackage(packagePath, { kind: 'identity', value: identity }, SIGNAL);

  const encoded = ciphertext.toString('latin1');
  const genericBody = 'A'.repeat(64) + '\nYQ';
  const unknown = Buffer.from(encoded.replace(/-> mlkem768x25519 [^\n]+\n[^\n]+/u, `-> future-stanza arg\n${genericBody}`), 'latin1');
  for (const [bytes, problem] of [
    [Buffer.from(ciphertext.toString('latin1').replace('mlkem768x25519', 'future-stanza'), 'latin1'), 'unsupported-profile'],
    [unknown, 'unsupported-profile'],
    [Buffer.from(unknown.toString('latin1').replace(genericBody, 'YQ\nYQ'), 'latin1'), 'invalid-package-or-credential'],
    [Buffer.from(ciphertext.toString('latin1').replace('age-encryption.org/v1', 'age-encryption.org/v9'), 'latin1'), 'unsupported-profile'],
    [Buffer.from('age-encryption.org/v1\n' + 'A'.repeat(2048)), 'invalid-package-or-credential'],
    [Buffer.from(ciphertext.toString('latin1').replace('\n--- ', '\n-> X25519 extra\n--- '), 'latin1'), 'invalid-package-or-credential'],
  ] as const) {
    await writeFile(packagePath, bytes);
    const resolver = t.mock.fn(() => Promise.resolve({ kind: 'identity', value: identity } as const));
    await assert.rejects(verifyPortablePackage(packagePath, resolver, SIGNAL), { message: problem });
    assert.equal(resolver.mock.callCount(), 0);
  }
});

test('hybrid final-block corruption and truncation refuse extraction and Keyring import', async (t) => {
  const { root, target, stages } = await world(t);
  const fixture = JSON.parse(await readFile('tests/fixtures/portable-export/hybrid.json', 'utf8')) as Record<
    'hybridPackage' | 'identityFile' | 'password',
    string
  >;
  const identityPath = path.join(root, 'fixture.key.age');
  const packagePath = path.join(root, 'fixture.age');
  await writeFile(identityPath, Buffer.from(fixture.identityFile, 'base64'));
  const good = Buffer.from(fixture.hybridPackage, 'base64');
  const altered = Buffer.from(good);
  altered[altered.length - 1] = (altered.at(-1) ?? 0) ^ 1;

  const seal = t.mock.fn(() => Promise.resolve(Buffer.from('unused')));
  const keys = new PortableKeyring(path.join(root, 'keys'), {
    available: () => Promise.resolve(true),
    encrypt: seal,
    decrypt: () => Promise.reject(new Error('No remembered keys in this fixture')),
  });
  const service = new PortablePackageService({
    allowed: () => true,
    blocked: [],
    profile: root,
    stages,
    keys,
    pickPackage: () => Promise.resolve(packagePath),
    pickKeyFile: () => Promise.resolve(identityPath),
    pickExtraction: () => Promise.resolve(target),
    saveKeyFile: () => Promise.resolve(null),
    confirmForget: () => Promise.resolve(false),
  });
  for (const damaged of [good.subarray(0, -1), altered]) {
    await writeFile(packagePath, damaged);
    await assert.rejects(service.open({ kind: 'file', password: fixture.password }, true), {
      message: 'invalid-package-or-credential',
    });
    await assert.rejects(service.remember(fixture.password, 'No record'), { message: 'invalid-package-or-credential' });
    assert.deepEqual(await readdir(target), []);
    assert.deepEqual(await readdir(path.join(root, 'portable-ciphertext')), []);
  }
  assert.equal(seal.mock.callCount(), 0);
});

test('classifies bounded authenticated future identities and rejects invalid plaintext', async (t) => {
  const { root } = await world(t);
  const identityPath = path.join(root, 'future.key.age');
  const writer = new Encrypter();
  writer.setScryptWorkFactor(17);
  writer.setPassphrase(PASSWORD);
  for (const [plaintext, problem] of [
    ['AGE-SECRET-KEY-FUTURE-1QPZRY9X8G\n', 'unsupported-profile'],
    ['AGE-PLUGIN-SYNTHETIC-1QPZRY9X8G\n', 'unsupported-profile'],
    ['AGE-SECRET-KEY-PQ-1QPZRY9X8G\n', 'invalid-package-or-credential'],
    ['AGE-SECRET-KEY-FUTURE-1QPZRY9X8G\n\n', 'invalid-package-or-credential'],
    ['AGE-SECRET-KEY-FUTURE-1' + 'Q'.repeat(128), 'invalid-package-or-credential'],
  ] as const) {
    await writeFile(identityPath, await writer.encrypt(plaintext));
    await assert.rejects(openIdentityFile(identityPath, PASSWORD, SIGNAL), { message: problem });
  }
});

test(
  'package verification keeps the handle that was classified when the source pathname is replaced',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { root } = await world(t);
    const source = path.join(root, 'source.age');
    const replacement = path.join(root, 'replacement.age');
    const credential = { kind: 'password', value: PASSWORD } as const;
    await packageFile(source, credential);
    await writeFile(replacement, 'A different file at the same pathname');
    const result = await verifyPortablePackage(
      source,
      async (profile) => {
        assert.equal(profile, 'scrypt');
        await rename(replacement, source);
        return credential;
      },
      SIGNAL,
    );
    assert.deepEqual(result, credential);
    assert.equal(await readFile(source, 'utf8'), 'A different file at the same pathname');
  },
);

test('archive headers carry large POSIX pax sizes and enforce the ending and path profile', async () => {
  const size = 8 * 1024 ** 3;
  const large = packageMemberHeader(PATH, size);
  assert.deepEqual(await new ArchiveInput(Readable.from([large])).member(), { name: PATH, size });
  const fallbackHeader = large.subarray(large.length - 512);
  fallbackHeader.write('00000000007\0', 124, 'ascii');
  fallbackHeader.fill(0x20, 148, 156);
  const checksum = fallbackHeader.reduce((sum, byte) => sum + byte, 0);
  fallbackHeader.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  assert.deepEqual(await new ArchiveInput(Readable.from([large])).member(), { name: PATH, size });
  assert.throws(() => packageMemberHeader('files/../other.jpg', 1));
  assert.throws(() => packageMemberHeader('files/CON.jpg', 1));
  const trailing = Buffer.concat([Buffer.alloc(1024), Buffer.from([1])]);
  await assert.rejects(new ArchiveInput(Readable.from([trailing])).member());
});

test('capacity is checked before a snapshot and again before plaintext staging', async (t) => {
  const { root, scratch, target, stages } = await world(t);
  const source = path.join(root, 'bundle.age');
  const credential = { kind: 'identity', value: await generateX25519Identity() } as const;
  await packageFile(source, credential);
  const destination = await identifyPortableDirectory(target);
  const openStage = t.mock.method(stages, 'open');
  for (const blockedCheck of [1, 2, 3]) {
    let checks = 0;
    await assert.rejects(
      extractPortablePackage({
        source,
        scratch,
        destination,
        blocked: [],
        stages,
        credential,
        signal: SIGNAL,
        admit() {},
        requireSpace: () => (++checks === blockedCheck ? Promise.reject(new PortableSpaceError()) : Promise.resolve()),
      }),
      PortableSpaceError,
    );
    assert.equal(checks, blockedCheck);
    assert.equal(openStage.mock.callCount(), blockedCheck < 3 ? 0 : 1);
    assert.deepEqual(await readdir(target), []);
    assert.deepEqual(await readdir(scratch), []);
  }
});

test('shutdown drains an active native picker even if the picker answers after lock', { timeout: 5000 }, async (t) => {
  const { root, stages } = await world(t);
  const destination = path.join(root, 'late.age');
  const keys = new PortableKeyring(path.join(root, 'keys'), {
    available: () => Promise.resolve(false),
    encrypt: () => Promise.reject(new Error('No keystore in this fixture')),
    decrypt: () => Promise.reject(new Error('No keystore in this fixture')),
  });
  let signalStarted: () => void = () => undefined;
  let answerPicker: (file: string) => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const picker = new Promise<string>((resolve) => {
    answerPicker = resolve;
  });
  const cancelPicker = () => Promise.resolve(null);
  const service = new PortablePackageService({
    allowed: () => true,
    profile: root,
    blocked: [],
    stages,
    keys,
    pickPackage() {
      signalStarted();
      return picker;
    },
    pickKeyFile: cancelPicker,
    pickExtraction: cancelPicker,
    saveKeyFile: cancelPicker,
    confirmForget: () => Promise.resolve(false),
  });
  const opening = assert.rejects(service.open({ kind: 'password', password: PASSWORD }, false), { name: 'AbortError' });
  await started;
  service.close();
  await service.drain();
  await opening;
  answerPicker(destination);
  assert.deepEqual(await readdir(path.join(root, 'journal')), []);
});

test('a cancellation during native binding preparation leaves the extracted directory private', async (t) => {
  const { target } = await world(t);
  const stage = path.join(target, 'stage');
  const published = path.join(target, 'published');
  await mkdir(stage);
  await writeFile(path.join(stage, 'synthetic'), 'private test bytes');
  const controller = new AbortController();
  await assert.rejects(
    publishStagedDirectory(
      stage,
      published,
      () => controller.signal.throwIfAborted(),
      async () => {
        controller.abort();
        return (await import('koffi')).default;
      },
    ),
    { name: 'AbortError' },
  );
  assert.deepEqual(await readdir(target), ['stage']);
});

test('restart removes owned staging and atomic directory publication preserves a collision', async (t) => {
  const { root, target, stages } = await world(t);
  const destination = await identifyPortableDirectory(target);
  const interrupted = await stages.open(destination, true);
  await writeFile(path.join(interrupted.directory, 'partial'), 'synthetic unpublished contents');
  const reopened = new PortableStages(path.join(root, 'journal'));
  await reopened.recover();
  assert.deepEqual(await readdir(target), []);

  const stage = await reopened.open(destination, true);
  const collision = path.join(target, 'Existing extraction');
  await mkdir(collision);
  await assert.rejects(publishStagedDirectory(stage.directory, collision));
  assert((await stat(stage.directory)).isDirectory());
  assert((await stat(collision)).isDirectory());
  await stage.dispose();
});

test('a late OS key read cannot release a remembered identity after admission is revoked', async (t) => {
  const { root } = await world(t);
  const identity = await generateX25519Identity();
  let admit = true;
  let decryptStarted: () => void = () => undefined;
  let finishDecrypt: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    decryptStarted = resolve;
  });
  const store = new PortableKeyring(path.join(root, 'keys'), {
    available: () => Promise.resolve(true),
    encrypt: () => Promise.resolve(Buffer.from('synthetic opaque sealed bytes')),
    decrypt: () => {
      decryptStarted();
      return new Promise((resolve) => {
        finishDecrypt = () => resolve({ result: identity, shouldReEncrypt: false });
      });
    },
  });
  const guard = (): void => {
    if (!admit) throw new Error('Locked');
  };
  const key = await store.remember(identity, 'Test key', guard);
  const disk = await readFile(path.join(root, 'keys', key.id + '.json'), 'utf8');
  assert(!disk.includes(identity));
  const released = store.release(key.id, guard);
  await pending;
  admit = false;
  finishDecrypt();
  await assert.rejects(released, /Locked/u);
});

for (const [fixtureName, packageField, directoryName] of [
  ['v1.json', 'identityPackage', ''],
  ['hybrid.json', 'hybridPackage', 'hybrid'],
] as const) {
  test(`duplicate portable import validates existing custody for ${packageField}`, async (t) => {
    const { root, target, stages } = await world(t);
    const fixture = JSON.parse(await readFile(`tests/fixtures/portable-export/${fixtureName}`, 'utf8')) as Record<string, string>;
    const packagePath = path.join(root, 'fixture.age');
    const keyPath = path.join(root, 'fixture.key.age');
    const password = fixture['password'] ?? '';
    await writeFile(packagePath, Buffer.from(fixture[packageField] ?? '', 'base64'));
    await writeFile(keyPath, Buffer.from(fixture['identityFile'] ?? '', 'base64'));
    const records = path.join(root, 'keys');
    const sealed = new Map<string, string>();
    let next = 0;
    let available = true;
    let onUnseal = () => {};
    let afterCommit = () => {};
    class ObservableKeyring extends PortableKeyring {
      override async remember(...args: Parameters<PortableKeyring['remember']>) {
        const entry = await super.remember(...args);
        afterCommit();
        return entry;
      }
    }
    const keys = new ObservableKeyring(records, {
      available: () => Promise.resolve(available),
      encrypt(identity) {
        const opaque = String(++next);
        sealed.set(opaque, identity);
        return Promise.resolve(Buffer.from(opaque));
      },
      decrypt(bytes) {
        onUnseal();
        const result = sealed.get(bytes.toString());
        if (result === undefined) return Promise.reject(new Error('Synthetic OS key store reset'));
        return Promise.resolve({ result, shouldReEncrypt: true });
      },
    });
    const service = new PortablePackageService({
      allowed: () => true,
      blocked: [],
      profile: root,
      stages,
      keys,
      pickPackage: () => Promise.resolve(packagePath),
      pickKeyFile: () => Promise.resolve(keyPath),
      pickExtraction: () => Promise.resolve(target),
      saveKeyFile: () => Promise.resolve(null),
      confirmForget: () => Promise.resolve(true),
    });
    afterCommit = () => service.cancel();
    assert.deepEqual(await service.remember(password, 'Original label'), { remembered: true });
    afterCommit = () => {};
    const [entry] = (await service.list()).keys;
    assert(entry !== undefined);
    const record = path.join(records, directoryName, `${entry.id}.json`);
    const original = await readFile(record);
    assert.deepEqual(await service.remember(password, 'Ignored duplicate label'), { remembered: true });
    assert.deepEqual(await readFile(record), original);
    assert.equal(next, 1);

    onUnseal = () => service.cancel();
    await assert.rejects(service.remember(password, 'Cancelled duplicate'), { name: 'AbortError' });
    onUnseal = () => {};
    available = false;
    await assert.rejects(service.remember(password, 'Locked store'), { message: 'key-store-unavailable' });
    await assert.rejects(service.open({ kind: 'remembered', id: entry.id }, true), { message: 'key-store-unavailable' });
    available = true;
    assert.deepEqual(await service.remember(password, 'Retry after unlock'), { remembered: true });
    sealed.clear();
    await assert.rejects(service.remember(password, 'Rejected unseal'), { message: 'key-store-unavailable' });
    sealed.set('1', 'invalid decrypted identity');
    await assert.rejects(service.remember(password, 'Rejected duplicate'), { message: 'remembered-key-unusable', keyId: entry.id });
    await assert.rejects(service.open({ kind: 'remembered', id: entry.id }, true), {
      message: 'remembered-key-unusable',
      keyId: entry.id,
    });
    assert.deepEqual(await readFile(record), original);
    assert.deepEqual(await readdir(target), []);
    assert.deepEqual(await readdir(path.join(root, 'portable-ciphertext')), []);
    assert.equal(next, 1);

    assert.deepEqual(await service.open({ kind: 'file', password }, false), { verified: true, path: null });
    assert.deepEqual(await service.forget(entry.id), { removed: true });
    assert.deepEqual(await service.remember(password, 'Recovered key'), { remembered: true });
    assert.deepEqual(await service.open({ kind: 'remembered', id: entry.id }, false), { verified: true, path: null });
  });
}

test('hybrid Keyring custody keeps V1 records usable and handles unsupported records without OS unsealing', async (t) => {
  const { root } = await world(t);
  const directory = path.join(root, 'keys');
  const hybridDirectory = path.join(directory, 'hybrid');
  const identities = new Map<string, string>();
  const admit = () => {};
  let resealRequested = false;
  const unseal = t.mock.fn((bytes: Buffer) => {
    const result = identities.get(bytes.toString());
    assert(result !== undefined);
    return Promise.resolve({ result, shouldReEncrypt: resealRequested });
  });
  const store = new PortableKeyring(directory, {
    available: () => Promise.resolve(true),
    encrypt(identity) {
      const token = 'test-opaque-ciphertext-' + identities.size;
      identities.set(token, identity);
      return Promise.resolve(Buffer.from(token));
    },
    decrypt: unseal,
  });
  const legacyIdentity = await generateX25519Identity();
  const hybridIdentity = await generateHybridIdentity();
  const legacy = await store.remember(legacyIdentity, 'Legacy package', admit);
  const legacyPath = path.join(directory, legacy.id + '.json');
  const legacyBytes = await readFile(legacyPath);
  const hybrid = await store.remember(hybridIdentity, 'Hybrid package', admit);
  const hybridPath = path.join(hybridDirectory, hybrid.id + '.json');
  assert.deepEqual(await store.remember(hybridIdentity, 'Different label', admit), hybrid);
  assert.deepEqual(await readFile(legacyPath), legacyBytes);
  assert.deepEqual(await store.list(admit), [legacy, hybrid]);

  await assert.rejects(store.release(legacy.id, admit, 'mlkem768x25519'), { message: 'credential-profile-mismatch' });
  assert.equal(unseal.mock.callCount(), 1);
  assert.equal(await store.release(legacy.id, admit, 'x25519'), legacyIdentity);
  assert.equal(await store.release(hybrid.id, admit, 'mlkem768x25519'), hybridIdentity);

  const future = 'a'.repeat(64);
  const futurePath = path.join(hybridDirectory, future + '.json');
  await writeFile(futurePath, JSON.stringify({ version: 99, supplierLabel: 'Private label' }));
  assert((await store.list(admit)).some((entry) => entry.id === future && entry.profile === 'unsupported' && entry.label === ''));
  await assert.rejects(store.release(future, admit), { message: 'unsupported-profile' });
  await store.remove(future, admit);
  await assert.rejects(stat(futurePath), { code: 'ENOENT' });
  assert.equal(unseal.mock.callCount(), 3);

  const record = JSON.parse(await readFile(hybridPath, 'utf8')) as { sealed: string };
  const replaced = JSON.parse(legacyBytes.toString()) as { sealed: string };
  const otherHybrid = await store.remember(await generateHybridIdentity(), 'Other hybrid package', admit);
  const otherRecord = JSON.parse(await readFile(path.join(hybridDirectory, otherHybrid.id + '.json'), 'utf8')) as { sealed: string };
  resealRequested = true;
  const seals = identities.size;
  for (const sealed of [replaced.sealed, otherRecord.sealed]) {
    const misplaced = JSON.stringify({ ...record, sealed });
    await writeFile(hybridPath, misplaced);
    await assert.rejects(store.release(hybrid.id, admit, 'mlkem768x25519'), { message: 'remembered-key-unusable' });
    await assert.rejects(store.remember(hybridIdentity, 'Duplicate hybrid package', admit), { message: 'remembered-key-unusable' });
    assert.equal(await readFile(hybridPath, 'utf8'), misplaced);
    assert.equal(identities.size, seals);
  }
  assert.deepEqual(await readFile(legacyPath), legacyBytes);

  if (process.platform !== 'win32') {
    const redirected = path.join(root, 'other-directory');
    await rename(hybridDirectory, redirected);
    await symlink(redirected, hybridDirectory, 'dir');
    assert.deepEqual(await store.list(admit), [legacy]);
    await store.remove(hybrid.id, admit);
    assert((await stat(path.join(redirected, hybrid.id + '.json'))).isFile());
  }
});

test('an incomplete age stream fails instead of authenticating its prefix', async () => {
  const credential = { kind: 'password', value: PASSWORD } as const;
  const sealed = await withAgeStream('encrypt', credential, Readable.from([input]), SIGNAL, buffer);
  await assert.rejects(withAgeStream('decrypt', credential, Readable.from([sealed.subarray(0, -1)]), SIGNAL, buffer));
});
