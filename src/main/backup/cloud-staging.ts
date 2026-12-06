import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { canonicalJson } from '../../shared/library/edit-revision.js';
import {
  CLOUD_RECEIPT_LIMIT,
  cloudDigest,
  openCloudRecord,
  readCloudBytes,
  sealCloudRecord,
  type CloudStagingReceipt,
  type CloudPendingObject,
  type CloudBundle,
} from './cloud-sync-format.js';
import { ProviderError, raceWithAbort, type StorageProvider } from './provider.js';

export interface CloudReceiptAccess {
  readonly provider: StorageProvider;
  readonly libraryId: string;
  readonly accountId: string;
  readonly masterKey: () => Buffer;
  readonly admit: () => void;
}
export function cloudStagingReceiptPath(writerId: string, object: CloudPendingObject, outcome: CloudStagingReceipt['outcome']): string {
  const digest = cloudDigest(Buffer.from(canonicalJson([writerId, object.logical, object.path])));
  return `cloud-sync/staging-receipts/${outcome}/${digest}.ovsr`;
}
export async function readCloudStagingReceipt(
  options: CloudReceiptAccess,
  writerId: string,
  object: CloudPendingObject,
  outcome: CloudStagingReceipt['outcome'],
  signal?: AbortSignal,
): Promise<boolean> {
  options.admit();
  signal?.throwIfAborted();
  let bytes: Buffer;
  try {
    bytes = await readCloudBytes(
      await options.provider.getStream(cloudStagingReceiptPath(writerId, object, outcome), signal),
      CLOUD_RECEIPT_LIMIT,
      signal,
    );
  } catch (error) {
    if (error instanceof ProviderError && error.kind === 'not-found') return false;
    throw error;
  }
  options.admit();
  const master = options.masterKey();
  try {
    const receipt = openCloudRecord(bytes, master, options.libraryId, 'staging');
    if (
      receipt.accountId !== options.accountId ||
      receipt.writerId !== writerId ||
      receipt.logical !== object.logical ||
      receipt.path !== object.path ||
      receipt.outcome !== outcome
    )
      throw new ProviderError('Cloud staging receipt binding mismatch.', 'corrupt');
    return true;
  } finally {
    master.fill(0);
  }
}

/** All prerequisites finish before publishing a completion. A late conditional
 * copy can only record work already completed; it cannot remove photo bytes. */
export async function publishCloudProof(options: CloudReceiptAccess, target: string, bytes: Buffer, signal: AbortSignal): Promise<void> {
  options.admit();
  signal.throwIfAborted();
  const source = `cloud-sync/proof-pending/${randomBytes(16).toString('hex')}`;
  await raceWithAbort(options.provider.put(source, Readable.from([bytes])), signal);
  options.admit();
  signal.throwIfAborted();
  const found = await raceWithAbort(options.provider.verify(source), signal);
  if (found.sha256 !== cloudDigest(bytes) || found.bytes !== bytes.length)
    throw new ProviderError('Prepared cloud proof changed.', 'corrupt');
  const copy = options.provider.copyIfAbsent;
  if (copy === undefined) throw new ProviderError('Conditional cloud proof publication is unavailable.', 'transient', 'provider', true);
  options.admit();
  signal.throwIfAborted();
  await raceWithAbort(copy.call(options.provider, source, target, signal), signal);
  options.admit();
  signal.throwIfAborted();
  // The caller validates the canonical record before relying on it; another
  // collector may have won with equivalent independently sealed evidence.
}
export async function recordCloudStagingRemoval(
  options: CloudReceiptAccess,
  writerId: string,
  object: CloudPendingObject,
  signal: AbortSignal,
): Promise<void> {
  options.admit();
  const master = options.masterKey();
  let bytes: Buffer;
  try {
    bytes = sealCloudRecord(
      {
        schema: 1,
        libraryId: options.libraryId,
        accountId: options.accountId,
        writerId,
        logical: object.logical,
        path: object.path,
        outcome: 'removed',
      },
      master,
      'staging',
    );
  } finally {
    master.fill(0);
  }
  await publishCloudProof(options, cloudStagingReceiptPath(writerId, object, 'removed'), bytes, signal);
  if (!(await readCloudStagingReceipt(options, writerId, object, 'removed', signal)))
    throw new ProviderError('Staging cleanup was not recorded.', 'corrupt');
}

export async function assertCloudPendingObjects(
  options: CloudReceiptAccess,
  bundle: CloudBundle,
  previous: readonly CloudPendingObject[],
  planned: readonly CloudPendingObject[],
  signal?: AbortSignal,
): Promise<void> {
  const own = new Map(planned.map((object) => [object.path, object.logical]));
  const current = new Map<string, string>();
  for (const object of bundle.pendingObjects ?? []) {
    if (current.has(object.path) || own.get(object.path) !== object.logical)
      throw new ProviderError('Cloud reservation is not owned by this writer.', 'corrupt');
    current.set(object.path, object.logical);
  }
  for (const object of previous) {
    if (current.get(object.path) === object.logical) continue;
    if (
      (await readCloudStagingReceipt(options, bundle.writerId, object, 'removed', signal)) ||
      (await readCloudStagingReceipt(options, bundle.writerId, object, 'not-started', signal))
    )
      continue;
    if (
      bundle.objects[object.logical]?.path === object.path &&
      (await readCloudStagingReceipt(options, bundle.writerId, object, 'completed', signal))
    )
      continue;
    throw new ProviderError('An unsettled cloud upload lost its reservation.', 'corrupt');
  }
}
