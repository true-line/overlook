import { queryAll } from '../db/sql.js';
import { archiveLegacyCloudMutation } from './cloud-legacy-journal.js';
import { createActiveProvider } from './active-provider.js';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { canonicalJson } from '../../shared/library/edit-revision.js';
import type { CloudChoice } from '../../shared/backup/cloud-sync-merge.js';
import type { LibraryParts } from '../library/library-parts.js';
import { PhotosRepository } from '../db/photos-repository.js';
import { KeyringRepository } from '../db/keyring-repository.js';
import { createEncryptStream } from '../crypto/envelope.js';
import { CloudCollection } from './cloud-collection.js';
import { CloudObjectStore, type CloudObjectBinding } from './cloud-object-store.js';
import { CloudPublication } from './cloud-publication.js';
import { CloudSyncCoordinator, type CloudRemoteCatalog } from './cloud-sync-coordinator.js';
import { createCloudSyncStateStore, type CloudReview } from './cloud-sync-state.js';
import { snapshotCloudCatalog } from './cloud-catalog-snapshot.js';
import { cloudCatalogSchema, materializeCloudCatalog, projectCloudCatalog } from './cloud-catalog.js';
import { openCloudCatalog } from './cloud-bundle-catalog.js';
import { receiveCloudKeys } from './cloud-key-receive.js';
import { prepareLegacyCloudCatalog, legacyCatalogUnchanged } from './cloud-legacy-catalog.js';
import { cloudLocalIdentity } from './cloud-local-bindings.js';
import { applyAcknowledgedCloudBindings, prepareCloudApply } from './cloud-apply-runtime.js';
import { cloudDigest, type CloudBundle } from './cloud-sync-format.js';
import { sealRecoveryBootstrap } from './recovery-bootstrap.js';
import { CustodyAuthorityRepository } from './custody-authority-repository.js';
import { custodyRemoteRoot } from './custody-handle.js';
import type { CloudRuntimeContext } from './cloud-sync-runtime.js';
import type { CloudBackupManifest } from './cloud-manifest.js';
import { ProviderError, type StorageProvider } from './provider.js';

export interface CloudContextOptions {
  readonly parts: Omit<LibraryParts, 'protected'> & { readonly protected: Pick<LibraryParts['protected'], 'cloudSyncBinding' | 'cancel'> };
  readonly libraryId: string;
  readonly receivedSource?: boolean;
  readonly epoch: () => number;
  readonly admit: () => void;
  readonly changed: (ids: readonly string[], hashes: readonly string[], disclosurePolicyChanged?: boolean) => void;
  readonly review: (review: CloudReview, signal: AbortSignal) => Promise<Readonly<Record<string, CloudChoice>> | null>;
  readonly progress: (done: number, total: number) => void;
}

/** Complete main-process composition, also exercised by two-device tests.
 * The raw adapter is private; engine IO sees only the pinned object facade. */
