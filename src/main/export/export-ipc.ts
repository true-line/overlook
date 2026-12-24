import { channels } from '../../shared/ipc/channels.js';
import type { wrapHandler as validatedHandler } from '../../shared/ipc/registry.js';
import type { ExportDisclosureIntentWire } from '../../shared/ipc/export-channels.js';
import type { ActivityFacade } from '../activity/activity-publication.js';
import type { ExportFacade } from '../ipc.js';
import type { ExportDestinationAuthority } from './export-destination-authority.js';
import { authorizeDisclosure, type DisclosureConsentAuthority } from '../disclosure/disclosure-consent.js';
import { identifyPortableDirectory } from './portable/staging.js';
import { resolvePayloadMode, type ExportDisclosureIntent } from './export-engine.js';
import type { DisclosurePreviewRequest } from '../../shared/ipc/disclosure-channels.js';

interface ExportIpcRegistrar {
  readonly handle: (channel: string, handler: (event: { readonly sender: { readonly id: number } }, request: unknown) => unknown) => void;
}

export interface DriveExportLifecycle {
  readonly context: () => string;
  readonly onLibraryChanged: (check: () => void) => () => void;
}

function guardDriveDisclosure(
  lifecycle: DriveExportLifecycle,
  authority: DisclosureConsentAuthority,
  context: () => void,
  signal: AbortSignal,
  request: DisclosurePreviewRequest,
  disclosure: ExportDisclosureIntent,
) {
  const assertBinding = authority.bindCurrentDisclosure(request);
  const invalidated = new AbortController();
  const assertCurrent = () => {
    invalidated.signal.throwIfAborted();
    try {
      context();
      disclosure.assertCurrent?.();
      assertBinding();
    } catch (error) {
      invalidated.abort(error);
      throw error;
    }
  };
  const release = lifecycle.onLibraryChanged(() => {
    try {
      assertCurrent();
    } catch {
      // The upload signal carries the denial to the in-flight request.
    }
  });
  return { signal: AbortSignal.any([signal, invalidated.signal]), disclosure: { ...disclosure, assertCurrent }, release };
}

/** ADR-0032 §6: consent at operation scope is recorded by field NAME only. */
function disclosurePayload(disclosure: ExportDisclosureIntentWire | undefined): {
  readonly disclosureClass: string;
  readonly disclosureWidened: string;
  readonly disclosureNarrowed: string;
} {
  return {
    disclosureClass: disclosure?.destination ?? 'shared',
    disclosureWidened: disclosure?.operation.widen.join(',') ?? '',
    disclosureNarrowed: disclosure?.operation.narrow.join(',') ?? '',
  };
}

