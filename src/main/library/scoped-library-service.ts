import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';

import type { BlobStore } from '../blobs/blob-store.js';
import type { KeyStore } from '../crypto/keystore.js';
import type { ScopedMetadata } from '../crypto/scoped-metadata.js';
import type { ScopedMetadataService } from '../crypto/scoped-metadata-service.js';
import type { ScopedKeyringTasks } from '../crypto/scoped-keyring-tasks.js';
import type { PhotosRepository } from '../db/photos-repository.js';
import type { ScopedMetadataKind, ScopedMetadataRepository } from '../db/scoped-metadata-repository.js';
import type { PhotoInsert, PhotoRecord } from '../../shared/library/types.js';

export type ScopedPhotoInput = Omit<PhotoInsert, 'keyId' | 'contentHash' | 'bytes' | 'derivativeKey' | 'variantSourceId' | 'assetOwnerId'>;
export interface ScopedDocumentChange {
  readonly id: string;
  readonly update: (document: ScopedMetadata) => ScopedMetadata;
}

/** Main owns key choice, opaque addresses, publication and lifecycle. */
export class ScopedLibraryService {
  constructor(
    private readonly options: {
      readonly db: BetterSqlite3.Database;
      readonly keys: KeyStore;
      readonly metadata: ScopedMetadataService;
      readonly repository: ScopedMetadataRepository;
      readonly photos: PhotosRepository;
      readonly blobs: BlobStore;
      readonly ready: Promise<void>;
      readonly tasks: ScopedKeyringTasks;
      readonly mint: (kind: ScopedMetadataKind) => { readonly id: number };
      readonly changed: (photoIds: readonly string[], membership?: 'library' | 'none') => void;
    },
  ) {}

  createSpace(id: string, document: ScopedMetadata): Promise<{ readonly id: string; readonly keyId: number }> {
    return this.options.tasks.perform(async (signal) => {
      if (this.options.repository.get('space', id) !== undefined) throw new Error('scoped space already exists');
      const keyId = this.options.mint('space').id;
      await this.options.metadata.put('space', id, keyId, document, signal);
      this.options.changed([]);
      return { id, keyId };
    });
  }

  createItem(input: ScopedPhotoInput, plaintext: Readable, spaceId?: string): Promise<PhotoRecord> {
    return this.options.tasks
      .perform(async (signal) => {
        await this.options.ready;
        signal.throwIfAborted();
        if (this.options.photos.get(input.id) !== undefined) throw new Error('scoped item already exists');
        const validateSpace = this.spaceBinding(spaceId);
        const keyId = this.options.mint('item').id;
        const key = this.options.keys.migrationKey(keyId);
        if (key === undefined) throw new Error('scoped write custody is unavailable');
        const ref = randomBytes(32).toString('hex');
        let published = false;
        try {
          const original = await this.options.blobs.putScopedOriginal(plaintext, key, input.id, ref, signal);
          published = true;
          signal.throwIfAborted();
          validateSpace();
          await this.options.metadata.insertPhoto(
            { ...input, keyId, contentHash: original.contentHash, bytes: original.bytes },
            keyId,
            spaceId,
            { blobRef: ref, signal },
          );
          const photo = this.options.photos.get(input.id);
          if (photo === undefined) throw new Error('scoped item publication failed');
          this.options.changed([input.id], 'library');
          return photo;
        } finally {
          // A failed/late catalog commit is not proof that publication did not happen.
          // Delete only the successfully authenticated object with no catalog owner.
          if (published) {
            let unowned = false;
            try {
              unowned = this.options.repository.ownerForRef(ref) === undefined;
            } catch {
              /* Ambiguous custody is retained. */
            }
            if (unowned) await this.options.blobs.deleteScopedOriginal(ref);
          }
        }
      })
      .finally(() => plaintext.destroy());
  }

  /** A batch seals everything first, then publishes alongside ordinary mutations atomically. */
  updateItems<T>(
    changes: readonly ScopedDocumentChange[],
    commitOther: () => T,
    options: { readonly notify?: boolean; readonly completed?: (result: T) => void } = {},
  ): Promise<T> {
    return this.options.tasks.perform(async (signal) => {
      const publish: Array<() => void> = [];
      for (const change of changes) {
        const { row, document } = await this.options.metadata.readBound('item', change.id, signal);
        const keyId = this.writeKey('item', change.id);
        publish.push(await this.options.metadata.preparePut('item', change.id, keyId, change.update(document), signal, row));
      }
      signal.throwIfAborted();
      const result = this.options.db.transaction(() => {
        for (const write of publish) write();
        return commitOther();
      })();
      if (options.notify !== false) this.options.changed(changes.map((change) => change.id));
      options.completed?.(result);
      return result;
    });
  }

  updateSpace(id: string, update: (document: ScopedMetadata) => ScopedMetadata): Promise<void> {
    return this.options.tasks.perform(async (signal) => {
      const { row, document } = await this.options.metadata.readBound('space', id, signal);
      const publish = await this.options.metadata.preparePut('space', id, this.writeKey('space', id), update(document), signal, row);
      publish();
      this.options.changed([]);
    });
  }

  private writeKey(kind: ScopedMetadataKind, id: string): number {
    const row = this.options.repository.get(kind, id);
    if (row === undefined) throw new Error('scoped metadata does not exist');
    return this.options.keys.migrationKey(row.keyId) === undefined ? this.options.mint(kind).id : row.keyId;
  }

  private spaceBinding(spaceId: string | undefined): () => void {
    if (spaceId === undefined) return () => undefined;
    const row = this.options.repository.get('space', spaceId);
    const key = row === undefined ? undefined : this.options.keys.resolver()(row.keyId);
    if (row === undefined || key === undefined || this.options.repository.projection('space', spaceId) === undefined)
      throw new Error('scoped space custody is unavailable');
    return () => {
      if (this.options.keys.resolver()(row.keyId) !== key || !this.options.repository.get('space', spaceId)?.sealed.equals(row.sealed))
        throw new Error('scoped space custody changed during creation');
    };
  }
}
