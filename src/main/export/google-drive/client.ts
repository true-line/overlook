import { createHash } from 'node:crypto';
import { z } from 'zod';

const ORIGIN = 'https://www.googleapis.com';
const FILES = '/drive/v3/files';
const UPLOAD = '/upload/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,parents,mimeType,size,sha256Checksum,appProperties,trashed';
const PROPERTY = 'overlookExport';
const CHUNK_SIZE = 8 * 256 * 1024;
const MAX_API_RESPONSE = 128 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;

const driveId = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/u);
const checksum = z.string().regex(/^[a-f0-9]{64}$/u);
const opaqueOperation = z.string().uuid();

export const driveUploadCheckpoint = z.object({
  id: driveId,
  session: z.string().max(4096).nullable(),
  acknowledged: z.number().int().nonnegative().safe(),
});

export type DriveUploadCheckpoint = z.infer<typeof driveUploadCheckpoint>;

export type DriveExportFault =
  'offline' | 'authorization' | 'read-only' | 'unavailable' | 'quota' | 'item-limit' | 'retry' | 'verification';

const messages: Record<DriveExportFault, string> = {
  offline: 'Google Drive could not be reached. Check your connection and retry.',
  authorization: 'Reconnect the Google Drive export account and retry.',
  'read-only': 'The chosen Google Drive folder is read-only.',
  unavailable: 'The chosen Google Drive folder is unavailable. Choose it again and retry.',
  quota: 'Google Drive does not have enough storage for this export.',
  'item-limit': 'Google Drive has reached the item limit for this folder or shared drive.',
  retry: 'Google Drive could not finish this upload. Retry to check its status.',
  verification: 'Overlook could not verify the uploaded file in Google Drive.',
};

export class DriveExportError extends Error {
  override readonly name = 'DriveExportError';

  constructor(readonly fault: DriveExportFault) {
    super(messages[fault]);
  }
}

export interface DriveExportFolder {
  readonly id: string;
  readonly name: string;
  readonly sharedDriveId?: string | undefined;
}

