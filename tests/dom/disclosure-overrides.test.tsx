import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';

import { DisclosureOverrides } from '../../src/renderer/src/disclosure/DisclosureOverrides.js';
import { DEFAULT_DISCLOSURE_POLICY, DISCLOSURE_FIELDS, type DisclosureClass } from '../../src/shared/disclosure/policy.js';
import type { OverlookApi } from '../../src/shared/ipc/api.js';
import type { DisclosureScopeField } from '../../src/shared/ipc/disclosure-channels.js';

function fields(cls: DisclosureClass = 'private'): DisclosureScopeField[] {
  return DISCLOSURE_FIELDS.map((field) => ({
    field,
    library: DEFAULT_DISCLOSURE_POLICY.fields[field],
    inherited: DEFAULT_DISCLOSURE_POLICY.fields[field],
    resolved: field === 'location' ? cls : DEFAULT_DISCLOSURE_POLICY.fields[field],
    override: field === 'location' && cls !== 'private' ? cls : null,
  }));
}

function harness() {
  const previous = window.overlook;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let stored = fields();
  const calls: { id: string; field: string; class: DisclosureClass | null }[] = [];
  let failSave = false;
  type LibraryChange = Parameters<Parameters<OverlookApi['library']['onChanged']>[0]>[0];
  let changed = (_event: LibraryChange) => {};
  let read = (_id: string): Promise<{ fields: DisclosureScopeField[]; overrides: [] }> =>
    Promise.resolve({ fields: stored, overrides: [] });
  Object.defineProperty(window, 'overlook', {
    configurable: true,
    value: {
      library: {
        onChanged: (listener: (event: LibraryChange) => void) => {
          changed = listener;
          return () => {
            changed = (_event: LibraryChange) => {};
          };
        },
      },
      disclosure: {
        overrides: ({ id }: { id: string }) => read(id),
        setOverride: (request: { id: string; field: string; class: DisclosureClass | null }) => {
          calls.push(request);
          if (failSave) return Promise.reject(new Error('write failed'));
          stored = fields(request.class ?? 'private');
          return Promise.resolve({ overrides: [] });
        },
      },
    },
  });
  const render = async (id = 'P1') => {
    await act(async () => {
      root.render(
        <IntlProvider locale="en">
          <DisclosureOverrides scope="photo" id={id} />
        </IntlProvider>,
      );
      await Promise.resolve();
    });
  };
  const click = async (selector: string) => {
    const element = container.querySelector<HTMLElement>(selector);
    assert.ok(element, selector);
    await act(async () => {
      element.click();
      await Promise.resolve();
    });
  };
  return {
    container,
    calls,
    render,
    click,
    fail: () => {
      failSave = true;
    },
    change: async (event: LibraryChange = { photoIds: [], membership: 'none', disclosurePolicyChanged: true }) => {
      await act(async () => {
        changed(event);
        await Promise.resolve();
      });
    },
    read: (next: typeof read) => {
      read = next;
    },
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

test('scope widening requires confirmation, Cancel does not write, and only stored results appear', async () => {
  const f = harness();
  try {
    await f.render();
    assert.equal(f.container.querySelectorAll('[role="radiogroup"]').length, 11);
    await f.click('[data-testid="disclosure-override-location"] [data-value="shared"]');
    assert.equal(f.calls.length, 0);
    assert.equal(f.container.querySelector('[data-testid="disclosure-override-location"]')?.getAttribute('data-class'), 'private');
    await f.click('[role="group"] button');
    assert.equal(f.calls.length, 0);
    await f.click('[data-testid="disclosure-override-location"] [data-value="shared"]');
    await f.click('[role="group"] button:last-child');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]?.class, 'shared');
    assert.equal(f.container.querySelector('[data-testid="disclosure-override-location"]')?.getAttribute('data-class'), 'shared');
    await f.click('[data-testid="disclosure-override-location"] [data-value="inherit"]');
    assert.equal(f.calls[1]?.class, null);
  } finally {
    await f.close();
  }
});

test('failed writes show an error instead of a false saved class', async () => {
  const f = harness();
  try {
    await f.render();
    f.fail();
    await f.click('[data-testid="disclosure-override-title"] [data-value="private"]');
    assert.equal(f.calls.length, 1);
    assert.ok(f.container.querySelector('[role="alert"]'));
    assert.equal(f.container.querySelectorAll('[role="radiogroup"]').length, 0);
  } finally {
    await f.close();
  }
});

test('late reads from an old photo cannot populate the new selection', async () => {
  const f = harness();
  let resolve: ((value: { fields: DisclosureScopeField[]; overrides: [] }) => void) | undefined;
  try {
    f.read((id) =>
      id === 'old'
        ? new Promise((done) => {
            resolve = done;
          })
        : Promise.resolve({ fields: fields(), overrides: [] }),
    );
    await f.render('old');
    await f.render('new');
    await act(async () => {
      resolve?.({ fields: fields('public'), overrides: [] });
      await Promise.resolve();
    });
    assert.equal(f.container.querySelector('[data-testid="disclosure-override-location"]')?.getAttribute('data-class'), 'private');
    await f.click('[data-testid="disclosure-override-title"] [data-value="private"]');
    assert.equal(f.calls[0]?.id, 'new');
  } finally {
    await f.close();
  }
});

test('policy change revokes a pending widening choice without writing', async () => {
  const f = harness();
  try {
    await f.render();
    await f.click('[data-testid="disclosure-override-location"] [data-value="public"]');
    await f.change();
    assert.equal(f.container.querySelector('[role="group"]'), null);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('clearing a narrowing override confirms the wider inherited class', async () => {
  const f = harness();
  try {
    f.read(() =>
      Promise.resolve({
        overrides: [],
        fields: fields().map((row) => (row.field === 'title' ? { ...row, override: 'private', resolved: 'private' } : row)),
      }),
    );
    await f.render();
    await f.click('[data-testid="disclosure-override-title"] [data-value="inherit"]');
    assert.equal(f.calls.length, 0);
    assert.match(f.container.querySelector('[role="group"]')?.textContent ?? '', /Private.*Shared/u);
    await f.click('[role="group"] button:last-child');
    assert.equal(f.calls[0]?.class, null);
  } finally {
    await f.close();
  }
});

test('missing main projection fails closed instead of guessing editable classes', async () => {
  const f = harness();
  try {
    f.read(() => Promise.resolve({ overrides: [], fields: [] }));
    await f.render();
    assert.ok(f.container.querySelector('[role="alert"]'));
    assert.equal(f.container.querySelectorAll('[role="radiogroup"]').length, 0);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('unrelated library events preserve consent while scope membership changes revoke it', async () => {
  const f = harness();
  try {
    await f.render();
    await f.click('[data-testid="disclosure-override-location"] [data-value="public"]');
    for (const event of [
      { photoIds: ['P1'], membership: 'favorite' as const },
      { photoIds: ['other'], membership: 'none' as const },
      { photoIds: ['other'], membership: 'library' as const },
      { photoIds: ['other'], membership: 'album' as const },
    ]) {
      await f.change(event);
      assert.ok(f.container.querySelector('[role="group"]'), 'unrelated work must not dismiss confirmation');
      assert.equal(f.container.querySelectorAll('[role="radiogroup"]').length, 11);
    }
    await f.change({ photoIds: ['P1'], membership: 'album', albumIds: ['A1'] });
    assert.equal(f.container.querySelector('[role="group"]'), null);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});
