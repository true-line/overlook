import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { createActivityFacade } from '../../src/main/activity/activity-publication.js';
import { openLibraryDatabase } from '../../src/main/db/database.js';
import { ProtectedPhotoMigrationRepository } from '../../src/main/db/protected-photo-migration-repository.js';
import { PhotosRepository } from '../../src/main/db/photos-repository.js';
import { HistoryService } from '../../src/main/history/history-service.js';
import { registerAlbumRecommendationHandlers } from '../../src/main/library/album-recommendation-ipc.js';
import { LibraryService } from '../../src/main/library/library-service.js';
import { channels } from '../../src/shared/ipc/channels.js';
import { createInvoker } from '../../src/shared/ipc/registry.js';
import type { PhotoInsert } from '../../src/shared/library/types.js';
import { fakeRegistrar } from '../ipc/fake-registrar.js';

const date = '2026-07-01T12:00:00.000Z';

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'overlook-album-recommendations-'));
  const path = join(directory, 'library.db');
  const dbKey = randomBytes(32);
  const db = openLibraryDatabase({ path, dbKey });
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.prepare('INSERT INTO keys (id, wrapped_key, created_at) VALUES (1, ?, ?), (2, ?, ?)').run('fixture', date, 'locked', date);
  db.prepare('UPDATE keys SET material_present = 0 WHERE id = 2').run();
  const photos = new PhotosRepository(db);
  const library = new LibraryService(db, { libraryChanged() {}, pendingCountChanged() {} });
  const activity = createActivityFacade(db, () => {});
  const history = new HistoryService(db, library);
  let sequence = 0;
  function add(id: string, overrides: Partial<PhotoInsert> = {}): void {
    photos.insert({
      id,
      fileName: id + '.jpg',
      fileKind: 'jpeg',
      width: 10,
      height: 10,
      bytes: 100,
      contentHash: String(++sequence).padStart(64, '0'),
      camera: null,
      lens: null,
      iso: null,
      aperture: null,
      shutter: null,
      focalLength: null,
      takenAt: null,
      gpsLat: null,
      gpsLon: null,
      place: null,
      importedAt: date,
      importSource: 'fixture',
      keyId: 1,
      ...overrides,
    });
  }
  const recommendations = library.albumRecommendations;
  const first = (id: string) => recommendations.list([id], true)[0]?.matches[0];
  return {
    db,
    path,
    dbKey,
    library,
    recommendations,
    activity,
    history,
    add,
    first,
    tagAlbum: (id: string, tags: string[]) => library.setAlbumTags(id, tags, () => 'tag-' + String(++sequence)),
  };
}

test('labeled album holdout covers tag and corroborated capture matches and abstains on weak or tied evidence', (t) => {
  const { library, add, first, tagAlbum, recommendations } = setup(t);
  library.createAlbum('trips', 'Trips', { kind: 'folder' });
  library.createAlbum('kyoto', 'Kyoto', { kind: 'album', parentId: 'trips' });
  library.createAlbum('coast', 'Coast');
  library.createAlbum('named', 'Print candidates');
  library.createAlbum('weak', 'Single photo');
  library.createAlbum('ambiguous-one', 'Wedding edits');
  library.createAlbum('ambiguous-two', 'Wedding proofs');
  tagAlbum('named', ['Print queue']);
  tagAlbum('ambiguous-one', ['Wedding']);
  tagAlbum('ambiguous-two', ['Wedding']);
  for (const id of ['kyoto-a', 'kyoto-b', 'kyoto-heldout']) add(id, { importedKeywords: ['Gion night'] });
  library.addToAlbum('kyoto', ['kyoto-a', 'kyoto-b']);
  for (const id of ['coast-a', 'coast-b', 'coast-heldout']) add(id, { takenAt: date, place: 'Point Reyes' });
  library.addToAlbum('coast', ['coast-a', 'coast-b']);
  add('same-date', { takenAt: date, place: 'Kyoto' });
  add('print-heldout', { userTags: ['Print queue'] });
  add('tied', { userTags: ['Wedding'] });
  add('single-support', { userTags: ['Bonsai'] });
  add('single-heldout', { userTags: ['Bonsai'] });
  library.addToAlbum('weak', ['single-support']);
  const expected = new Map([
    ['kyoto-heldout', 'kyoto'],
    ['coast-heldout', 'coast'],
    ['print-heldout', 'named'],
    ['same-date', null],
    ['tied', null],
    ['single-heldout', null],
  ]);
  const rows = recommendations.list([...expected.keys()], false);
  assert.deepEqual(new Map(rows.map(({ photoId, matches }) => [photoId, matches[0]?.albumId ?? null])), expected);
  assert.deepEqual(first('kyoto-heldout'), {
    albumId: 'kyoto',
    name: 'Kyoto',
    path: ['Trips'],
    reason: { kind: 'member-tag', tag: 'Gion night', count: 2 },
  });
  assert.deepEqual(first('coast-heldout')?.reason, { kind: 'capture', place: 'Point Reyes', count: 2 });
});