export function registerExportHandlersWith(
  getFacade: () => ExportFacade,
  getActivity: (() => ActivityFacade) | undefined,
  destinationAuthority: ExportDestinationAuthority,
  consent: DisclosureConsentAuthority | undefined,
  registrar: ExportIpcRegistrar,
  wrapHandler: typeof validatedHandler,
  driveLifecycle?: DriveExportLifecycle,
): void {
  let drivePickerSender: number | undefined;
  let cancelDrivePicker: (() => void) | undefined;
  const driveReceipts = new Map<number, string>();
  registrar.handle(channels.exportRun.name, (event, request: unknown) =>
    wrapHandler(
      channels.exportRun,
      async ({
        photoIds,
        authorization,
        format,
        metadata,
        mode,
        quality,
        disclosure,
        protection,
        portablePassword,
        destinationKind,
        resumeDrivePackage,
      }) => {
        if (
          resumeDrivePackage === true &&
          (destinationKind !== 'google-drive' || protection === undefined || portablePassword !== undefined)
        ) {
          throw new Error('Confirm resumption without supplying a new package password.');
        }
        if (destinationKind === 'google-drive' && disclosure?.destination !== 'shared') {
          throw new Error('Google Drive export requires shared disclosure review.');
        }
        const authorized = await authorizeDisclosure(consent, {
          photoIds,
          boundary: 'export',
          payload: (mode ?? (format === 'jpeg' ? 'baked' : 'original-sidecars')) === 'baked' ? 'baked' : 'original',
          mode: mode ?? (format === 'jpeg' ? 'baked' : 'original-sidecars'),
          metadata,
          disclosure,
        });
        const grant = destinationAuthority.consumeGrant(
          event.sender.id,
          { operation: 'selected', destinationKind, resumeDrivePackage, photoIds, format, metadata, mode, quality, protection, disclosure },
          authorization,
        );
        const portable =
          protection === undefined
            ? undefined
            : {
                protection,
                resumeExisting: resumeDrivePackage,
                directory: grant.portable,
                password: portablePassword,
                destinationSignal: grant.signal,
              };
        const ids = authorized.photoIds ?? photoIds;
        let driveGuard: ReturnType<typeof guardDriveDisclosure> | undefined;
        let result: Awaited<ReturnType<ExportFacade['run']>>;
        try {
          if (grant.drive !== undefined) {
            if (
              driveLifecycle === undefined ||
              consent === undefined ||
              grant.signal === undefined ||
              authorized.disclosure === undefined
            ) {
              throw new Error('Drive export authorization is unavailable');
            }
            const effectiveMode = resolvePayloadMode(format ?? 'original', { mode, quality });
            driveGuard = guardDriveDisclosure(
              driveLifecycle,
              consent,
              grant.drive.assertCurrent,
              grant.signal,
              {
                boundary: 'export',
                photoIds: [...ids],
                destination: authorized.disclosure.destination,
                operation: authorized.disclosure.operation,
                mode: effectiveMode,
                payload: effectiveMode === 'baked' ? 'baked' : 'original',
                metadata: metadata ?? 'original',
              },
              authorized.disclosure,
            );
          }
          grant.drive?.assertCurrent();
          result = await getFacade().run(
            ids,
            grant.destination,
            format,
            metadata,
            { mode, quality },
            driveGuard?.disclosure ?? authorized.disclosure,
            portable,
            grant.drive === undefined || driveGuard === undefined ? undefined : { destination: grant.drive, signal: driveGuard.signal },
          );
        } finally {
          driveGuard?.release();
          grant.release?.();
        }
        const {
          failures: _failures,
          packagePath: _packagePath,
          drivePending: _drivePending,
          driveResumePackage: _driveResumePackage,
          driveReceipt,
          ...summary
        } = result;
        if (driveReceipt !== undefined) driveReceipts.set(event.sender.id, driveReceipt);
        if (grant.drive === undefined)
          getActivity?.().record({
            eventType: 'photo.exported',
            entityIds: authorized.photoIds ?? photoIds,
            outcome: result.failed > 0 || result.cancelled > 0 ? 'partial' : 'succeeded',
            payload: {
              format: format ?? 'original',
              metadata: metadata ?? 'original',
              mode: mode ?? null,
              ...disclosurePayload(authorized.disclosure),
              ...summary,
            },
          });
        return result;
      },
    )(request),
  );
  registrar.handle(channels.exportRunAll.name, (event, request: unknown) =>
    wrapHandler(channels.exportRunAll, async ({ authorization, metadata, mode, quality, disclosure }) => {
      const authorized = await authorizeDisclosure(consent, {
        boundary: 'export',
        payload: mode === 'baked' ? 'baked' : 'original',
        mode: mode ?? 'original-sidecars',
        metadata,
        disclosure,
      });
      const destination = destinationAuthority.consume(
        event.sender.id,
        { operation: 'all', metadata, mode, quality, disclosure },
        authorization,
      );
      const result =
        authorized.photoIds === undefined
          ? await getFacade().runAll(destination, metadata, { mode, quality }, authorized.disclosure)
          : await getFacade().run(
              authorized.photoIds,
              destination,
              mode === 'baked' ? 'jpeg' : 'original',
              metadata,
              { mode, quality },
              authorized.disclosure,
            );
      const { failures: _failures, drivePending: _drivePending, driveReceipt: _driveReceipt, ...summary } = result;
      getActivity?.().record({
        eventType: 'photo.exported',
        entityIds: [],
        outcome: result.failed > 0 || result.cancelled > 0 ? 'partial' : 'succeeded',
        payload: {
          format: mode === 'baked' ? 'jpeg' : 'original',
          metadata: metadata ?? 'original',
          mode: mode ?? null,
          scope: 'all',
          ...disclosurePayload(authorized.disclosure),
          ...summary,
        },
      });
      return result;
    })(request),
  );
  registrar.handle(channels.exportRunBoard.name, (event, request: unknown) =>
    wrapHandler(channels.exportRunBoard, async ({ authorization, ...input }) => {
      const destination = destinationAuthority.consume(event.sender.id, { operation: 'board', request: input }, authorization);
      const result = await getFacade().runBoard({ ...input, destination });
      getActivity?.().record({
        eventType: 'photo.exported',
        entityIds: input.board.placements.map((placement) => placement.photoId),
        outcome: result.cancelled || result.skipped > 0 ? 'partial' : 'succeeded',
        payload: {
          scope: 'moodboard',
          boardId: input.board.id,
          colorSpace: input.colorSpace,
          width: input.output.width,
          height: input.output.height,
          rendered: result.rendered,
          skipped: result.skipped,
        },
      });
      return result;
    })(request),
  );
  registrar.handle(channels.exportCancel.name, (_event, request: unknown) =>
    wrapHandler(channels.exportCancel, () => {
      getFacade().cancel();
      return {};
    })(request),
  );
  registrar.handle(channels.exportPreflight.name, (_event, request: unknown) =>
    wrapHandler(channels.exportPreflight, async ({ photoIds, mode }) => {
      const report = await getFacade().preflight(photoIds ?? null, mode);
      return { edited: report.edited, losses: [...report.losses] };
    })(request),
  );
  registrar.handle(channels.exportPickDestination.name, (event, request: unknown) =>
    wrapHandler(channels.exportPickDestination, async ({ intent }) => {
      if (intent.operation === 'selected' && intent.destinationKind === 'google-drive') {
        const facade = getFacade();
        if (facade.pickDriveDestination === undefined || driveLifecycle === undefined)
          return { path: null, authorization: null, driveError: 'Google Drive export is unavailable in this build.' };
        if (drivePickerSender !== undefined)
          return { path: null, authorization: null, driveError: 'A Google Drive folder selection is already active.' };
        drivePickerSender = event.sender.id;
        cancelDrivePicker = () => facade.cancelDrivePicker?.();
        try {
          const issuedContext = driveLifecycle.context();
          const assertCurrent = (): void => {
            if (driveLifecycle.context() !== issuedContext)
              throw new Error('The active library changed. Choose the Google Drive folder again.');
          };
          const drive = await facade.pickDriveDestination();
          if (drive === null) return { path: null, authorization: null };
          return {
            path: drive.folder.name,
            driveAccount: drive.account.label,
            authorization: destinationAuthority.issue(event.sender.id, intent, drive.folder.name, Date.now(), undefined, {
              ...drive,
              assertCurrent,
            }),
          };
        } catch (error) {
          return {
            path: null,
            authorization: null,
            driveError: error instanceof Error ? error.message : 'Google Drive folder selection failed.',
          };
        } finally {
          drivePickerSender = undefined;
          cancelDrivePicker = undefined;
        }
      }
      const path = await getFacade().pickDestination();
      const portable =
        path !== null && intent.operation === 'selected' && intent.protection !== undefined
          ? await identifyPortableDirectory(path).catch(() => {
              throw new Error('Encrypted export destination could not be verified');
            })
          : undefined;
      return {
        path,
        authorization: path === null ? null : destinationAuthority.issue(event.sender.id, intent, path, Date.now(), portable),
      };
    })(request),
  );
  registrar.handle(channels.exportCancelDrivePicker.name, (event, request: unknown) =>
    wrapHandler(channels.exportCancelDrivePicker, () => {
      if (drivePickerSender === event.sender.id) cancelDrivePicker?.();
      return {};
    })(request),
  );
  registrar.handle(channels.exportAcknowledgeDrive.name, (event, request: unknown) =>
    wrapHandler(channels.exportAcknowledgeDrive, async ({ receipt }) => {
      if (driveReceipts.get(event.sender.id) === receipt) {
        await getFacade().acknowledgeDrive?.(receipt);
        driveReceipts.delete(event.sender.id);
      }
      return {};
    })(request),
  );
  registrar.handle(channels.exportDriveStatus.name, (event, request: unknown) =>
    wrapHandler(channels.exportDriveStatus, async () => {
      const status = await getFacade().driveStatus?.();
      if (status?.phase === 'completed') driveReceipts.set(event.sender.id, status.receipt);
      return status ?? { phase: 'idle' as const };
    })(request),
  );
  registrar.handle(channels.exportDiscardDrive.name, (_event, request: unknown) =>
    wrapHandler(channels.exportDiscardDrive, async () => {
      await getFacade().discardDrive?.();
      return {};
    })(request),
  );
  registrar.handle(channels.exportRevokeDestination.name, (event, request: unknown) =>
    wrapHandler(channels.exportRevokeDestination, ({ authorization }) => ({
      revoked: destinationAuthority.revoke(event.sender.id, authorization),
    }))(request),
  );
}
