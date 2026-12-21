import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { DisclosureSettings } from '../../src/renderer/src/disclosure/DisclosureSettings.js';
import { DEFAULT_DISCLOSURE_POLICY, type DisclosureClass, type DisclosurePolicy } from '../../src/shared/disclosure/policy.js';
import type { OverlookApi } from '../../src/shared/ipc/api.js';

type Change = Parameters<Parameters<OverlookApi['library']['onChanged']>[0]>[0];
const policy = (title: DisclosureClass): DisclosurePolicy => ({
  ...DEFAULT_DISCLOSURE_POLICY,
  fields: { ...DEFAULT_DISCLOSURE_POLICY.fields, title },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function harness() {
  const previous = window.overlook;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let current = policy('shared');
  let reads = 0,
    unsubscribed = 0;
  let changed = (_event: Change) => {};
  let read = (): Promise<{ policy: DisclosurePolicy; pinned: string[] }> => Promise.resolve({ policy: current, pinned: [] });
  let save = (): Promise<{ policy: DisclosurePolicy }> => Promise.resolve({ policy: current });
  Object.defineProperty(window, 'overlook', {
    configurable: true,
    value: {
      library: {
        onChanged: (listener: (event: Change) => void) => {
          changed = listener;
          return () => {
            unsubscribed++;
            changed = () => {};
          };
        },
      },
      disclosure: {
        policy: () => {
          reads++;
          return read();
        },
        setField: () => save(),
      },
    },
  });
  return {
    container,
    reads: () => reads,
    unsubscribed: () => unsubscribed,
    read: (next: typeof read) => {
      read = next;
    },
    save: (next: typeof save) => {
      save = next;
    },
    stored: (next: DisclosureClass) => {
      current = policy(next);
    },
    render: () =>
      act(async () => {
        root.render(
          <IntlProvider locale="en">
            <DisclosureSettings />
          </IntlProvider>,
        );
        await Promise.resolve();
      }),
    change: (event: Change = { photoIds: [], membership: 'none', disclosurePolicyChanged: true }) =>
      act(async () => {
        changed(event);
        await Promise.resolve();
      }),
    close: async () => {
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
      container.remove();
      Object.defineProperty(window, 'overlook', { configurable: true, value: previous });
    },
  };
}
function title(container: HTMLElement) {
  return container.querySelector('[data-testid="disclosure-field-title"]')?.getAttribute('data-class');
}

test('an already-open Disclosure pane refreshes received policy and ignores unrelated events', async () => {
  const f = harness();
  try {
    await f.render();
    assert.equal(title(f.container), 'shared');
    const before = f.reads();
    f.stored('private');
    await f.change({ photoIds: ['other'], membership: 'favorite' });
    assert.equal(f.reads(), before);
    await f.change();
    assert.equal(title(f.container), 'private');
    f.stored('public');
    await f.change({ photoIds: [], membership: 'library' });
    assert.equal(title(f.container), 'public');
  } finally {
    await f.close();
  }
  assert.equal(f.unsubscribed(), 1);
});

test('a received policy supersedes a stale mount read and a stale save reply', async () => {
  const f = harness();
  const oldRead = deferred<{ policy: DisclosurePolicy; pinned: string[] }>();
  const oldSave = deferred<{ policy: DisclosurePolicy }>();
  try {
    f.read(() => oldRead.promise);
    await f.render();
    f.read(() => Promise.resolve({ policy: policy('private'), pinned: [] }));
    await f.change();
    await act(async () => {
      oldRead.resolve({ policy: policy('shared'), pinned: [] });
      await Promise.resolve();
    });
    assert.equal(title(f.container), 'private');
    f.save(() => oldSave.promise);
    const button = f.container.querySelector<HTMLButtonElement>('[data-testid="disclosure-field-title"] [data-value="shared"]');
    assert.ok(button);
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    f.read(() => Promise.resolve({ policy: policy('public'), pinned: [] }));
    await f.change();
    await act(async () => {
      oldSave.resolve({ policy: policy('shared') });
      await Promise.resolve();
    });
    assert.equal(title(f.container), 'public');
  } finally {
    await f.close();
  }
});
