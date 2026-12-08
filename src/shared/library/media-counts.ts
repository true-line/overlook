import { z } from 'zod';

import type { FileKind } from './types.js';

/** Sparse counts keep the actual media taxonomy across scan and result IPC. */
export const mediaKindCountsSchema = z.partialRecord(
  z.enum(['jpeg', 'raw', 'png', 'heic', 'gif', 'webp', 'video', 'audio', 'other']),
  z.number().int().nonnegative(),
);
export type MediaKindCounts = z.output<typeof mediaKindCountsSchema>;

export function countMediaKinds(kinds: Iterable<FileKind>): MediaKindCounts {
  const counts: MediaKindCounts = {};
  for (const kind of kinds) counts[kind] = (counts[kind] ?? 0) + 1;
  return counts;
}
