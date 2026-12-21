import { z } from 'zod';
import { mergeCloudSequence } from './cloud-sequence.js';
import { canonicalJson } from '../library/edit-revision.js';

export const cloudValueSchema = z.json();
export type CloudValue = z.output<typeof cloudValueSchema>;
export const cloudChoiceSchema = z.enum(['local', 'cloud']);
export type CloudChoice = z.output<typeof cloudChoiceSchema>;
export const cloudConflictSchema = z.strictObject({
  id: z.string().min(1),
  path: z.array(z.string()).readonly(),
  reason: z.enum(['field', 'delete-review', 'delete-edit', 'identity', 'order', 'edit-head']),
  local: cloudValueSchema.nullable(),
  cloud: cloudValueSchema.nullable(),
  localPresent: z.boolean(),
  cloudPresent: z.boolean(),
});
export type CloudConflict = z.output<typeof cloudConflictSchema>;
type Value = CloudValue | undefined;
type ObjectValue = { [key: string]: CloudValue };
const object = (value: Value): value is ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value);
const equal = (left: Value, right: Value): boolean =>
  left === undefined || right === undefined ? left === right : canonicalJson(left) === canonicalJson(right);
const listKey: Readonly<Record<string, readonly string[]>> = {
  photos: ['id'],
  albums: ['id'],
  folders: ['id'],
  smartAlbums: ['id'],
  albumTree: ['albumId'],
  boards: ['id'],
  editRevisions: ['id'],
  provenance: ['photoId'],
  variantFamilies: ['contentHash'],
  protectedFamilies: ['id'],
  scopedFamilies: ['kind', 'id'],
  protectedAlbums: ['id'],
  protectedPhotos: ['id'],
  activity: ['eventId'],
  sidecars: ['photoId', 'ownerId', 'role', 'hash'],
  keyring: ['keyRef', 'version'],
};
/** A protected credential and its opaque photo inventory are one family;
 * concurrent versions cannot be spliced without knowing their private keys. */
