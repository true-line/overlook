import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';

import type { OverlookApi } from '../../src/shared/ipc/api.js';
import { defaultSettings } from '../../src/shared/settings/settings.js';
import { AnnouncerProvider } from '../../src/renderer/src/components/LiveAnnouncer.js';
import { loadCatalog } from '../../src/renderer/src/i18n/catalog.js';
import { createIntl } from 'react-intl';
import { formatImportToast } from '../../src/renderer/src/import/import-labels.js';
import { ImportDialog } from '../../src/renderer/src/import/ImportDialog.js';

type ImportApi = OverlookApi['import'];
const total = 10_000;
const scanSummary = {
  total,
  newCount: total,
  newBytes: total,
  newRaw: 0,
  newJpg: total,
  newKinds: { raw: 0, jpeg: total },
  newOther: 0,
  newSidecars: 0,
  unmatchedCompanions: 0,
};
const completed = {
  imported: total,
  importedKinds: { jpeg: total },
  moved: 0,
  retained: total,
  duplicates: 0,
  failed: 0,
  cancelled: 0,
  sidecars: 0,
};

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: Error) => void } {
  let resolve = (_value: T): void => undefined;
  let reject = (_error: Error): void => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function mockImport(acceptCancellation = true) {
  const scan = deferred<Awaited<ReturnType<ImportApi['scanFiles']>>>();
  const run = deferred<Awaited<ReturnType<ImportApi['run']>>>();
  const requests: { scan?: string; run?: string; cancellations: (string | undefined)[] } = { cancellations: [] };
  let stageListener: Parameters<ImportApi['onStageProgress']>[0] | undefined;
  let copyListener: Parameters<ImportApi['onCopyProgress']>[0] | undefined;
  let thumbListener: Parameters<ImportApi['onThumbProgress']>[0] | undefined;
  const api = {
    listSources: () => Promise.resolve({ sources: [] }),
    scanFiles: ({ paths, requestId }) => {
      assert.equal(paths.length, total);
      if (requestId !== undefined) requests.scan = requestId;
      return scan.promise;
    },
    run: ({ requestId }) => {
      if (requestId !== undefined) requests.run = requestId;
      return run.promise;
    },
    cancel: ({ requestId }) => {
      requests.cancellations.push(requestId);
      return Promise.resolve({ accepted: acceptCancellation });
    },
    cancelGoogleDrivePick: () => Promise.resolve({}),
    onStageProgress: (listener) => {
      stageListener = listener;
      return () => {
        stageListener = undefined;
      };
    },
    onCopyProgress: (listener) => {
      copyListener = listener;
      return () => {
        copyListener = undefined;
      };
    },
    onThumbProgress: (listener) => {
      thumbListener = listener;
      return () => {
        thumbListener = undefined;
      };
    },
  } satisfies Partial<ImportApi>;
  return {
    api,
    requests,
    scan,
    run,
    stage: (payload: Parameters<NonNullable<typeof stageListener>>[0]) => stageListener?.(payload),
    copy: (payload: Parameters<NonNullable<typeof copyListener>>[0]) => copyListener?.(payload),
    thumb: (payload: Parameters<NonNullable<typeof thumbListener>>[0]) => thumbListener?.(payload),
  };
}

async function update(callback: () => void): Promise<void> {
  await act(() => Promise.resolve().then(callback));
}

async function renderImport(
  t: TestContext,
  mock: ReturnType<typeof mockImport>,
  onComplete?: (result: Awaited<ReturnType<ImportApi['run']>>) => void,
) {
  const previous = Object.getOwnPropertyDescriptor(window, 'overlook');
  Object.defineProperty(window, 'overlook', {
    configurable: true,
    value: {
      import: mock.api,
      photoKit: { cancel: () => Promise.resolve({}) },
      settings: { get: () => Promise.resolve({ settings: defaultSettings }) },
    },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await update(() => root.unmount());
    container.remove();
    if (previous === undefined) Reflect.deleteProperty(window, 'overlook');
    else Object.defineProperty(window, 'overlook', previous);
  });
  const dropped = Array.from({ length: total }, (_, index) => `/source/photo-${String(index)}.jpg`);
  await update(() => {
    root.render(
      <IntlProvider locale="en-US" messages={loadCatalog('en-US')}>
        <AnnouncerProvider>
          <ImportDialog open dropped={dropped} onClose={() => undefined} onDone={() => undefined} onComplete={onComplete} />
        </AnnouncerProvider>
      </IntlProvider>,
    );
  });
  return container;
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === text);
  assert.ok(found, `Expected button ${text}`);
  return found;
}

