import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProviderRuntime } from '../../src/main/backup/provider-runtime.js';
import { recordCloudBackupSource } from '../../src/main/backup/cloud-backup-source.js';
import { initializeCloudSourceSettings } from '../../src/main/backup/cloud-source-migration.js';
import { DeterministicICloudDriveBridge } from '../../src/main/backup/icloud-drive/deterministic-bridge.js';
import { recoverLibrarySettings } from '../../src/shared/settings/settings.js';
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s),
  decryptString: (b: Buffer) => b.toString(),
};

test('pCloud source stays active only with the production wrapper; migration preserves later disconnects', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'overlook-source-selection-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let selected: string | null = 'pcloud';
  let wrapped = 0;
  const runtime = new ProviderRuntime({
    dataDir: () => dataDir,
    providerId: () => selected,
    setProviderId: (id) => {
      selected = id;
    },
    safeStorage: () => safeStorage,
    openExternal: () => Promise.resolve(),
    isPackaged: true,
    harnessEnv: () => undefined,
    pcloudEnabled: true,
    pcloudClientId: () => 'synthetic',
    iCloudDriveBridge: new DeterministicICloudDriveBridge(),
  });
  const id = runtime.libraryId();
  recordCloudBackupSource(dataDir, 'pcloud');
  runtime
    .tokenStore()
    .save({
      accessToken: 'synthetic',
      apiHost: 'api.pcloud.com',
      connectedAt: '2026-12-05T12:00:00.000Z',
      accountId: 'account',
      accountLabel: 'Synthetic',
    });
  const build = { mockRootDir: join(dataDir, 'mock'), fault: undefined };
  runtime.buildProvider(build);
  assert.equal(runtime.activeId(), null);
  assert.equal((await runtime.descriptors()).find((p) => p.id === 'pcloud')?.available, false);
  selected = null;
  const facade = runtime.buildProvider({
    ...build,
    wrapPCloud: (raw) => {
      wrapped++;
      return raw;
    },
  });
  assert.equal(wrapped, 1);
  assert.equal(facade.libraryId, id);
  assert.equal(runtime.activeId(), 'pcloud');
  assert.equal((await runtime.descriptors()).find((p) => p.id === 'pcloud')?.available, true);
  selected = null;
  runtime.resetLibraryBinding();
  runtime.buildProvider({ ...build, wrapPCloud: (raw) => raw });
  assert.equal(runtime.activeId(), null, 'explicit later disconnect is preserved');
});

test('a newly synced pCloud library selects its own provider without replacing settings', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'overlook-source-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeCloudSourceSettings(dir, 'pcloud');
  const value: unknown = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
  assert.equal(recoverLibrarySettings(value).providerId, 'pcloud');
  assert.throws(() => initializeCloudSourceSettings(dir, 'pcloud'), { code: 'EEXIST' });
});