test('hidden, trashed and missing-key photos cannot contribute or receive recommendations', (t) => {
  const { library, add, first, tagAlbum } = setup(t);
  library.createAlbum('target', 'Garden');
  library.createAlbum('hidden', 'Hidden');
  library.setAlbumVisibility('hidden', false);
  tagAlbum('target', ['Magnolia']);
  tagAlbum('hidden', ['Water garden']);
  add('locked', { userTags: ['Magnolia'], keyId: 2 });
  add('trashed', { userTags: ['Magnolia'] });
  add('hidden', { userTags: ['Magnolia'] });
  add('hidden-destination', { userTags: ['Water garden'] });
  library.deletePhotos(['trashed']);
  library.addToAlbum('hidden', ['hidden']);
  for (const id of ['locked', 'trashed', 'hidden', 'hidden-destination']) assert.equal(first(id), undefined);
});

test('dismissal survives reopening and clears when its album is deleted', (t) => {
  const { path, dbKey, library, add, first, tagAlbum, recommendations } = setup(t);
  library.createAlbum('garden', 'Garden');
  tagAlbum('garden', ['Magnolia']);
  add('sample', { userTags: ['Magnolia'] });
  assert.equal(first('sample')?.albumId, 'garden');
  assert.equal(recommendations.setDismissed('sample', 'garden', true), true);
  assert.equal(first('sample'), undefined);
  const reopened = openLibraryDatabase({ path, dbKey });
  try {
    const second = new LibraryService(reopened, { libraryChanged() {}, pendingCountChanged() {} });
    assert.deepEqual(second.albumRecommendations.list(['sample'], true)[0]?.matches, []);
    assert.equal(second.albumRecommendations.setDismissed('sample', 'garden', false), true);
    assert.equal(first('sample')?.albumId, 'garden');
    assert.equal(recommendations.setDismissed('sample', 'garden', true), true);
    library.deleteAlbum('garden');
    assert.deepEqual(reopened.prepare('SELECT album_id FROM album_recommendation_dismissals').all(), []);
  } finally {
    reopened.close();
  }
});

test('recommendation IPC rejects stale scope and target, and exact Undo leaves other memberships intact', async (t) => {
  const { library, activity, history, add, tagAlbum } = setup(t);
  library.createAlbum('source', 'Source');
  library.createAlbum('target', 'Garden');
  tagAlbum('target', ['Magnolia']);
  add('one', { userTags: ['Magnolia'] });
  add('two', { userTags: ['Magnolia'] });
  library.addToAlbum('source', ['one']);
  let epoch = 1;
  let libraryId = 'first';
  const transport = fakeRegistrar();
  registerAlbumRecommendationHandlers(
    {
      activeLibraryId: () => libraryId,
      authorizationEpoch: () => epoch,
      requireContentAccess: () => {},
      getLibrary: () => library,
      getHistory: () => history,
      getActivity: () => activity,
    },
    transport.registrar,
  );
  const request = createInvoker(channels.albumRecommendations, transport.invoke);
  const addToAlbum = createInvoker(channels.albumRecommendationAdd, transport.invoke);
  const undo = createInvoker(channels.albumRecommendationUndo, transport.invoke);
  const { scope } = await request({ libraryId, photoIds: ['one', 'two'] });
  assert.ok(scope);
  const action = { scope, mode: 'review' as const, albumId: 'target', name: 'Garden', photoIds: ['one', 'two'] };
  libraryId = 'second';
  assert.deepEqual(await request({ libraryId: 'first', photoIds: ['one'] }), { scope: null, results: [] });
  assert.deepEqual(await addToAlbum(action), { added: 0, skipped: 2, undoId: null });
  assert.deepEqual([...(library.albumMembership('target', ['one', 'two'])?.values() ?? [])], [false, false]);
  libraryId = 'first';
  epoch += 1;
  assert.deepEqual(await addToAlbum(action), { added: 0, skipped: 2, undoId: null });
  const next = await request({ libraryId, photoIds: ['one', 'two'] });
  assert.ok(next.scope);
  library.renameAlbum('target', 'Renamed');
  assert.equal((await addToAlbum({ ...action, scope: next.scope })).added, 0);
  library.addToAlbum('target', ['two']);
  const changed = await addToAlbum({ ...action, scope: next.scope, name: 'Renamed' });
  assert.equal(changed.added, 1);
  assert.equal(changed.skipped, 1);
  assert.ok(changed.undoId);
  assert.deepEqual(await undo({ scope: next.scope, recordId: 'unrelated' }), { applied: false });
  assert.deepEqual(await undo({ scope: next.scope, recordId: changed.undoId }), { applied: true });
  assert.deepEqual([...(library.albumMembership('target', ['one', 'two'])?.values() ?? [])], [false, true]);
  assert.deepEqual([...(library.albumMembership('source', ['one'])?.values() ?? [])], [true]);
});

