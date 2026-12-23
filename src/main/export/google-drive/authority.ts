import { randomBytes } from 'node:crypto';

import { GoogleDriveAuthClient } from '../../backup/google-drive/auth-client.js';
import { startGoogleDriveLoopbackCapture } from '../../backup/google-drive/loopback.js';
import { buildGoogleDriveAuthorizeUrl, createPkce, exchangeGoogleDriveCode } from '../../backup/google-drive/oauth.js';
import { GoogleDriveTokenStore } from '../../backup/google-drive/token-store.js';
import { ProviderError, raceWithAbort } from '../../backup/provider.js';
import type { SafeStorageLike } from '../../crypto/keystore.js';
import { DriveExportClient, DriveExportError, type DriveExportFolder } from './client.js';

export interface DriveDestination {
  readonly folder: DriveExportFolder;
  readonly account: { readonly id: string; readonly label: string };
}

export class DriveExportAuthority {
  private readonly store: GoogleDriveTokenStore;
  private readonly session: GoogleDriveAuthClient;
  private choosing = false;
  readonly client: DriveExportClient;

  constructor(
    private readonly options: {
      readonly clientId: string;
      readonly clientSecret: string | null;
      readonly directory: string;
      readonly safeStorage: SafeStorageLike;
      readonly openExternal: (url: string) => Promise<void>;
      readonly fetch: typeof fetch;
    },
  ) {
    this.store = new GoogleDriveTokenStore({ dataDir: options.directory, safeStorage: options.safeStorage });
    this.session = new GoogleDriveAuthClient({
      clientId: () => options.clientId,
      clientSecret: () => options.clientSecret,
      tokenStore: this.store,
      fetchImpl: options.fetch,
    });
    this.client = new DriveExportClient({
      fetch: options.fetch,
      accessToken: async (refresh, signal) => {
        try {
          return await this.session.accessToken(refresh, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ProviderError && error.kind === 'transient') throw new DriveExportError('offline');
          throw new DriveExportError('authorization');
        }
      },
    });
  }

  async pick(signal: AbortSignal, admit: () => void): Promise<DriveDestination | null> {
    admit();
    if (this.choosing) throw new Error('Finish choosing a Google Drive folder in your browser.');
    if (!this.options.safeStorage.isEncryptionAvailable()) throw new Error('OS keychain encryption is required for Drive export.');
    this.choosing = true;
    const state = randomBytes(16).toString('hex');
    const { verifier, challenge } = createPkce();
    const capture = startGoogleDriveLoopbackCapture({ state, requirePickedFiles: true });
    const cancel = (): void => capture.close();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const { redirectUri } = await raceWithAbort(capture.listening, signal);
      const url = buildGoogleDriveAuthorizeUrl({ clientId: this.options.clientId, redirectUri, state, challenge, picker: 'folder' });
      await raceWithAbort(this.options.openExternal(url), signal);
      const picked = await capture.result.catch((error: unknown) => {
        if (signal.aborted || (error instanceof Error && error.message.endsWith(': access_denied'))) return null;
        throw new DriveExportError('authorization');
      });
      if (picked === null) return null;
      const id = picked.pickedFileIds.length === 1 ? picked.pickedFileIds[0] : undefined;
      if (id === undefined) throw new DriveExportError('unavailable');
      const tokens = await exchangeGoogleDriveCode({
        clientId: this.options.clientId,
        clientSecret: this.options.clientSecret,
        code: picked.code,
        verifier,
        redirectUri,
        exactDriveFileScope: true,
        fetchImpl: (input, init) =>
          this.options.fetch(input, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) }),
      }).catch(() => {
        signal.throwIfAborted();
        throw new DriveExportError('authorization');
      });
      const fresh = new DriveExportClient({ accessToken: () => Promise.resolve(tokens.accessToken), fetch: this.options.fetch });
      const account = await fresh.account(signal);
      const folder = await fresh.folder(id, signal);
      signal.throwIfAborted();
      admit();
      this.store.save({
        clientId: this.options.clientId,
        refreshToken: tokens.refreshToken,
        connectedAt: new Date().toISOString(),
        accountId: account.id,
        accountLabel: account.label,
      });
      this.session.seed(tokens.accessToken, tokens.expiresIn);
      return { account, folder };
    } catch (error) {
      if (signal.aborted) return null;
      if (error instanceof DriveExportError) throw error;
      throw new DriveExportError('authorization');
    } finally {
      signal.removeEventListener('abort', cancel);
      capture.close();
      this.choosing = false;
    }
  }

  async revalidate(destination: DriveDestination, signal: AbortSignal): Promise<DriveDestination> {
    const account = await this.client.account(signal);
    if (account.id !== destination.account.id) throw new DriveExportError('authorization');
    return { account, folder: await this.client.folder(destination.folder.id, signal) };
  }

  close(): void {
    this.session.invalidate();
  }
}
