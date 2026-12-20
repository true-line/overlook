import { createHash } from 'node:crypto';
import { nextManifestPublication, staleManifestPaths, type ManifestPublication } from './manifest-publication.js';
import type { BackupEngineDeps } from './backup-engine.js';
import type { BackupManifestV16 } from './backup-manifest.js';
import type { BackupManifestV17 } from './backup-manifest-scoped.js';

/** The existing single-writer protocol remains scoped to adapters without
 * the cloud-library publication hook. */
export async function publishLegacyManifest(
  deps: Pick<BackupEngineDeps, 'provider' | 'sealManifest' | 'sealRecoveryBootstrap'>,
  manifest: BackupManifestV16 | BackupManifestV17,
  publication: ManifestPublication,
): Promise<void> {
  const existing = await publication.execute(() => deps.provider.list('manifest', publication.signal));
  const { generation, previousPath } = nextManifestPublication(existing);
  const previousManifest =
    previousPath === null
      ? null
      : {
          generation: generation - 1,
          sha256: (await publication.execute(() => deps.provider.verify(previousPath))).sha256,
        };
  const json = JSON.stringify(manifest);
  const sealed = await publication.execute(() => deps.sealManifest(json));
  const manifestSha256 = createHash('sha256').update(sealed).digest('hex');
  // The bootstrap is a superset across rotations and lands first: a crash
  // can leave an old manifest with newer wrapped keys, never a manifest
  // whose envelope key cannot be resolved on a fresh machine.
  const bootstrap = deps.sealRecoveryBootstrap({
    generatedAt: manifest.generatedAt,
    manifestGeneration: generation,
    manifestSha256,
    previousManifest,
  });
  await publication.putVerified('recovery/bootstrap.ovrb', bootstrap);
  await publication.putVerified(`manifest/gen-${String(generation)}.ovlk`, sealed);
  const all = await publication.execute(() => deps.provider.list('manifest', publication.signal));
  for (const stale of staleManifestPaths(all, generation)) await publication.remove(stale);
}