test('protection removes dismissal state and suppresses the source and its evidence immediately', (t) => {
  const { db, library, add, first, tagAlbum, recommendations } = setup(t);
  library.createAlbum('wildflowers', 'Wildflowers');
  library.createAlbum('prints', 'Prints');
  tagAlbum('prints', ['Print me']);
  add('wild-one', { userTags: ['Spring orchid', 'Print me'], contentHash: 'a'.repeat(64) });
  add('wild-two', { userTags: ['Spring orchid'] });
  add('loose', { userTags: ['Spring orchid'] });
  library.addToAlbum('wildflowers', ['wild-one', 'wild-two']);
  assert.equal(first('loose')?.albumId, 'wildflowers');
  assert.equal(recommendations.setDismissed('wild-one', 'prints', true), true);
  db.prepare(
    "INSERT INTO protected_album_records (album_id, record_version, migration_state, credential_generation, metadata_generation, credential_record, sealed_metadata, created_at, updated_at) VALUES ('p', 1, 'active', 1, 1, x'01', x'02', ?, ?)",
  ).run(date, date);
  new ProtectedPhotoMigrationRepository(db).prepare({
    migrationId: 'migration',
    operation: 'protect',
    sourceAlbumId: null,
    targetAlbumId: 'p',
    items: [
      {
        photoId: 'wild-one',
        sourceBlobRef: 'a'.repeat(64),
        targetBlobRef: 'b'.repeat(64),
        sealedTargetMetadata: Buffer.from('sealed'),
        hasThumb: false,
        hasMid: false,
      },
    ],
  });
  assert.deepEqual(recommendations.list(['wild-one'], true), []);
  assert.equal(first('loose'), undefined);
  assert.deepEqual(db.prepare('SELECT album_id FROM album_recommendation_dismissals').all(), []);
});

test('Unicode album tag keys match photo tags and bounded phrase noise does not hide an exact album tag', (t) => {
  const { library, add, first, tagAlbum } = setup(t);
  for (const [id, tag] of [
    ['summer', 'Été'],
    ['orchids', 'Orchid'],
    ['camp', 'Camp'],
  ] as const) {
    library.createAlbum(id, id);
    tagAlbum(id, [tag]);
  }
  add('summer-photo', { importedKeywords: ['été'] });
  assert.equal(first('summer-photo')?.albumId, 'summer');
  for (let index = 0; index < 98; index += 1) {
    add('noise-' + String(index), { importedKeywords: ['Orchid show', 'Camp'] });
  }
  add('orchid-photo', { importedKeywords: ['Orchid'] });
  assert.equal(first('orchid-photo')?.albumId, 'orchids');
  assert.equal(first('noise-0'), undefined, 'an observed common exact tag remains ineligible');
});

test('review confirms only the current top match and standard Undo suppresses that acceptance for the session', async (t) => {
  const { library, activity, history, add, first, tagAlbum, recommendations } = setup(t);
  library.createAlbum('a', 'A');
  library.createAlbum('b', 'B');
  tagAlbum('b', ['Print candidate']);
  add('subject', { userTags: ['Orchid festival', 'Print candidate'] });
  assert.equal(first('subject')?.albumId, 'b');
  const transport = fakeRegistrar();
  registerAlbumRecommendationHandlers(
    {
      activeLibraryId: () => 'library',
      authorizationEpoch: () => 0,
      requireContentAccess: () => {},
      getLibrary: () => library,
      getHistory: () => history,
      getActivity: () => activity,
    },
    transport.registrar,
  );
  const addRecommendation = createInvoker(channels.albumRecommendationAdd, transport.invoke);
  const action = { scope: { libraryId: 'library', epoch: 0 }, albumId: 'b', name: 'B', photoIds: ['subject'] };
  for (let index = 0; index < 5; index += 1) {
    const id = 'member-' + String(index);
    add(id, { userTags: ['Orchid festival'] });
    library.addToAlbum('a', [id]);
  }
  assert.deepEqual(
    recommendations.list(['subject'], true)[0]?.matches.map(({ albumId }) => albumId),
    ['a', 'b'],
  );
  assert.deepEqual(await addRecommendation({ ...action, mode: 'review' }), { added: 0, skipped: 1, undoId: null });
  const added = await addRecommendation({ ...action, mode: 'inspector' });
  assert.equal(added.added, 1);
  assert.ok(added.undoId);
  assert.equal((await history.undo('edit-menu-undo')).applied, true);
  assert.deepEqual(
    recommendations.list(['subject'], true)[0]?.matches.map(({ albumId }) => albumId),
    ['a'],
  );
  assert.deepEqual([...(library.albumMembership('b', ['subject'])?.values() ?? [])], [false]);
});
