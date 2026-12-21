import type { BackupManifestPhotoV2 } from './backup-manifest.js';

type MetadataFacts = Pick<
  BackupManifestPhotoV2,
  'id' | 'title' | 'description' | 'userTags' | 'importedKeywords' | 'suppressedKeywords' | 'metadataVersion'
>;

/** Cloud catalogs explicitly carry empty user metadata; durable snapshots omit
 * those defaults. Compare their facts, keeping every non-default value and
 * revision counter in the verified projection. */
export function restoredPhotoFacts<T extends MetadataFacts>(photo: T) {
  return {
    ...photo,
    title: photo.title ?? null,
    description: photo.description ?? null,
    userTags: photo.userTags ?? [],
    importedKeywords: photo.importedKeywords ?? [],
    suppressedKeywords: photo.suppressedKeywords ?? [],
    metadataVersion: photo.metadataVersion ?? 1,
  };
}