function protectedFamilies(value: ObjectValue): CloudValue[] {
  const albums = value['protectedAlbums'] ?? [];
  const photos = value['protectedPhotos'] ?? [];
  if (!Array.isArray(albums) || !Array.isArray(photos)) throw new Error('Invalid protected cloud inventory.');
  const byAlbum = new Map<string, Array<ObjectValue & { id: string }>>();
  const records: Array<ObjectValue & { id: string }> = [];
  for (const album of albums) {
    if (!object(album) || typeof album['id'] !== 'string' || byAlbum.has(album['id'])) throw new Error('Invalid protected cloud identity.');
    byAlbum.set(album['id'], []);
    records.push({ ...album, id: album['id'] });
  }
  const identities = new Set<string>();
  for (const photo of photos) {
    if (!object(photo) || typeof photo['id'] !== 'string' || typeof photo['albumId'] !== 'string' || identities.has(photo['id']))
      throw new Error('Invalid protected cloud identity.');
    const family = byAlbum.get(photo['albumId']);
    if (family === undefined) throw new Error('Protected cloud photo has no collection.');
    identities.add(photo['id']);
    family.push({ ...photo, id: photo['id'] });
  }
  return records.map((album) => ({
    id: album.id,
    album,
    photos: [...(byAlbum.get(album.id) ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
  }));
}
/** Sealed item metadata and its original binding are indivisible. */
function scopedFamilies(value: ObjectValue): CloudValue[] {
  const metadata = value['scopedMetadata'] ?? [],
    photos = value['photos'] ?? [];
  if (!Array.isArray(metadata) || !Array.isArray(photos)) throw new Error('Invalid scoped cloud inventory.');
  const byId = new Map<string, CloudValue>();
  for (const photo of photos) {
    if (!object(photo) || typeof photo['id'] !== 'string') throw new Error('Invalid cloud photo identity.');
    byId.set(photo['id'], photo);
  }
  return metadata.map((entry) => {
    if (!object(entry) || typeof entry['objectId'] !== 'string' || (entry['kind'] !== 'item' && entry['kind'] !== 'space'))
      throw new Error('Invalid scoped cloud identity.');
    const photo = entry['kind'] === 'item' ? byId.get(entry['objectId']) : undefined;
    if (entry['kind'] === 'item' && photo === undefined) throw new Error('Scoped cloud item has no placeholder.');
    return { id: entry['objectId'], kind: entry['kind'] ?? null, metadata: entry, ...(photo === undefined ? {} : { photo }) };
  });
}

function photoIdentity(value: CloudValue): string {
  return object(value) && typeof value['id'] === 'string' ? value['id'] : '';
}

function ordinaryPhotos(value: ObjectValue): CloudValue[] {
  const families = scopedFamilies(value);
  const ids = new Set(
    families
      .filter(object)
      .filter((row) => row['kind'] === 'item')
      .map((row) => row['id']),
  );
  const photos = value['photos'] ?? [];
  if (!Array.isArray(photos)) throw new Error('Invalid cloud photo inventory.');
  return photos.filter((photo) => object(photo) && !ids.has(photo['id']));
}
const setFields = new Set(['userTags', 'importedKeywords', 'suppressedKeywords', 'tags', 'hiddenAlbumIds']);
function disclosureScopeKey(scope: CloudValue, id: CloudValue): string {
  return JSON.stringify([scope, id]);
}
function disclosureScopeKeys(value: ObjectValue): ReadonlySet<string> {
  const result = new Set<string>();
  for (const field of ['photos', 'protectedPhotos', 'albums', 'folders', 'smartAlbums', 'protectedAlbums']) {
    const rows = value[field];
    if (Array.isArray(rows))
      for (const row of rows.filter(object)) {
        if (typeof row['id'] === 'string')
          result.add(disclosureScopeKey(field === 'photos' || field === 'protectedPhotos' ? 'photo' : 'collection', row['id']));
      }
  }
  const scoped = value['scopedMetadata'];
  if (Array.isArray(scoped))
    for (const row of scoped.filter(object)) {
      if (row['kind'] === 'space' && typeof row['objectId'] === 'string') result.add(disclosureScopeKey('collection', row['objectId']));
    }
  return result;
}
function overrideScopeKey(row: CloudValue): string {
  if (!object(row) || typeof row['scope'] !== 'string' || typeof row['scopeId'] !== 'string')
    throw new Error('Invalid cloud disclosure scope.');
  return disclosureScopeKey(row['scope'], row['scopeId']);
}
function disclosureConfiguration(value: ObjectValue, before?: ObjectValue): CloudValue | undefined {
  const policy = value['disclosurePolicy'];
  const overrides = value['disclosureOverrides'];
  if (policy === undefined && overrides === undefined) return undefined;
  if (policy === undefined || !Array.isArray(overrides)) throw new Error('Incomplete cloud disclosure configuration.');
  const prior = before?.['disclosureOverrides'];
  // A deleted scope cannot authorize removal of its policy if review keeps it.
  // Restore deletion-derived omissions before comparing complete configurations;
  // prune them only after the structural scope decisions have been made.
  let inherited: CloudValue[] = [];
  if (Array.isArray(prior) && prior.length > 0) {
    const present = disclosureScopeKeys(value);
    inherited = prior.filter((row) => !present.has(overrideScopeKey(row)));
  }
  const rows = [...overrides, ...inherited].sort((a, b) => {
    if (!object(a) || !object(b)) throw new Error('Invalid cloud disclosure override.');
    for (const field of ['scope', 'scopeId', 'field']) {
      const l = a[field],
        r = b[field];
      if (typeof l !== 'string' || typeof r !== 'string') throw new Error('Invalid cloud disclosure override.');
      const compared = l.localeCompare(r);
      if (compared !== 0) return compared;
    }
    return 0;
  });
  return { disclosurePolicy: policy, disclosureOverrides: rows };
}
function retainDisclosureScopes(value: ObjectValue): ObjectValue {
  const rows = value['disclosureOverrides'];
  if (!Array.isArray(rows) || rows.length === 0) return value;
  const present = disclosureScopeKeys(value);
  return { ...value, disclosureOverrides: rows.filter((row) => present.has(overrideScopeKey(row))) };
}
const derivedRoot = new Set(['schema', 'databaseSchema', 'generatedAt', 'keyIds', 'totals', 'coverage']);

/** Three-way values, not timestamps or receive-order priority. Identity-bearing
 * arrays merge by stable id; ordering changes remain reviewable. Input
 * manifests are validated/remapped by main before entering this pure seam. */
export function mergeCloudValues(
  base: CloudValue,
  local: CloudValue,
  cloud: CloudValue,
  choices: Readonly<Record<string, CloudChoice>> = {},
): {
  readonly merged: CloudValue;
  readonly conflicts: readonly CloudConflict[];
  readonly unresolved: readonly CloudConflict[];
} {
  const conflicts: CloudConflict[] = [];
  const known = new Set<string>();
  const conflict = (path: readonly string[], reason: CloudConflict['reason'], left: Value, right: Value): Value => {
    const id = JSON.stringify(path);
    known.add(id);
    conflicts.push({
      id,
      path,
      reason,
      local: left ?? null,
      cloud: right ?? null,
      localPresent: left !== undefined,
      cloudPresent: right !== undefined,
    });
    return choices[id] === 'cloud' ? right : left;
  };
  const keyed = (values: CloudValue[], keys: readonly string[]): Map<string, CloudValue> | null => {
    const result = new Map<string, CloudValue>();
    for (const value of values) {
      if (!object(value) || keys.some((key) => value[key] === undefined)) return null;
      const id = canonicalJson(keys.map((key) => value[key]));
      if (result.has(id)) throw new Error('Cloud snapshot repeats an identity.');
      result.set(id, value);
    }
    return result;
  };
  const merge = (before: Value, left: Value, right: Value, path: readonly string[]): Value => {
    if (equal(left, right)) return left;
    const field = path.at(-1) ?? '';
    const photo = path.length === 2 && path[0] === 'photos';
    if (path.length === 2 && ['protectedFamilies', 'scopedFamilies'].includes(path[0] ?? '')) {
      if (before !== undefined && ((left === undefined && !equal(right, before)) || (right === undefined && !equal(left, before))))
        return conflict(path, 'delete-edit', left, right);
      if (before !== undefined && right === undefined && left !== undefined) return conflict(path, 'delete-review', left, right);
      if (equal(left, before)) return right;
      if (equal(right, before)) return left;
      return conflict(path, 'identity', left, right);
    }
    if (photo && object(before)) {
      const localDeleted = !object(left) || (before['deletedAt'] == null && left['deletedAt'] != null);
      const cloudDeleted = !object(right) || (before['deletedAt'] == null && right['deletedAt'] != null);
      if ((localDeleted && !equal(right, before)) || (cloudDeleted && !equal(left, before)))
        return conflict(path, 'delete-edit', left, right);
      if (cloudDeleted && !localDeleted) return conflict(path, 'delete-review', left, right);
    }
    // A remote structural deletion also requires review when local is unchanged.
    if (path.length === 2 && listKey[path[0] ?? ''] !== undefined && before !== undefined && right === undefined && left !== undefined)
      return conflict(path, 'delete-review', left, right);
    if (photo && object(left) && object(right) && left['contentHash'] !== right['contentHash'])
      return conflict(path, 'identity', left, right);
    if (object(left) && object(right) && (object(before) || before === undefined)) {
      const original = object(before) ? before : {};
      const entries: Array<[string, CloudValue]> = [];
      const hasProtected =
        path.length === 0 &&
        [original, left, right].some((value) => value['protectedAlbums'] !== undefined || value['protectedPhotos'] !== undefined);
      if (hasProtected) {
        const families = merge(protectedFamilies(original), protectedFamilies(left), protectedFamilies(right), ['protectedFamilies']);
        if (!Array.isArray(families)) throw new Error('Cloud protected families are invalid.');
        entries.push(['protectedAlbums', families.filter(object).map((family) => family['album'] ?? null)]);
        entries.push([
          'protectedPhotos',
          families.filter(object).flatMap((family) => (Array.isArray(family['photos']) ? family['photos'] : [])),
        ]);
      }
      const hasScoped = path.length === 0 && [original, left, right].some((value) => value['scopedMetadata'] !== undefined);
      if (hasScoped) {
        const families = merge(scopedFamilies(original), scopedFamilies(left), scopedFamilies(right), ['scopedFamilies']);
        const ordinary = merge(ordinaryPhotos(original), ordinaryPhotos(left), ordinaryPhotos(right), ['photos']);
        if (!Array.isArray(families) || !Array.isArray(ordinary)) throw new Error('Invalid merged scoped cloud inventory.');
        entries.push(['scopedMetadata', families.filter(object).map((family) => family['metadata'] ?? null)]);
        entries.push([
          'photos',
          [...ordinary, ...families.filter(object).flatMap((family) => (family['photo'] === undefined ? [] : [family['photo']]))].sort(
            (a, b) => photoIdentity(a).localeCompare(photoIdentity(b)),
          ),
        ]);
      }
      const hasDisclosure =
        path.length === 0 &&
        [original, left, right].some((value) => value['disclosurePolicy'] !== undefined || value['disclosureOverrides'] !== undefined);
      if (hasDisclosure) {
        const b = disclosureConfiguration(original),
          l = disclosureConfiguration(left, original),
          r = disclosureConfiguration(right, original);
        // Legacy absence carries no permission to replace known policy. Concurrent
        // configurations require a complete choice, including widening flags.
        const configuration =
          l === undefined
            ? r
            : r === undefined
              ? l
              : equal(l, r) || equal(r, b)
                ? l
                : equal(l, b)
                  ? r
                  : conflict(['disclosureConfiguration'], 'identity', l, r);
        if (!object(configuration)) throw new Error('Invalid merged disclosure configuration.');
        entries.push(...Object.entries(configuration));
      }
      for (const key of [...new Set([...Object.keys(original), ...Object.keys(left), ...Object.keys(right)])].sort()) {
        if (hasDisclosure && ['disclosurePolicy', 'disclosureOverrides'].includes(key)) continue;
        if (hasProtected && ['protectedAlbums', 'protectedPhotos'].includes(key)) continue;
        if (hasScoped && ['photos', 'scopedMetadata'].includes(key)) continue;
        // These are recalculated by the manifest builder, never conflict choices.
        const value = path.length === 0 && derivedRoot.has(key) ? left[key] : merge(original[key], left[key], right[key], [...path, key]);
        if (value !== undefined) entries.push([key, value]);
      }
      const result = Object.fromEntries(entries);
      return hasDisclosure ? retainDisclosureScopes(result) : result;
    }
    if (Array.isArray(left) && Array.isArray(right) && (Array.isArray(before) || before === undefined)) {
      const original = Array.isArray(before) ? before : [];
      const keys = listKey[field];
      if (keys !== undefined) {
        const b = keyed(original, keys);
        const l = keyed(left, keys);
        const r = keyed(right, keys);
        if (b !== null && l !== null && r !== null) {
          const values: CloudValue[] = [];
          for (const id of [...new Set([...b.keys(), ...l.keys(), ...r.keys()])].sort()) {
            const value = merge(b.get(id), l.get(id), r.get(id), [...path, id]);
            if (value !== undefined) values.push(value);
          }
          return values;
        }
      }
      if (setFields.has(field) && [...original, ...left, ...right].every((value) => typeof value === 'string')) {
        const b = new Set(original.map((value) => canonicalJson(value)));
        const l = new Map(left.map((value) => [canonicalJson(value), value]));
        const r = new Map(right.map((value) => [canonicalJson(value), value]));
        return [...new Set([...l.keys(), ...r.keys()])]
          .sort()
          .filter((key) => (b.has(key) ? l.has(key) && r.has(key) : true))
          .map((key) => l.get(key) ?? r.get(key) ?? null);
      }
      if (['photoIds', 'collectionOrder'].includes(field) && [...original, ...left, ...right].every((value) => typeof value === 'string')) {
        const merged = mergeCloudSequence(
          original.filter((value) => typeof value === 'string'),
          left.filter((value) => typeof value === 'string'),
          right.filter((value) => typeof value === 'string'),
        );
        if (merged !== null) return merged;
      }
      if (equal(left, before)) return right;
      if (equal(right, before)) return left;
      return conflict(path, 'order', left, right);
    }
    if (equal(left, before)) return right;
    if (equal(right, before)) return left;
    return conflict(path, path[0] === 'editHeads' ? 'edit-head' : 'field', left, right);
  };
  const merged = merge(base, local, cloud, []);
  if (merged === undefined) throw new Error('Cloud reconciliation cannot remove the root.');
  if (Object.keys(choices).some((id) => !known.has(id))) throw new Error('Cloud conflict decisions are stale.');
  return { merged, conflicts, unresolved: conflicts.filter((item) => choices[item.id] === undefined) };
}