test('a 10,000-file import shows discovery, checked counts, processing, finalization and completion', async (t) => {
  const mock = mockImport();
  const container = await renderImport(t, mock);
  assert.match(container.textContent ?? '', /Finding files…/u);
  const previewId = mock.requests.scan;
  assert.ok(previewId);
  await update(() => mock.stage({ requestId: previewId, progress: { stage: 'checking', done: 125, total } }));
  assert.match(container.textContent ?? '', /125 \/ 10,000/u);
  await update(() => mock.scan.resolve(scanSummary));
  await update(() => button(container, 'Import 10,000 photos').click());

  const runId = mock.requests.run;
  assert.ok(runId);
  assert.notEqual(runId, previewId);
  assert.match(container.textContent ?? '', /Finding files…/u);
  await update(() => mock.stage({ requestId: previewId, progress: { stage: 'checking', done: 975, total } }));
  assert.doesNotMatch(container.textContent ?? '', /975 \/ 10,000/u);
  await update(() => mock.stage({ requestId: runId, progress: { stage: 'checking', done: 1_000, total } }));
  assert.match(container.textContent ?? '', /1,000 \/ 10,000/u);
  await update(() => mock.stage({ requestId: runId, progress: { stage: 'checking', done: total, total } }));
  assert.match(container.textContent ?? '', /Preparing the import in your library/u);

  await update(() => mock.stage({ requestId: runId, progress: { stage: 'importing', total } }));
  await update(() => mock.copy({ requestId: previewId, done: 9_000, total }));
  assert.equal(container.querySelector('[aria-label="Copying & encrypting"]')?.getAttribute('aria-valuenow'), '0');
  await update(() => {
    mock.copy({ requestId: runId, done: 5_000, total });
    mock.thumb({ requestId: runId, done: 4_000, total });
  });
  assert.equal(container.querySelector('[aria-label="Copying & encrypting"]')?.getAttribute('aria-valuenow'), '5000');
  assert.equal(container.querySelector('[aria-label="Generating thumbnails"]')?.getAttribute('aria-valuenow'), '4000');
  await update(() => mock.stage({ requestId: runId, progress: { stage: 'finalizing' } }));
  assert.match(container.textContent ?? '', /Finalizing import…/u);
  await update(() => mock.run.resolve(completed));
  assert.match(container.textContent ?? '', /All 10,000 photos imported and encrypted/u);
  assert.doesNotMatch(container.textContent ?? '', /Finalizing import…/u);
});

test('cancelling before import starts reports cancellation even when no files were checked', async (t) => {
  const mock = mockImport();
  const container = await renderImport(t, mock);
  await update(() => mock.scan.resolve(scanSummary));
  await update(() => button(container, 'Import 10,000 photos').click());
  await update(() => button(container, 'Cancel').click());
  assert.deepEqual(mock.requests.cancellations, [mock.requests.run]);
  assert.match(container.textContent ?? '', /Cancelling import…/u);
  await update(() => mock.run.resolve({ ...completed, imported: 0, retained: 0, cancelledDuringScan: true }));
  assert.match(container.textContent ?? '', /Import cancelled while checking files/u);
  assert.doesNotMatch(container.textContent ?? '', /All 0 photos/u);
});

test('an unaccepted cancellation leaves Cancel available for the current request', async (t) => {
  const mock = mockImport(false);
  const container = await renderImport(t, mock);
  await update(() => mock.scan.resolve(scanSummary));
  await update(() => button(container, 'Import 10,000 photos').click());
  await update(() => button(container, 'Cancel').click());
  assert.deepEqual(mock.requests.cancellations, [mock.requests.run]);
  assert.equal(button(container, 'Cancel').disabled, false);
  assert.doesNotMatch(container.textContent ?? '', /Cancelling import/u);
});

test('finalization stays visible when the recheck finds no new files', async (t) => {
  const mock = mockImport();
  const container = await renderImport(t, mock);
  await update(() => mock.scan.resolve(scanSummary));
  await update(() => button(container, 'Import 10,000 photos').click());
  const requestId = mock.requests.run;
  assert.ok(requestId);
  await update(() => mock.stage({ requestId, progress: { stage: 'importing', total: 0 } }));
  assert.match(container.textContent ?? '', /Finalizing import…/u);
  await update(() => mock.run.resolve({ ...completed, imported: 0 }));
  assert.match(container.textContent ?? '', /No new files imported/u);
});

