import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { AnnouncerProvider } from '../../src/renderer/src/components/LiveAnnouncer.js';
import { IntlHost } from '../../src/renderer/src/i18n/IntlHost.js';
import { LibrarySwitcher } from '../../src/renderer/src/shell/LibrarySwitcher.js';
import type { CloudLibraryProgress, CloudLibrarySyncRequest, CloudLibrarySyncResponse } from '../../src/shared/library/cloud-library.js';

function button(name: RegExp): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((candidate) => name.test(candidate.textContent ?? ''));
  assert.ok(found, `Expected button ${String(name)}`);
  return found;
}

async function update(action: () => void): Promise<void> {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}

test('the library picker offers Sync & Open and keeps a canceled cloud entry available (#1521)', async () => {
  const id = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
  const remote = { id, providerId: 'google-drive', providerLabel: 'Google Drive' };
  const local = {
    id: '01AAAAAAAAAAAAAAAAAAAAAAAA',
    name: 'Local library',
    path: '/local',
    createdAt: '2026-12-04T00:00:00.000Z',
    lastOpenedAt: null,
    open: true,
    missing: false,
    lockedBy: null,
  };
  const global = window as unknown as { overlook: unknown };
  const previous = global.overlook;
  const requests: CloudLibrarySyncRequest[] = [];
  let emit: (progress: CloudLibraryProgress) => void = () => undefined;
  let finishSync: (response: CloudLibrarySyncResponse) => void = () => undefined;
  const pending = new Promise<CloudLibrarySyncResponse>((resolve) => {
    finishSync = resolve;
  });
  global.overlook = {
    getLocale: () => Promise.resolve('en-US'),
    settings: { onChanged: () => () => undefined },
    libraries: {
      current: () => Promise.resolve({ library: local }),
      list: () => Promise.resolve({ libraries: [local] }),
      listRemote: () => Promise.resolve({ libraries: [remote], unavailable: false }),
      onRemoteSyncProgress: (listener: typeof emit) => {
        emit = listener;
        return () => {
          emit = () => undefined;
        };
      },
      syncRemote: (request: CloudLibrarySyncRequest) => {
        requests.push(request);
        return pending;
      },
      cancelRemoteSync: () => {
        finishSync({ failure: 'cancelled' });
        return Promise.resolve({});
      },
    },
    restore: { pickKey: () => Promise.resolve({ path: '/keys/backup.key' }) },
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await update(() =>
      root.render(
        <IntlHost>
          <AnnouncerProvider>
            <LibrarySwitcher onClose={() => undefined} />
          </AnnouncerProvider>
        </IntlHost>,
      ),
    );
    assert.match(document.body.textContent ?? '', /Local library/u);
    assert.match(document.body.textContent ?? '', /Remote/u);
    assert.match(document.body.textContent ?? '', /Sync to this device before opening/u);
    await update(() => button(new RegExp(id, 'u')).click());
    await update(() => button(/Choose recovery key/u).click());
    const password = document.querySelector('input[type="password"]');
    assert.ok(password instanceof HTMLInputElement);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- applied to the input below
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    assert.ok(setter);
    await update(() => {
      Reflect.apply(setter, password, ['password']);
      password.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(button(/^Sync & Open$/u).disabled, false);
    await update(() => {
      password.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(requests, [{ id, providerId: remote.providerId, keyPath: '/keys/backup.key', password: 'password' }]);
    await update(() => emit({ id, stage: 'downloading', done: 1, total: 4 }));
    assert.equal(
      document.querySelector('[role="progressbar"][aria-label="Downloading and verifying files…"]')?.getAttribute('aria-valuenow'),
      '1',
    );
    await update(() => button(/^Cancel sync$/u).click());
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? '', /Sync canceled/u);
    await update(() => button(/^Back to libraries$/u).click());
    assert.ok(document.querySelector(`[data-cloud-library-id="${id}"]`));
    assert.match(document.body.textContent ?? '', /Open now/u);
  } finally {
    await update(() => root.unmount());
    container.remove();
    global.overlook = previous;
  }
});
