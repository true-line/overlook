import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { addAbortSignal, type Readable } from 'node:stream';
import { z } from 'zod';

import { libraryIdSchema } from '../../shared/library/registry.js';
import { assertSafeRemotePath, ProviderError } from './provider.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const generation = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const remotePath = z
  .string()
  .min(1)
  .refine((path) => {
    try {
      assertSafeRemotePath(path);
      return true;
    } catch {
      return false;
    }
  });
const binding = {
  libraryId: libraryIdSchema,
  accountId: z.string().min(1),
  generation,
  parent: digest.nullable(),
};
export const cloudReceiptSchema = z.strictObject({
  schema: z.literal(1),
  ...binding,
  bundlePath: z.string().regex(/^cloud-sync\/bundles\/[a-f0-9]{32}\.ovcb$/u),
  bundleSha256: digest,
});
export type CloudReceipt = z.output<typeof cloudReceiptSchema>;

export const cloudWriterIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);
export const cloudVersionRefSchema = z.strictObject({ generation, fingerprint: digest });
export type CloudVersionRef = z.output<typeof cloudVersionRefSchema>;
export const cloudPendingObjectSchema = z.strictObject({
  logical: remotePath,
  path: remotePath.refine((path) => path.startsWith('cloud-sync/objects/')),
});
export type CloudPendingObject = z.output<typeof cloudPendingObjectSchema>;
export const cloudStagingReceiptSchema = cloudPendingObjectSchema.extend({
  schema: z.literal(1),
  libraryId: libraryIdSchema,
  accountId: z.string().min(1),
  writerId: cloudWriterIdSchema,
  outcome: z.enum(['removed', 'completed', 'not-started']),
});
export type CloudStagingReceipt = z.output<typeof cloudStagingReceiptSchema>;
export const cloudCleanupReceiptSchema = z.strictObject({
  schema: z.literal(1),
  libraryId: libraryIdSchema,
  accountId: z.string().min(1),
  retiredVersion: cloudVersionRefSchema,
  phase: z.enum(['objects', 'complete']),
});
export type CloudCleanupReceipt = z.output<typeof cloudCleanupReceiptSchema>;
export const cloudBundleSchema = z.strictObject({
  schema: z.literal(1),
  ...binding,
  writerId: cloudWriterIdSchema,
  devices: z.record(cloudWriterIdSchema, cloudVersionRefSchema),
  cleanupDebt: z.array(cloudVersionRefSchema).optional(),
  pendingObjects: z.array(cloudPendingObjectSchema).optional(),
  legacy: z.strictObject({ generation, bootstrapSha256: digest, manifestSha256: digest }).nullable().optional(),
  /** Existing encrypted recovery/manifest formats, retained verbatim. */
  bootstrap: z
    .string()
    .min(1)
    .max(2 * 1024 * 1024),
  manifest: z
    .string()
    .min(1)
    .max(90 * 1024 * 1024),
  objects: z.record(
    remotePath,
    z.strictObject({
      path: remotePath,
      sha256: digest,
      bytes: z.number().int().nonnegative(),
      ownerId: z.string().min(1).optional(),
      keyRef: z
        .string()
        .regex(/^[a-f0-9]{32}$/u)
        .optional(),
      keyVersion: z.number().int().positive().optional(),
    }),
  ),
});
export type CloudBundle = z.output<typeof cloudBundleSchema>;

export const CLOUD_RECEIPT_LIMIT = 8192;
export const CLOUD_BUNDLE_LIMIT = 128 * 1024 * 1024;
const HEADER = 4 + 12 + 16;

export function cloudDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Separate domains from original envelopes and recovery bootstrap. Random
 * GCM nonces follow the existing master-sealed recovery-file contract. */