test('a failed scan replaces discovery with an error', async (t) => {
  const failedScan = mockImport();
  const scanContainer = await renderImport(t, failedScan);
  await update(() => failedScan.scan.reject(new Error('Source unavailable')));
  assert.match(scanContainer.querySelector('[role="alert"]')?.textContent ?? '', /Could not scan the selected files/u);
});

test('a failed import replaces progress with an error', async (t) => {
  const failedRun = mockImport();
  const runContainer = await renderImport(t, failedRun);
  await update(() => failedRun.scan.resolve(scanSummary));
  await update(() => button(runContainer, 'Import 10,000 photos').click());
  await update(() => failedRun.run.reject(new Error('Journal unavailable')));
  assert.match(runContainer.querySelector('[role="alert"]')?.textContent ?? '', /Import did not finish/u);
});

for (const scenario of [
  { name: 'single MP4', kinds: { video: 1 }, count: 1, media: '1 video', formats: '1 Video' },
  { name: 'single PNG', kinds: { png: 1 }, count: 1, media: '1 photo', formats: '1 PNG' },
  { name: 'mixed PNG and MP4', kinds: { png: 1, video: 1 }, count: 2, media: '1 photo and 1 video', formats: '1 PNG / 1 Video' },
]) {
  test(`${scenario.name}: preview, result, announcement and completion callback use media kinds`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const mock = mockImport();
    const completions: Awaited<ReturnType<ImportApi['run']>>[] = [];
    const container = await renderImport(t, mock, (result) => completions.push(result));
    await update(() => mock.scan.resolve({ ...scanSummary, total: scenario.count, newCount: scenario.count, newKinds: scenario.kinds }));
    assert.match(container.textContent ?? '', new RegExp(scenario.formats, 'u'));
    assert.doesNotMatch(container.textContent ?? '', /RAW|JPG/u);
    await update(() => button(container, `Import ${scenario.media}`).click());
    const result = { ...completed, imported: scenario.count, importedKinds: scenario.kinds, retained: scenario.count };
    await update(() => mock.run.resolve(result));
    assert.ok(container.textContent?.includes(`All ${scenario.media} imported and encrypted.`));
    const announcement = `Import complete: ${scenario.media} imported and encrypted`;
    const liveRegion = () => document.querySelector('[data-testid="screen-reader-announcer-polite"]')?.textContent;
    // Discovery's existing SD-card announcement precedes completion in the queue.
    if (liveRegion() !== announcement) await update(() => t.mock.timers.tick(1000));
    assert.equal(liveRegion(), announcement);
    assert.equal(completions.length, 0, 'completion toast waits until dialog close');
    await update(() => button(container, 'Show in library').click());
    assert.deepEqual(completions, [result]);
    const intl = createIntl({ locale: 'en-US', messages: loadCatalog('en-US') });
    assert.equal(formatImportToast(intl, result), `Imported ${scenario.media}`);
  });
}

test('partial mixed import reports successful kinds, failures and cancellation independently of preview', async (t) => {
  const mock = mockImport();
  let completed = false;
  const container = await renderImport(t, mock, () => {
    completed = true;
  });
  await update(() => mock.scan.resolve({ ...scanSummary, newCount: 4, newKinds: { png: 2, video: 2 } }));
  await update(() => button(container, 'Import 2 photos and 2 videos').click());
  await update(() =>
    mock.run.resolve({
      imported: 1,
      importedKinds: { video: 1 },
      moved: 0,
      retained: 4,
      duplicates: 1,
      failed: 1,
      cancelled: 1,
      sidecars: 0,
    }),
  );
  assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /1 video imported · 1 duplicate · 1 failed · 1 cancelled/u);
  assert.equal(
    document.querySelector('[data-testid="screen-reader-announcer-assertive"]')?.textContent,
    'Import finished: 1 video imported · 1 duplicate · 1 failed · 1 cancelled',
  );
  await update(() => button(container, 'Show in library').click());
  assert.equal(completed, false, 'partial results do not emit a clean-completion toast');
});

test('completion uses successful subset after duplicates rather than the selected mixture', async (t) => {
  const mock = mockImport();
  const container = await renderImport(t, mock);
  await update(() => mock.scan.resolve({ ...scanSummary, newCount: 2, newKinds: { png: 1, video: 1 } }));
  await update(() => button(container, 'Import 1 photo and 1 video').click());
  await update(() => mock.run.resolve({ ...completed, imported: 1, importedKinds: { video: 1 }, duplicates: 1 }));
  assert.match(container.textContent ?? '', /All 1 video imported and encrypted/u);
  assert.doesNotMatch(container.textContent ?? '', /All 1 photo/u);
});