export interface DriveUploadFile {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly parent: string;
  readonly operation: string;
  readonly admit?: () => void;
  readonly read: (offset: number, length: number, signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>;
}

function quotedQuery(raw: string): string {
  return `'${raw.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

function sessionUrl(raw: string): URL {
  const url = URL.parse(raw);
  if (
    url === null ||
    url.origin !== ORIGIN ||
    url.pathname !== UPLOAD ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    url.searchParams.get('upload_id') == null
  ) {
    throw new DriveExportError('verification');
  }
  return url;
}

function acknowledged(response: Response, total: number): number {
  const range = response.headers.get('range');
  if (range === null) return 0;
  const end = /^bytes=0-(\d+)$/u.exec(range)?.[1];
  const next = Number(end) + 1;
  if (!Number.isSafeInteger(next) || next <= 0 || next >= total) throw new DriveExportError('verification');
  return next;
}

function bytesOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/u.test(value)) return;
  const bytes = Number(value);
  if (Number.isSafeInteger(bytes)) return bytes;
}

async function readResponse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  if (response.body === null) throw new DriveExportError('verification');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) throw new DriveExportError('verification');
      size += value.byteLength;
      if (size > MAX_API_RESPONSE) throw new DriveExportError('verification');
      chunks.push(value);
    }
    const json: unknown = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    return schema.parse(json);
  } catch {
    throw new DriveExportError('verification');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function release(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function failure(response: Response, folder = false): Promise<never> {
  const details = await readResponse(
    response,
    z.object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })).optional() }) }),
  ).catch(() => null);
  const reasons = details?.error.errors?.map((item) => item.reason) ?? [];
  if (response.status === 401) throw new DriveExportError('authorization');
  if (reasons.includes('storageQuotaExceeded')) throw new DriveExportError('quota');
  if (
    reasons.some((reason) =>
      ['teamDriveFileLimitExceeded', 'activeItemCreationLimitExceeded', 'numChildrenInNonRootLimitExceeded'].includes(reason),
    )
  ) {
    throw new DriveExportError('item-limit');
  }
  if (response.status === 429 || reasons.some((reason) => reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded')) {
    throw new DriveExportError('retry');
  }
  if (response.status === 403) throw new DriveExportError('read-only');
  if (response.status === 404 || (folder && response.status === 400)) throw new DriveExportError('unavailable');
  throw new DriveExportError('retry');
}

const storedFile = z.object({
  id: driveId,
  parents: z.array(driveId),
  mimeType: z.string(),
  size: z.string(),
  sha256Checksum: checksum.optional(),
  appProperties: z.record(z.string(), z.string()),
  trashed: z.boolean(),
});

export class DriveExportClient {
  constructor(
    private readonly options: {
      readonly accessToken: (refresh: boolean, signal: AbortSignal) => Promise<string>;
      readonly fetch: typeof fetch;
    },
  ) {}

  private async request(url: URL, init: RequestInit, signal: AbortSignal, admit?: () => void): Promise<Response> {
    signal.throwIfAborted();
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    for (const refresh of [false, true]) {
      let token: string;
      try {
        token = await this.options.accessToken(refresh, requestSignal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DriveExportError) throw error;
        throw new DriveExportError('authorization');
      }
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${token}`);
      signal.throwIfAborted();
      if (requestSignal.aborted) throw new DriveExportError('offline');
      admit?.();
      let response: Response;
      try {
        response = await this.options.fetch(url, { ...init, headers, redirect: 'manual', signal: requestSignal });
      } catch {
        signal.throwIfAborted();
        throw new DriveExportError('offline');
      }
      if (response.status !== 401 || refresh) return response;
      await release(response);
    }
    throw new DriveExportError('authorization');
  }

  private fileUrl(id: string, fields?: string): URL {
    const url = new URL(`${FILES}/${driveId.parse(id)}`, ORIGIN);
    url.searchParams.set('supportsAllDrives', 'true');
    if (fields !== undefined) url.searchParams.set('fields', fields);
    return url;
  }

  async folder(id: string, signal: AbortSignal): Promise<DriveExportFolder> {
    const response = await this.request(this.fileUrl(id, 'id,name,mimeType,driveId,trashed,capabilities(canAddChildren)'), {}, signal);
    if (!response.ok) return failure(response, true);
    const folder = await readResponse(
      response,
      z.object({
        id: driveId,
        name: z.string().min(1).max(1024),
        mimeType: z.string(),
        driveId: driveId.optional(),
        trashed: z.boolean(),
        capabilities: z.object({ canAddChildren: z.boolean().optional() }),
      }),
    );
    if (folder.id !== id || folder.mimeType !== FOLDER || folder.trashed) throw new DriveExportError('unavailable');
    if (folder.capabilities.canAddChildren !== true) throw new DriveExportError('read-only');
    return { id, name: folder.name, sharedDriveId: folder.driveId };
  }

  async account(signal: AbortSignal): Promise<{ id: string; label: string }> {
    const url = new URL('/drive/v3/about', ORIGIN);
    url.searchParams.set('fields', 'user(permissionId,emailAddress)');
    const response = await this.request(url, {}, signal);
    if (!response.ok) return failure(response);
    const { user } = await readResponse(
      response,
      z.object({
        user: z.object({
          permissionId: z.string().min(1).max(256),
          emailAddress: z.string().min(1).max(320),
        }),
      }),
    );
    return { id: user.permissionId, label: user.emailAddress };
  }

  async quota(folder: DriveExportFolder, signal: AbortSignal): Promise<number | undefined> {
    if (folder.sharedDriveId !== undefined) return;
    const url = new URL('/drive/v3/about', ORIGIN);
    url.searchParams.set('fields', 'storageQuota(usage,limit)');
    const response = await this.request(url, {}, signal);
    if (!response.ok) return failure(response);
    const { storageQuota } = await readResponse(
      response,
      z.object({
        storageQuota: z
          .object({
            usage: z.string().optional(),
            limit: z.string().optional(),
          })
          .optional(),
      }),
    );
    const usage = bytesOf(storageQuota?.usage);
    const limit = bytesOf(storageQuota?.limit);
    if (usage !== undefined && limit !== undefined) return Math.max(0, limit - usage);
  }

  async nameExists(folder: DriveExportFolder, name: string, signal: AbortSignal): Promise<boolean> {
    const url = new URL(FILES, ORIGIN);
    url.searchParams.set('q', `${quotedQuery(folder.id)} in parents and trashed = false and name = ${quotedQuery(name)}`);
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    url.searchParams.set('fields', 'files(id),nextPageToken,incompleteSearch');
    if (folder.sharedDriveId !== undefined) {
      url.searchParams.set('corpora', 'drive');
      url.searchParams.set('driveId', folder.sharedDriveId);
    }
    for (let page = 0; page < 4; page += 1) {
      const response = await this.request(url, {}, signal);
      if (!response.ok) return failure(response);
      const result = await readResponse(
        response,
        z.object({
          files: z.array(z.object({ id: driveId })),
          nextPageToken: z.string().optional(),
          incompleteSearch: z.boolean().optional(),
        }),
      );
      if (result.files.length > 0) return true;
      if (result.incompleteSearch === true) throw new DriveExportError('retry');
      if (result.nextPageToken === undefined) return false;
      url.searchParams.set('pageToken', result.nextPageToken);
    }
    throw new DriveExportError('retry');
  }

  async reserve(signal: AbortSignal): Promise<DriveUploadCheckpoint> {
    const url = new URL(`${FILES}/generateIds?count=1&space=drive&type=files`, ORIGIN);
    const response = await this.request(url, {}, signal);
    if (!response.ok) return failure(response);
    const { ids } = await readResponse(response, z.object({ ids: z.tuple([driveId]) }));
    return { id: ids[0], session: null, acknowledged: 0 };
  }

  /** The caller must durably store the reserved ID before entering this method. */
  async upload(
    file: DriveUploadFile,
    initial: DriveUploadCheckpoint,
    save: (state: DriveUploadCheckpoint, verified: boolean) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    driveUploadCheckpoint.parse(initial);
    driveId.parse(file.parent);
    opaqueOperation.parse(file.operation);
    checksum.parse(file.sha256);
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || initial.acknowledged > file.bytes)
      throw new DriveExportError('verification');
    let state = initial;
    const update = async (session: string | null, offset: number, verified = false): Promise<void> => {
      state = { id: state.id, session, acknowledged: offset };
      await save(state, verified);
    };
    if (state.session !== null) {
      const status = await this.request(
        sessionUrl(state.session),
        {
          method: 'PUT',
          headers: { 'content-length': '0', 'content-range': `bytes */${String(file.bytes)}` },
        },
        signal,
        file.admit,
      );
      if (status.ok) {
        await release(status);
        await this.verify(file, state.id, signal);
        await update(null, file.bytes, true);
        return;
      }
      if (status.status !== 308 && status.status !== 404 && status.status !== 410) return failure(status);
      const offset = status.status === 308 ? acknowledged(status, file.bytes) : 0;
      await release(status);
      await update(status.status === 308 ? state.session : null, offset);
    }
    if (state.session === null) {
      const url = new URL(UPLOAD, ORIGIN);
      url.searchParams.set('uploadType', 'resumable');
      url.searchParams.set('supportsAllDrives', 'true');
      const start = await this.request(
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-upload-content-type': file.mimeType,
            'x-upload-content-length': String(file.bytes),
          },
          body: JSON.stringify({
            id: state.id,
            name: file.name,
            parents: [file.parent],
            mimeType: file.mimeType,
            appProperties: { [PROPERTY]: file.operation },
          }),
        },
        signal,
        file.admit,
      );
      if (start.status === 409) {
        await release(start);
        await this.verify(file, state.id, signal);
        await update(null, file.bytes, true);
        return;
      }
      if (!start.ok) return failure(start);
      const location = start.headers.get('location');
      await release(start);
      if (location === null) throw new DriveExportError('retry');
      await update(sessionUrl(location).href, 0);
    }
    const session = state.session;
    if (session === null) throw new DriveExportError('retry');
    let offset = state.acknowledged;
    do {
      signal.throwIfAborted();
      const length = Math.min(CHUNK_SIZE, file.bytes - offset);
      const content = await file.read(offset, length, signal);
      if (content.byteLength !== length) throw new DriveExportError('verification');
      const end = offset + length;
      const headers = new Headers({ 'content-length': String(length), 'content-type': file.mimeType });
      if (length > 0) headers.set('content-range', `bytes ${String(offset)}-${String(end - 1)}/${String(file.bytes)}`);
      const chunk = await this.request(sessionUrl(session), { method: 'PUT', headers, body: content }, signal, file.admit);
      if (chunk.ok) {
        await release(chunk);
        if (end !== file.bytes) throw new DriveExportError('verification');
        await this.verify(file, state.id, signal);
        await update(null, file.bytes, true);
        return;
      }
      if (chunk.status !== 308) return failure(chunk);
      const next = acknowledged(chunk, file.bytes);
      await release(chunk);
      if (next <= offset || next > end) throw new DriveExportError('retry');
      await update(session, next);
      offset = next;
    } while (offset < file.bytes);
    throw new DriveExportError('retry');
  }

  private async verify(file: DriveUploadFile, id: string, signal: AbortSignal): Promise<void> {
    const response = await this.request(this.fileUrl(id, FILE_FIELDS), {}, signal);
    if (response.status === 404) {
      await release(response);
      throw new DriveExportError('retry');
    }
    if (!response.ok) return failure(response);
    const actual = await readResponse(response, storedFile);
    if (
      actual.id !== id ||
      actual.parents.length !== 1 ||
      actual.parents[0] !== file.parent ||
      actual.trashed ||
      actual.mimeType !== file.mimeType ||
      actual.appProperties[PROPERTY] !== file.operation ||
      bytesOf(actual.size) !== file.bytes
    ) {
      throw new DriveExportError('verification');
    }
    const actualHash = actual.sha256Checksum ?? (await this.hashFile(id, file.bytes, signal));
    if (actualHash !== file.sha256) throw new DriveExportError('verification');
  }

  private async hashFile(id: string, expected: number, signal: AbortSignal): Promise<string> {
    const url = this.fileUrl(id);
    url.searchParams.set('alt', 'media');
    const response = await this.request(url, {}, signal);
    if (!response.ok) return failure(response);
    if (response.body === null) throw new DriveExportError('verification');
    const reader = response.body.getReader();
    const sha256 = createHash('sha256');
    let read = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const value: unknown = chunk.value;
        if (!(value instanceof Uint8Array)) throw new DriveExportError('verification');
        read += value.byteLength;
        if (read > expected) throw new DriveExportError('verification');
        sha256.update(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    if (read !== expected) throw new DriveExportError('verification');
    return sha256.digest('hex');
  }
}
