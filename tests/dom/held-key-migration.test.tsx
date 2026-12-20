import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { KeyMigrationPanel } from '../../src/renderer/src/keyring/KeyMigrationPanel.js';
import type { KeyringEntry } from '../../src/renderer/src/keyring/keyring-entry.js';
import type { HeldKeyMigrationState } from '../../src/shared/keyring/migration.js';
import type { OverlookApi } from '../../src/shared/ipc/api.js';

const key: KeyringEntry = {
  id: 2,
  keyRef: 'a'.repeat(32),
  version: 1,
  kind: 'library',
  origin: 'imported',
  label: null,
  fingerprint: '1234',
  createdAt: '2026-07-01T00:00:00.000Z',
  present: true,
  active: false,
  databaseKey: false,
  usage: { photos: 2, sidecars: 1, metadata: 0, bytes: 500 },
};
const idle: HeldKeyMigrationState = {
  revision: 0,
  status: 'idle',
  sourceId: null,
  targetId: null,
  scanned: 0,
  migrated: 0,
  failed: 0,
  reason: null,
};

test('migration UI retains newer completion when an older start response arrives late', async () => {
  const previous = window.overlook;
  let listener: (state: HeldKeyMigrationState) => void = () => undefined;
  let resolveStart: ((state: HeldKeyMigrationState) => void) | undefined;
  let refreshed = 0;
  const api: OverlookApi['keyMigration'] = {
    status: () => Promise.resolve(idle),
    preflight: () =>
      Promise.resolve({
        allowed: true,
        reason: null,
        token: '00000000-0000-4000-8000-000000000000',
        sourceId: 2,
        targetId: 3,
        photos: 2,
        sidecars: 1,
      }),
    start: () =>
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
    cancel: () => Promise.resolve({ ...idle, revision: 3, status: 'cancelling' }),
    onProgress: (callback) => {
      listener = callback;
      return () => undefined;
    },
  };
  Object.defineProperty(window, 'overlook', { configurable: true, value: { keyMigration: api } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const refresh = (): void => {
    refreshed += 1;
  };
  try {
    await act(async () => {
      await Promise.resolve();
      root.render(
        <IntlProvider locale="en">
          <KeyMigrationPanel keys={[key]} refresh={refresh} />
        </IntlProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      container.querySelector<HTMLButtonElement>('[data-testid="keyring-migrate-2"]')?.click();
    });
    assert.match(document.querySelector('[role="dialog"]')?.textContent ?? '', /2 photos and 1 sidecar/u);
    await act(async () => {
      await Promise.resolve();
      document.querySelector<HTMLButtonElement>('[data-testid="keyring-migration-start"]')?.click();
    });
    await act(async () => {
      await Promise.resolve();
      listener({ ...idle, revision: 2, status: 'complete', sourceId: 2, targetId: 3, scanned: 4, migrated: 4 });
    });
    await act(async () => {
      await Promise.resolve();
      resolveStart?.({ ...idle, revision: 1, status: 'running', sourceId: 2, targetId: 3 });
    });
    assert.match(document.querySelector('[data-testid="keyring-migration-status"]')?.textContent ?? '', /4 files migrated\. Back up/u);
    assert.equal(document.querySelector('[data-testid="keyring-migration-start"]'), null);
    assert.equal(refreshed, 1);
  } finally {
    act(() => root.unmount());
    container.remove();
    Object.defineProperty(window, 'overlook', { configurable: true, value: previous });
  }
});