export function sealCloudRecord(
  value: CloudReceipt | CloudBundle | CloudCleanupReceipt | CloudStagingReceipt,
  master: Buffer,
  kind: 'receipt' | 'bundle' | 'cleanup' | 'staging',
): Buffer {
  if (master.length !== 32) throw new Error('cloud record requires a 32-byte master');
  const parsed =
    kind === 'receipt'
      ? cloudReceiptSchema.parse(value)
      : kind === 'bundle'
        ? cloudBundleSchema.parse(value)
        : kind === 'cleanup'
          ? cloudCleanupReceiptSchema.parse(value)
          : cloudStagingReceiptSchema.parse(value);
  const plaintext = Buffer.from(JSON.stringify(parsed));
  const limit = kind === 'bundle' ? CLOUD_BUNDLE_LIMIT : CLOUD_RECEIPT_LIMIT;
  if (plaintext.length + HEADER > limit) throw new ProviderError('cloud sync record exceeds its budget', 'corrupt');
  const key = Buffer.from(hkdfSync('sha256', master, parsed.libraryId, `overlook cloud sync ${kind} v1`, 32));
  const nonce = randomBytes(12);
  const magic = Buffer.from(kind === 'receipt' ? 'OVC1' : kind === 'bundle' ? 'OVB1' : kind === 'cleanup' ? 'OVG1' : 'OVS1');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(`${magic.toString()}:${parsed.libraryId}`));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([magic, nonce, cipher.getAuthTag(), ciphertext]);
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

export function openCloudRecord(bytes: Buffer, master: Buffer, libraryId: string, kind: 'receipt'): CloudReceipt;
export function openCloudRecord(bytes: Buffer, master: Buffer, libraryId: string, kind: 'bundle'): CloudBundle;
export function openCloudRecord(bytes: Buffer, master: Buffer, libraryId: string, kind: 'cleanup'): CloudCleanupReceipt;
export function openCloudRecord(bytes: Buffer, master: Buffer, libraryId: string, kind: 'staging'): CloudStagingReceipt;
export function openCloudRecord(
  bytes: Buffer,
  master: Buffer,
  libraryId: string,
  kind: 'receipt' | 'bundle' | 'cleanup' | 'staging',
): CloudReceipt | CloudBundle | CloudCleanupReceipt | CloudStagingReceipt {
  const magic = kind === 'receipt' ? 'OVC1' : kind === 'bundle' ? 'OVB1' : kind === 'cleanup' ? 'OVG1' : 'OVS1';
  if (
    master.length !== 32 ||
    bytes.length < HEADER ||
    bytes.toString('ascii', 0, 4) !== magic ||
    bytes.length > (kind === 'bundle' ? CLOUD_BUNDLE_LIMIT : CLOUD_RECEIPT_LIMIT)
  )
    throw new ProviderError('invalid cloud sync record', 'corrupt');
  const key = Buffer.from(hkdfSync('sha256', master, libraryId, `overlook cloud sync ${kind} v1`, 32));
  let plain: Buffer | undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(4, 16));
    decipher.setAAD(Buffer.from(`${magic}:${libraryId}`));
    decipher.setAuthTag(bytes.subarray(16, HEADER));
    plain = Buffer.concat([decipher.update(bytes.subarray(HEADER)), decipher.final()]);
    const json: unknown = JSON.parse(plain.toString('utf8'));
    const value =
      kind === 'receipt'
        ? cloudReceiptSchema.parse(json)
        : kind === 'bundle'
          ? cloudBundleSchema.parse(json)
          : kind === 'cleanup'
            ? cloudCleanupReceiptSchema.parse(json)
            : cloudStagingReceiptSchema.parse(json);
    if (value.libraryId !== libraryId) throw new Error('wrong library');
    return value;
  } catch {
    throw new ProviderError('cloud sync record failed authentication or validation', 'corrupt');
  } finally {
    key.fill(0);
    plain?.fill(0);
  }
}

export async function readCloudBytes(stream: Readable, maximum: number, signal?: AbortSignal): Promise<Buffer> {
  const source = signal === undefined ? stream : addAbortSignal(signal, stream);
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const value of source) {
      signal?.throwIfAborted();
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
      length += chunk.length;
      if (length > maximum) throw new ProviderError('cloud sync object exceeds its budget', 'corrupt');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
  } finally {
    source.destroy();
  }
}
