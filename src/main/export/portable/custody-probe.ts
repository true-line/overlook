import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import type { PortableCustodyProbe } from './custody-probe-profile.js';
import { withAgeStream } from './age-worker.js';
import { PortableKeyring, type PortableKeySealer } from './keyring.js';
import { PortablePackageService } from './service.js';
import { PortableStages } from './staging.js';

const MAX_OPERATION_MS = 45_000;
const MAX_RSS_INCREASE = 384 * 1024 * 1024;
interface Measurement {
  readonly operation: string;
  readonly wallMs: number;
  readonly additionalRssBytes: number;
}

export async function measurePortableCustodyOperation<T>(
  measurements: Measurement[],
  operation: string,
  run: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  const baseline = process.memoryUsage.rss();
  let peak = baseline;
  const sample = (): void => {
    peak = Math.max(peak, process.memoryUsage.rss());
  };
  const timer = setInterval(sample, 10);
  try {
    return await run();
  } finally {
    clearInterval(timer);
    sample();
    const wallMs = Math.round(performance.now() - started);
    const additionalRssBytes = peak - baseline;
    measurements.push({ operation, wallMs, additionalRssBytes });
  }
}

export function assertPortableCustodyBudgets(measurements: readonly Measurement[]): void {
  for (const { operation, wallMs, additionalRssBytes } of measurements) {
    assert(wallMs <= MAX_OPERATION_MS, `${operation} exceeded its scoped time budget`);
    assert(additionalRssBytes <= MAX_RSS_INCREASE, `${operation} exceeded its scoped RSS budget`);
  }
}

function cancelWorkerOutput(file: string, password: string): Promise<void> {
  const controller = new AbortController();
  return assert.rejects(
    withAgeStream('decrypt', { kind: 'password', value: password }, createReadStream(file), controller.signal, async (stream) => {
      for await (const _chunk of stream) {
        controller.abort();
        controller.signal.throwIfAborted();
      }
    }),
    { name: 'AbortError' },
  );
}

async function exerciseFixture(
  probe: PortableCustodyProbe,
  name: 'v1' | 'hybrid',
  native: PortableKeySealer,
  measurements: Measurement[],
): Promise<void> {
  const root = path.join(probe.profile, name);
  const records = path.join(root, 'keys');
  const output = path.join(root, 'output');
  const source = path.join(root, 'package.age');
  const keyFile = path.join(root, 'identity.key.age');
  const fixture = z
    .object({
      password: z.string(),
      identityFile: z.string(),
      member: z.string().regex(/^[\p{L}\p{N}_.-]+\.jpg$/u),
      contents: z.string(),
      identityPackage: z.string().optional(),
      hybridPackage: z.string().optional(),
    })
    .parse(JSON.parse(await readFile(path.join(probe.profile, `${name}.json`), 'utf8')));
  const profile = name === 'v1' ? 'x25519' : 'mlkem768x25519';
  let onUnseal = () => {};
  const keys = new PortableKeyring(records, {
    ...native,
    async decrypt(sealed) {
      const result = await native.decrypt(sealed);
      onUnseal();
      return result;
    },
  });
  const service = new PortablePackageService({
    allowed: () => true,
    blocked: [],
    profile: root,
    stages: new PortableStages(path.join(root, 'journal')),
    keys,
    pickPackage: () => Promise.resolve(source),
    pickKeyFile: () => Promise.resolve(keyFile),
    pickExtraction: () => Promise.resolve(output),
    saveKeyFile: () => Promise.resolve(null),
    confirmForget: () => Promise.resolve(false),
  });
  const measured = <T>(operation: string, run: () => Promise<T>): Promise<T> =>
    measurePortableCustodyOperation(measurements, `${name}-${operation}`, run);
  const remember = () => service.remember(fixture.password, 'Synthetic portable probe key');
  try {
    if (probe.phase === 'remember') {
      const encoded = name === 'v1' ? fixture.identityPackage : fixture.hybridPackage;
      assert(encoded !== undefined, `Missing ${name} fixture`);
      await mkdir(root);
      await mkdir(output);
      await writeFile(source, Buffer.from(encoded, 'base64'), { flag: 'wx', mode: 0o600 });
      await writeFile(keyFile, Buffer.from(fixture.identityFile, 'base64'), { flag: 'wx', mode: 0o600 });
      assert.deepEqual(await measured('remember', remember), { remembered: true });
    }
    const { available, keys: listed } = await service.list();
    assert(available && listed.length === 1, 'Expected one native OS-sealed key');
    const entry = listed[0];
    assert(entry?.profile === profile, 'Unexpected remembered profile');
    const record = path.join(records, name === 'hybrid' ? 'hybrid' : '', `${entry.id}.json`);
    const before = await readFile(record);
    if (probe.phase === 'remember') {
      assert.deepEqual(await measured('reimport', remember), { remembered: true });
      assert(before.equals(await readFile(record)), 'Duplicate import rewrote the native record');
      return;
    }

    const extract = () => service.open({ kind: 'remembered', id: entry.id }, true);
    onUnseal = () => service.cancel();
    await assert.rejects(measured('cancel-after-native-unseal', extract), { name: 'AbortError' });
    onUnseal = () => {};
    assert.deepEqual(await readdir(output), [], 'Cancelled extraction published files');
    assert.deepEqual(await readdir(path.join(root, 'portable-ciphertext')), [], 'Cancelled extraction left a snapshot');
    assert(before.equals(await readFile(record)), 'Cancellation rewrote the native record');
    await measured('cancel-worker-output', () => cancelWorkerOutput(keyFile, fixture.password));

    const recovered = await measured('extract-after-restart', extract);
    assert(recovered.verified && recovered.path !== null, 'Remembered extraction failed after restart');
    const bytes = await readFile(path.join(recovered.path, fixture.member));
    assert(bytes.equals(Buffer.from(fixture.contents)), 'Recovered bytes differ from the fixture');
  } finally {
    service.close();
    await service.drain();
  }
}

export async function runPortableCustodyProbe(
  app: { getPath(name: 'userData'): string; getName?(): string; exit(code: number): void },
  probe: PortableCustodyProbe,
  native: PortableKeySealer,
): Promise<void> {
  const measurements: Measurement[] = [];
  const result = path.join(probe.profile, `${probe.phase}.json`);
  const runtime = {
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    application: app.getName?.(),
    invocation: probe.runtime,
  };
  try {
    assert.equal(app.getPath('userData'), probe.profile, 'Probe profile did not become Electron userData');
    assert(process.env['OVERLOOK_INSECURE_KEYSTORE'] !== '1', 'Native probe cannot use the test sealer');
    await writeFile(path.join(probe.profile, `${probe.phase}.started`), '', { flag: 'wx', mode: 0o600 });
    for (const name of ['v1', 'hybrid'] as const) await exerciseFixture(probe, name, native, measurements);
    assertPortableCustodyBudgets(measurements);
    await writeFile(result, JSON.stringify({ runtime, measurements, success: true }), { flag: 'wx', mode: 0o600 });
    app.exit(0);
  } catch (error) {
    await writeFile(result, JSON.stringify({ runtime, measurements, success: false, error: String(error) }), { flag: 'wx', mode: 0o600 });
    app.exit(1);
  }
}
