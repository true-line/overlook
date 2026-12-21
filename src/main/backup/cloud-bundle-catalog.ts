import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { parseBackupManifest, buildBackupManifestV16, type RestorableBackupManifest } from './backup-manifest.js';
import type { CloudBackupManifest } from './cloud-manifest.js';
import { cloudDigest, type CloudBundle } from './cloud-sync-format.js';
import { projectCloudCatalog } from './cloud-catalog.js';
import { ProviderError } from './provider.js';
import { openRecoveryBootstrap, recoveryBootstrapResolver, type RecoveryBootstrap } from './recovery-bootstrap.js';
import { createDecryptStream } from '../crypto/envelope.js';
import type { CloudValue } from '../../shared/backup/cloud-sync-merge.js';

/** Earlier formats lack stable key identity; adopting them must not guess
 * numeric custody. Updating their writer produces the supported key registry. */
export function cloudCompatibleManifest(manifest: RestorableBackupManifest): CloudBackupManifest {
  if (manifest.schema === 16 || manifest.schema === 17 || manifest.schema === 18) return manifest;
  if (manifest.schema !== 15)
    throw new ProviderError(
      'Update the app that created this backup before synchronizing it; its key identities are not recorded.',
      'corrupt',
      'object',
      true,
    );
  return buildBackupManifestV16({
    libraryId: manifest.libraryId,
    generatedAt: manifest.generatedAt,
    snapshot: { ...manifest, sidecars: manifest.sidecars.map((sidecar) => ({ ...sidecar, ownerId: sidecar.photoId })) },
  });
}

/** Open a bundle using its own wrapped-key set, before remapping any numeric
 * handles into the current device. No imported key gains sealing authority. */
export async function openCloudCatalog(
  bundle: CloudBundle,
  master: Buffer,
  signal: AbortSignal,
): Promise<{
  readonly manifest: CloudBackupManifest;
  readonly bootstrap: RecoveryBootstrap;
  readonly contents: CloudValue;
}> {
  signal.throwIfAborted();
  const bootstrap = openRecoveryBootstrap(Buffer.from(bundle.bootstrap, 'base64'), master);
  const sealed = Buffer.from(bundle.manifest, 'base64');
  if (
    bootstrap.libraryId !== bundle.libraryId ||
    bootstrap.schema !== 2 ||
    bootstrap.manifestGeneration !== bundle.generation ||
    bootstrap.manifestSha256 !== cloudDigest(sealed)
  )
    throw new ProviderError('Cloud catalog does not match its recovery bootstrap.', 'corrupt');
  const resolver = recoveryBootstrapResolver(bootstrap, master);
  const plaintext = await buffer(Readable.from([sealed]).pipe(createDecryptStream(resolver, { photoId: 'manifest' })));
  try {
    signal.throwIfAborted();
    const json: unknown = JSON.parse(plaintext.toString('utf8'));
    const parsed = parseBackupManifest(json);
    if (!parsed.restorable) throw new ProviderError('Cloud catalog is not restorable.', 'corrupt');
    const manifest = cloudCompatibleManifest(parsed.manifest);
    if (manifest.libraryId !== bundle.libraryId) throw new ProviderError('Cloud catalog belongs to another library.', 'corrupt');
    return { manifest, bootstrap, contents: projectCloudCatalog(manifest) };
  } finally {
    plaintext.fill(0);
  }
}
