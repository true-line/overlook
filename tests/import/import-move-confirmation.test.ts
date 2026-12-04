import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  describeImportMoveSource,
  isAbsoluteImportPath,
  isCanonicalImportPath,
  requireMoveImportConfirmation,
} from '../../src/main/import/import-move-confirmation.js';

describe('Move import confirmation detail', () => {
  test('shows a folder or a small selection without omitting paths', () => {
    assert.equal(describeImportMoveSource({ path: '/card' }), 'Requested source folder:\n/card');
    assert.equal(describeImportMoveSource({ files: ['/drop/a.jpg'] }), '1 requested source path:\n/drop/a.jpg');
  });

  test('shows the full selection count with a bounded preview for 1,000 files', () => {
    const files = Array.from({ length: 1_000 }, (_, index) => `/drop/photo-${String(index)}.jpg`);
    assert.deepEqual(describeImportMoveSource({ files }).split('\n'), [
      `${files.length.toLocaleString()} requested source paths:`,
      ...files.slice(0, 3),
      `… and ${(997).toLocaleString()} more`,
    ]);
  });

  test('bounds long paths and escapes embedded line breaks', () => {
    const path = `/drop/${'nested/'.repeat(100)}photo.jpg`;
    const [, shortened, escaped] = describeImportMoveSource({ files: [path, '/drop/line\nbreak.jpg'] }).split('\n');
    assert.match(shortened ?? '', /^\/drop\/.*….*\/photo\.jpg$/u);
    assert.equal(shortened?.length, 96);
    assert.equal(escaped, '/drop/line\\u{a}break.jpg');
  });
});

describe('Move import confirmation boundary', () => {
  test('copy imports do not require destructive authorization', async () => {
    let prompted = false;
    const confirmed = await requireMoveImportConfirmation('copy', { path: '/card' }, () => {
      prompted = true;
      return Promise.resolve(false);
    });
    assert.equal(prompted, false);
    assert.equal(confirmed, true);
  });

  test('returns cancellation unless main confirms the exact Move request', async () => {
    const source = { files: ['/drop/a.jpg', '/drop/b.jpg'] };
    let confirmedSource: unknown;
    assert.equal(await requireMoveImportConfirmation('move', source, undefined, undefined, 'darwin'), false);
    assert.equal(
      await requireMoveImportConfirmation(
        'move',
        source,
        (candidate) => {
          confirmedSource = candidate;
          return Promise.resolve(false);
        },
        undefined,
        'darwin',
      ),
      false,
    );
    assert.deepEqual(confirmedSource, source);
    assert.equal(await requireMoveImportConfirmation('move', source, () => Promise.resolve(true), undefined, 'darwin'), true);
  });

  test('rechecks content admission after a successful native confirmation', async () => {
    let admitted = false;
    await assert.rejects(
      requireMoveImportConfirmation(
        'move',
        { path: '/card' },
        () => Promise.resolve(true),
        () => {
          admitted = true;
          throw new Error('content is locked');
        },
        'darwin',
      ),
      /content is locked/u,
    );
    assert.equal(admitted, true);
  });

  test('rejects relative Move sources before prompting', async () => {
    let prompted = false;
    await assert.rejects(
      requireMoveImportConfirmation('move', { files: ['/drop/a.jpg', '../outside.jpg'] }, () => {
        prompted = true;
        return Promise.resolve(true);
      }),
      /absolute paths/u,
    );
    assert.equal(prompted, false);
  });

  test('Windows Move sources require a drive or UNC root', () => {
    assert.equal(isAbsoluteImportPath('/Pictures', 'win32'), false);
    assert.equal(isAbsoluteImportPath('\\Pictures', 'win32'), false);
    assert.equal(isAbsoluteImportPath('C:Pictures', 'win32'), false);
    assert.equal(isAbsoluteImportPath('C:\\Pictures', 'win32'), true);
    assert.equal(isAbsoluteImportPath('\\\\server\\share\\Pictures', 'win32'), true);
    assert.equal(isCanonicalImportPath('C:/Pictures', 'win32'), true);
    assert.equal(isCanonicalImportPath('C:/Card/../Pictures', 'win32'), false);
  });

  test('rejects non-canonical absolute Move sources before prompting', async () => {
    let prompted = false;
    await assert.rejects(
      requireMoveImportConfirmation('move', { path: '/Volumes/Card/../Users/alice/Pictures/img.jpg' }, () => {
        prompted = true;
        return Promise.resolve(true);
      }),
      /non-canonical segments/u,
    );
    assert.equal(prompted, false);
  });
});
