import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { z } from 'zod';
import { markDirty } from '../backup/sync-ledger.js';
import type { PhotosRepository } from '../db/photos-repository.js';
import { queryGet } from '../db/sql.js';
import type { ScopedLibraryService } from './scoped-library-service.js';

interface Change {
  readonly id: string;
  readonly before: boolean;
  readonly favorite: boolean;
  readonly metadataVersion: number;
  readonly scoped: boolean;
}
interface Plan {
  readonly changes: readonly Change[];
  readonly missing: number;
}
export interface FavoriteResult {
  readonly favorite: boolean;
  readonly pendingCount: number;
}
export interface FavoritesResult {
  readonly updated: number;
  readonly missing: number;
  readonly pendingCount: number;
  readonly changes: readonly { readonly id: string; readonly favorite: boolean }[];
}

/** Sealing happens before the synchronous state/Activity/Undo transaction. */
export class LibraryFavorites {
  constructor(
    private readonly db: BetterSqlite3.Database,
    private readonly photos: PhotosRepository,
    private readonly changed: (ids: readonly string[], pendingCount: number) => void,
    private readonly scoped?: ScopedLibraryService,
  ) {}

  state(id: string): boolean | undefined {
    const photo = this.photos.get(id);
    return photo === undefined || (this.photos.scopedOriginalRef(id) !== undefined && photo.locked) ? undefined : photo.favorite;
  }

  toggleFavorite(id: string, record?: (result: FavoriteResult) => void): Promise<FavoriteResult> {
    const plan = this.plan([{ photoId: id }], true);
    const first = plan.changes[0];
    if (first === undefined) throw new Error(`photo ${id} does not exist`);
    return this.publish(plan, () => ({ favorite: first.favorite, pendingCount: this.photos.pendingCount() }), record);
  }

  toggleFavorites(ids: readonly string[], record?: (result: FavoritesResult) => void): Promise<FavoritesResult> {
    const plan = this.plan(
      [...new Set(ids)].map((photoId) => ({ photoId })),
      false,
    );
    return this.publish(
      plan,
      () => ({
        updated: plan.changes.length,
        missing: plan.missing,
        pendingCount: this.photos.pendingCount(),
        changes: plan.changes.map(({ id, favorite }) => ({ id, favorite })),
      }),
      record,
    );
  }

  set(changes: readonly { readonly photoId: string; readonly favorite: boolean }[], record?: () => void): Promise<number> {
    return this.publish(this.plan(changes, true), () => this.photos.pendingCount(), record);
  }

  private plan(requests: readonly { readonly photoId: string; readonly favorite?: boolean }[], strict: boolean): Plan {
    const changes: Change[] = [];
    let missing = 0;
    for (const { photoId: id, favorite } of requests) {
      const photo = this.photos.get(id);
      const scoped = this.photos.scopedOriginalRef(id) !== undefined;
      if (photo === undefined || (scoped && photo.locked)) {
        if (strict) throw new Error(`photo ${id} does not exist or its metadata custody is unavailable`);
        missing++;
        continue;
      }
      const target = favorite ?? !photo.favorite;
      if (target !== photo.favorite)
        changes.push({ id, before: photo.favorite, favorite: target, metadataVersion: photo.metadataVersion, scoped });
    }
    return { changes, missing };
  }

  private async publish<T>(plan: Plan, result: () => T, record?: (result: T) => void): Promise<T> {
    const publish = (): T => {
      for (const change of plan.changes.filter((entry) => !entry.scoped)) {
        const updated = queryGet<{ id: string }>(
          this.db,
          `UPDATE photos SET favorite = @favorite WHERE id = @id AND favorite = @before AND metadata_version = @metadataVersion
            AND id IN (SELECT id FROM main.ordinary_visible_photos) RETURNING id`,
          { id: change.id, favorite: Number(change.favorite), before: Number(change.before), metadataVersion: change.metadataVersion },
        );
        if (updated === undefined) throw new Error('photo favorite changed before publication');
        markDirty(this.db, change.id);
      }
      const value = result();
      record?.(value);
      return value;
    };
    const completed = (): void => {
      if (plan.changes.length > 0)
        this.changed(
          plan.changes.map(({ id }) => id),
          this.photos.pendingCount(),
        );
    };
    const changes = plan.changes
      .filter((entry) => entry.scoped)
      .map((change) => ({
        id: change.id,
        update: (document: unknown) => {
          const current = z.record(z.string(), z.json()).parse(document);
          if ((current['favorite'] ?? false) !== change.before || (current['metadataVersion'] ?? 1) !== change.metadataVersion)
            throw new Error('photo favorite changed before publication');
          return { ...current, favorite: change.favorite };
        },
      }));
    if (changes.length > 0) {
      if (this.scoped === undefined) throw new Error('scoped metadata publication is unavailable');
      return this.scoped.updateItems(changes, publish, { notify: false, completed });
    }
    const value = this.db.transaction(publish)();
    completed();
    return value;
  }
}
