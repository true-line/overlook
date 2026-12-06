import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type { StorageProvider } from '../../src/main/backup/provider.js';

/** Call only with an isolated synthetic library, never a personal namespace. */
export async function exercisePCloudConditionalContract(provider: StorageProvider): Promise<void> {
  const a = 'cloud-sync/contract/prepared-a';
  const b = 'cloud-sync/contract/prepared-b';
  const target = 'cloud-sync/contract/race-winner';
  const contents = [Buffer.from('synthetic contender A'), Buffer.from('synthetic contender B')];
  assert.ok(provider.copyIfAbsent);
  try {
    await provider.put(a, Readable.from([contents[0]]));
    await provider.put(b, Readable.from([contents[1]]));
    const results = await Promise.all([provider.copyIfAbsent(a, target), provider.copyIfAbsent(b, target)]);
    assert.equal(results.filter(Boolean).length, 1, 'exactly one real server no-overwrite copy must win');
    const expected = contents[results[0] === true ? 0 : 1];
    assert.deepEqual(await buffer(await provider.getStream(target)), expected);
    const verified = await provider.verify(target);
    assert.deepEqual(await Promise.all([provider.copyIfAbsent(a, target), provider.copyIfAbsent(b, target)]), [false, false]);
    assert.deepEqual(await provider.verify(target), verified, 'replay cannot replace the exact winner');
    assert.deepEqual(await buffer(await provider.getStream(target)), expected);
  } finally {
    for (const path of [a, b, target]) await provider.delete(path);
  }
}
