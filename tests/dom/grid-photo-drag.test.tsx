import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';

import type { NativeDragSessionEvent } from '../../src/shared/ipc/native-drag-channels.js';
import { PHOTO_DRAG_TYPE } from '../../src/shared/library/photo-drag.js';
import { readPhotoDrag } from '../../src/renderer/src/grid/photo-drag-session.js';
import { useGridPhotoDrag } from '../../src/renderer/src/grid/use-grid-photo-drag.js';
import { AppStateProvider } from '../../src/renderer/src/state/app-state-context.js';

function setup() {
  const previous = window.overlook;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const state = {
    listener: undefined as ((event: NativeDragSessionEvent) => void) | undefined,
    clicks: 0,
    preparations: [] as Parameters<typeof window.overlook.nativeDrag.start>[0][],
  };
  Object.defineProperty(window, 'overlook', {
    configurable: true,
    value: {
      library: { onPendingCountChanged: () => () => undefined },
      nativeDrag: {
        status: () => Promise.resolve({ available: true, reason: null, pointerDriven: true }),
        start: (request: Parameters<typeof window.overlook.nativeDrag.start>[0]) => {
          state.preparations.push(request);
          return Promise.resolve({ started: true, reason: null });
        },
        onSession: (listener: typeof state.listener) => {
          state.listener = listener;
          return () => {
            state.listener = undefined;
          };
        },
      },
    },
  });
  function Tile({ selection }: { selection: ReadonlySet<string> }) {
    const drag = useGridPhotoDrag(selection, null);
    return (
      <button
        type="button"
        {...drag('P1', true)}
        onClick={() => {
          state.clicks += 1;
        }}
      >
        Open photo
      </button>
    );
  }
  return {
    state,
    async render(selection = new Set(['P1'])) {
      await act(async () => {
        root.render(
          <IntlProvider locale="en">
            <AppStateProvider>
              <Tile selection={selection} />
            </AppStateProvider>
          </IntlProvider>,
        );
        await Promise.resolve();
      });
      const tile = container.querySelector('button');
      assert.ok(tile);
      return tile;
    },
    dispose: () => {
      act(() => root.unmount());
      container.remove();
      Object.defineProperty(window, 'overlook', { configurable: true, value: previous });
    },
  };
}

test('the native session suppresses a release click and ignores an old session end', async (t) => {
  const fixture = setup();
  t.after(fixture.dispose);
  const tile = await fixture.render();
  const token = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';
  assert.ok(fixture.state.listener);
  fixture.state.listener({ phase: 'began', token, photoIds: ['P1'], sourceAlbumId: null });
  fixture.state.listener({ phase: 'ended', token: other, acceptedInsideWindow: false });
  const transfer = {
    types: [PHOTO_DRAG_TYPE],
    getData: () => '',
    setData: () => undefined,
    effectAllowed: 'copy' as const,
  };
  assert.deepEqual(readPhotoDrag(transfer)?.photoIds, ['P1']);
  const click = (): void => {
    tile.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  };
  click();
  assert.equal(fixture.state.clicks, 0);
  click();
  assert.equal(fixture.state.clicks, 1);
  fixture.state.listener({ phase: 'began', token, photoIds: ['P1'], sourceAlbumId: null });
  tile.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  click();
  assert.equal(fixture.state.clicks, 2);
  assert.equal(readPhotoDrag(transfer), null);
});

test('only a primary mouse press can prepare an eligible photo selection', async (t) => {
  const fixture = setup();
  t.after(fixture.dispose);
  const tile = await fixture.render();
  const press = (changes: PointerEventInit): void => {
    tile.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', isPrimary: true, ...changes }));
  };
  press({ isPrimary: false });
  press({ ctrlKey: true });
  press({ button: 2 });
  assert.equal(fixture.state.preparations.length, 0);
  press({ screenX: 30, screenY: 40 });
  assert.equal(fixture.state.preparations[0]?.gesture?.screenX, 30);
  assert.deepEqual(fixture.state.preparations[0]?.photoIds, ['P1']);
  await fixture.render(new Set(Array.from({ length: 101 }, (_, index) => `P${index + 1}`)));
  press({});
  assert.equal(fixture.state.preparations.length, 1);
});