export async function createCloudSyncContext(
  options: CloudContextOptions,
  rawProvider: StorageProvider,
  signal: AbortSignal,
  uploadSignal: () => AbortSignal,
  admit: () => void,
): Promise<CloudRuntimeContext> {
  options.admit();
  const provider = createActiveProvider({
    registry: {
      get: () => {
        admit();
        return rawProvider;
      },
    },
    activeId: () => rawProvider.id,
    defaultId: () => rawProvider.id,
  });
  const identity = await provider.accountIdentity(signal);
  signal.throwIfAborted();
  admit();
  const { db, keyStore: keys, blobStore: blobs } = options.parts;
  if (options.receivedSource === true) {
    const known = queryAll<{ accountId: string }>(
      db,
      `SELECT account_id AS accountId FROM cloud_sync_state WHERE json_type(state, '$.base') != 'null' OR json_type(state, '$.observed') != 'null'`,
    );
    if (known.length > 0 && !known.some((row) => row.accountId === identity.accountId))
      throw new ProviderError('Reconnect the original pCloud account for this synced library.', 'auth', 'provider', true);
  }
  const store = createCloudSyncStateStore(db, options.libraryId, identity.accountId);
  const masterKey = (): Buffer => {
    admit();
    return keys.masterKeyBytes();
  };
  const state = store.load();
  const staged = Object.fromEntries(Object.values(store.staging()).map((row) => [row.logical, row.binding]));
  const objects = new CloudObjectStore({
    provider,
    objects: { ...state.objects, ...staged },
    signal: uploadSignal,
    identity: (logical) => {
      admit();
      return cloudLocalIdentity(db, logical);
    },
    save: (value) => {
      admit();
      store.update((current) => ({ ...current, objects: value }));
    },
    beginStage: (logical, path) => {
      admit();
      store.beginStage(logical, path);
    },
    settled: (logical, path) => {
      admit();
      store.markStageSettled(logical, path);
    },
    notStarted: (_logical, path) => {
      admit();
      store.clearStaging([path]);
    },
    saveBinding: (logical, binding) => {
      admit();
      store.verifyStage(logical, binding);
    },
  });
  const publication = new CloudPublication({
    provider,
    libraryId: options.libraryId,
    accountId: identity.accountId,
    masterKey,
    loadIntent: () => {
      admit();
      return store.load().intent;
    },
    saveIntent: (intent) => {
      admit();
      store.update((current) => ({ ...current, intent }));
    },
    ownedStaging: () => store.staging(),
    pendingStaging: () => store.stageRows(),
    checkpoint: () => store.load().observed,
  });
  const collection = new CloudCollection({
    provider,
    db,
    store,
    publication,
    libraryId: options.libraryId,
    accountId: identity.accountId,
    masterKey,
    admit,
  });
  const authority = new CustodyAuthorityRepository(db).create({
    providerId: provider.id,
    ...identity,
    remoteRoot: custodyRemoteRoot(options.libraryId),
    createdAt: new Date().toISOString(),
  });
  const snapshot = () => {
    admit();
    return snapshotCloudCatalog(db, options.libraryId);
  };
  const coordinator = new CloudSyncCoordinator({
    store,
    objects,
    publication,
    admit,
    epoch: options.epoch,
    snapshot,
    emptyManifest: () => {
      const catalog = cloudCatalogSchema.parse(snapshot());
      return materializeCloudCatalog(
        {
          ...catalog,
          ...(catalog.scopedMetadata === undefined ? {} : { scopedMetadata: [] }),
          ...(catalog.disclosurePolicy === undefined ? {} : { disclosureOverrides: [] }),
          photos: [],
          albums: [],
          folders: [],
          smartAlbums: [],
          albumTree: [],
          collectionOrder: [],
          hiddenAlbumIds: [],
          editHeads: {},
          editRevisions: [],
          sidecars: [],
          protectedAlbums: [],
          protectedPhotos: [],
          boards: [],
          provenance: [],
          variantFamilies: [],
          activity: [],
        },
        {
          template: new PhotosRepository(db).scopedManifestSnapshot(),
          objects: {},
          generatedAt: new Date().toISOString(),
        },
      );
    },
    legacy: async (scope) => {
      const remote = await prepareLegacyCloudCatalog(
        { provider, db, keys, blobs, store, objects, admit, receivedSource: options.receivedSource === true, progress: options.progress },
        scope,
      );
      if (remote === null && options.receivedSource === true)
        throw new ProviderError(
          'The original cloud library is unavailable in this pCloud account. Reconnect its original account and retry.',
          'auth',
          'provider',
          true,
        );
      return remote;
    },
    legacyUnchanged: (remote, scope) => legacyCatalogUnchanged(provider, remote, scope),
    receive: async (head, bundle, scope) => {
      const master = masterKey();
      try {
        const opened = await openCloudCatalog(bundle, master, scope);
        admit();
        scope.throwIfAborted();
        const before = new Set(keys.listKeys().map((entry) => entry.id));
        const mapping = receiveCloudKeys({
          bootstrap: opened.bootstrap,
          registry: opened.manifest.keyring,
          keys,
          repo: new KeyringRepository(db),
          now: new Date().toISOString(),
        });
        const received = [...mapping.values()].filter((id) => !before.has(id) && keys.hasKey(id));
        if (received.length > 0 && options.parts.scoped !== undefined) {
          await options.parts.scoped.refresh(received);
          admit();
          scope.throwIfAborted();
          const repo = new KeyringRepository(db);
          const ids = [...new Set(received.flatMap((id) => [...repo.photoIds(id)]))];
          if (ids.length > 0) options.changed(ids, []);
        }
        return { head, bundle, manifest: opened.manifest, contents: opened.contents };
      } finally {
        master.fill(0);
      }
    },
    review: options.review,
    prepareApply: (merged, remote, scope) =>
      prepareCloudApply(
        {
          db,
          blobs,
          keys,
          scoped: options.parts.scoped,
          protected: options.parts.protected,
          provider,
          objects,
          store,
          authorityId: authority.id,
          admit,
          changed: options.changed,
        },
        merged,
        remote,
        scope,
      ),
    acknowledgeStorage: (bindings) => {
      applyAcknowledgedCloudBindings(db, bindings, authority.id);
      archiveLegacyCloudMutation(db, provider.id, identity.accountId, options.libraryId);
    },
    seal: (manifest, bindings, parent, scope) => sealVersion(manifest, bindings, parent, scope),
    pendingObjects: async (bindings, scope) => {
      await collection.retireUnused(new Set(Object.values(bindings).map((binding) => binding.path)), scope);
      const used = new Set(Object.values(bindings).map((binding) => binding.path));
      return store
        .stageRows()
        .filter((row) => !used.has(row.path))
        .map(({ logical, path }) => ({ logical, path }));
    },
    filterCleanupDebt: (versions, scope) => collection.filterDebt(versions, scope),
  });
  async function sealVersion(
    manifest: CloudBackupManifest,
    bindings: CloudBundle['objects'],
    parent: CloudRemoteCatalog | null,
    scope: AbortSignal,
  ) {
    const selected: Record<string, CloudObjectBinding> = {};
    const wanted = new Set([
      ...manifest.photos
        .filter((photo) => !('coverage' in photo))
        .map((photo) => `blobs/${photo.contentHash.slice(0, 2)}/${photo.contentHash}`),
      ...manifest.sidecars.map((row) => row.blobPath),
      ...manifest.protectedPhotos.flatMap((photo) => photo.objects.map((object) => object.path)),
    ]);
    const owned = store.staging();
    for (const logical of wanted) {
      scope.throwIfAborted();
      admit();
      const binding = bindings[logical];
      if (binding === undefined) throw new ProviderError('Cloud publication is missing verified ciphertext.', 'corrupt', 'object');
      if (
        canonicalJson(binding) !== canonicalJson(parent?.bundle.objects[logical] ?? null) &&
        canonicalJson(owned[binding.path]?.binding ?? null) !== canonicalJson(binding)
      ) {
        await objects.restage(logical, binding);
        const restaged = objects.lookup(logical);
        if (restaged === undefined) throw new Error('Cloud restaging was not recorded.');
        selected[logical] = restaged;
      } else selected[logical] = binding;
    }
    const compiled = materializeCloudCatalog(projectCloudCatalog(manifest), {
      template: new PhotosRepository(db).scopedManifestSnapshot(),
      objects: selected,
      generatedAt: manifest.generatedAt,
    });
    const sealed = await buffer(
      Readable.from([JSON.stringify(compiled)]).pipe(createEncryptStream(keys.currentKey(), { photoId: 'manifest' })),
    );
    scope.throwIfAborted();
    admit();
    const master = masterKey();
    try {
      const bootstrap = sealRecoveryBootstrap(
        {
          schema: 2,
          libraryId: options.libraryId,
          generatedAt: compiled.generatedAt,
          manifestGeneration: (parent?.head.generation ?? 0) + 1,
          manifestSha256: cloudDigest(sealed),
          previousManifest:
            parent === null
              ? null
              : { generation: parent.head.generation, sha256: cloudDigest(Buffer.from(parent.bundle.manifest, 'base64')) },
          keys: keys.exportWrappedKeys(),
        },
        master,
      );
      return {
        bootstrap: bootstrap.toString('base64'),
        manifest: sealed.toString('base64'),
        objects: selected,
        contents: projectCloudCatalog(compiled),
        compiled,
      };
    } finally {
      master.fill(0);
    }
  }
  let registered = false;
  const beforeRun = async (interactive: boolean, scope: AbortSignal): Promise<'ready' | 'conflict'> => {
    const result = await coordinator.beforeRun(interactive, scope);
    registered = result === 'ready';
    return result;
  };
  return {
    ensureWritable: async (scope) => {
      if (!registered && (await beforeRun(false, scope)) !== 'ready')
        throw new ProviderError('Review cloud changes before uploading.', 'transient', 'object', true);
    },
    accountId: identity.accountId,
    objects,
    coordinator: { beforeRun, publish: (manifest, scope) => coordinator.publish(manifest, scope) },
    versioned: () => store.load().observed !== null,
    remove: (logical, scope) => collection.remove(logical, scope),
    collect: (scope) => collection.collect(scope),
  };
}
