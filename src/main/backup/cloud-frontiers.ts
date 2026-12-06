import { canonicalJson } from '../../shared/library/edit-revision.js';
import { ProviderError } from './provider.js';
import type { CloudBundle, CloudVersionRef } from './cloud-sync-format.js';
import type { CloudHead } from './cloud-publication.js';

export function cloudVersion(head: CloudHead): CloudVersionRef {
  return { generation: head.generation, fingerprint: head.fingerprint };
}

/** The current receipt is its writer's frontier. Its own fingerprint cannot
 * appear in the bundle it hashes. Other devices retain their exact versions. */
export function nextCloudDevices(
  parent: { readonly head: CloudHead; readonly bundle: CloudBundle } | null,
  writerId: string,
): CloudBundle['devices'] {
  const devices = { ...(parent?.bundle.devices ?? {}) };
  if (parent !== null) devices[parent.bundle.writerId] = cloudVersion(parent.head);
  delete devices[writerId];
  return devices;
}

export function assertCloudFrontiers(bundle: CloudBundle, parent: { readonly head: CloudHead; readonly bundle: CloudBundle } | null): void {
  if (canonicalJson(bundle.devices) !== canonicalJson(nextCloudDevices(parent, bundle.writerId)))
    throw new ProviderError('A cloud writer cannot advance or retire another device frontier.', 'corrupt');
  if (Object.values(bundle.devices).some((ref) => ref.generation >= bundle.generation))
    throw new ProviderError('Cloud frontier does not precede its publication.', 'corrupt');
}

/** Parent bindings and this writer's verified staging are the only admissible
 * references. A forgotten older path must be copied to a new immutable path;
 * otherwise a collector could delete it as another writer revives it. */
export function assertCloudObjectReferences(
  objects: CloudBundle['objects'],
  parent: CloudBundle['objects'],
  owned: Readonly<Record<string, { readonly logical: string; readonly binding: CloudBundle['objects'][string] }>>,
): void {
  for (const [logical, binding] of Object.entries(objects)) {
    const staged = owned[binding.path];
    if (
      canonicalJson(binding) !== canonicalJson(parent[logical] ?? null) &&
      (staged?.logical !== logical || canonicalJson(binding) !== canonicalJson(staged.binding))
    )
      throw new ProviderError('Cloud publication references an unowned or retired object.', 'corrupt', 'object', true);
  }
}

export function retainedCloudVersions(head: CloudHead, bundle: CloudBundle): readonly CloudVersionRef[] {
  const refs = new Map<number, CloudVersionRef>();
  const add = (ref: CloudVersionRef): void => {
    const previous = refs.get(ref.generation);
    if (previous !== undefined && previous.fingerprint !== ref.fingerprint)
      throw new ProviderError('Cloud frontiers disagree about a generation.', 'corrupt');
    refs.set(ref.generation, ref);
  };
  add(cloudVersion(head));
  if (head.parent !== null) add({ generation: head.generation - 1, fingerprint: head.parent });
  for (const ref of Object.values(bundle.devices)) add(ref);
  return [...refs.values()].sort((a, b) => b.generation - a.generation);
}
