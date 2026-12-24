import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { defineMessages, useIntl } from 'react-intl';

import type { DriveExportStatus, ExportDestinationIntent, ExportPayloadMode } from '../../../shared/ipc/export-channels.js';
import type { DisclosurePreviewRequest } from '../../../shared/ipc/disclosure-channels.js';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { Icon } from '../components/Icon';
import { ProgressBar } from '../components/ProgressBar';
import { Segmented } from '../components/Segmented';
import { Switch } from '../components/Switch';
import { useFormats } from '../i18n/use-formats.js';
import { useAnnouncer } from '../components/LiveAnnouncer';
import { CopyableValue } from '../components/CopyableValue';
import type { PhotoCustodyStatus } from '../../../shared/backup/custody-status.js';
import { custodyPresentation } from '../backup/custody-presentation.js';
import { EXPORT_JPEG_QUALITIES, ExportEditsOptions, type ExportJpegQuality } from './ExportEditsOptions';
import { useExportPreflight } from './use-export-preflight.js';
import { DisclosurePreview } from '../disclosure/DisclosurePreview';
import { useDisclosurePreview } from '../disclosure/use-disclosure-preview.js';
import type { DisclosureDestination, DisclosureField } from '../../../shared/disclosure/policy.js';
import { requiresSourceOmission } from '../../../shared/disclosure/source-sidecars.js';
import { strengthOf } from '../../../shared/crypto/password-strength.js';
import type { PortableProtection } from '../../../shared/ipc/portable-channels.js';
import { PortableExportCredentials } from './PortableExportCredentials';

import './export.css';

const messages = defineMessages({
  allPhotos: { id: 'export.allPhotos', defaultMessage: 'Export all photos' },
  everyPhoto: { id: 'export.everyPhoto', defaultMessage: 'Every photo in this library' },
  unencryptedOriginals: { id: 'export.unencryptedOriginals', defaultMessage: 'Unencrypted originals' },
  allPhotosHint: {
    id: 'export.allPhotosHint',
    defaultMessage: 'Every original will be written as a plain, openable file to the folder you choose.',
  },
  itemFailures: { id: 'export.itemFailures', defaultMessage: 'View item failures' },
  copyDestination: { id: 'export.copy.destination', defaultMessage: 'export destination' },
  copyFailure: { id: 'export.copy.failure', defaultMessage: 'export failure' },
  metadata: { id: 'export.metadata.label', defaultMessage: 'Metadata' },
  metadataSource: { id: 'export.metadata.source', defaultMessage: 'Source' },
  metadataEdits: { id: 'export.metadata.edits', defaultMessage: 'Edits' },
  metadataNone: { id: 'export.metadata.none', defaultMessage: 'None' },
  metadataSourceHint: {
    id: 'export.metadata.sourceHint',
    defaultMessage: 'Copy retained source sidecars only when their metadata is permitted.',
  },
  metadataEditsHint: {
    id: 'export.metadata.editsHint',
    defaultMessage: 'Write title, description, and effective tags to a new XMP sidecar.',
  },
  metadataNoneHint: { id: 'export.metadata.noneHint', defaultMessage: 'Write no metadata sidecars.' },
  exportReasonSidecar: {
    id: 'export.reason.sidecar',
    defaultMessage: 'A source sidecar cannot be inspected. Choose Metadata: Edits or None.',
  },
  exportTo: { id: 'export.destination.kind', defaultMessage: 'Export to' },
  exportDestination: { id: 'export.destination.label', defaultMessage: 'Export destination' },
  folder: { id: 'export.destination.folder', defaultMessage: 'Folder' },
  drive: { id: 'export.destination.drive', defaultMessage: 'Google Drive' },
  chooseDrive: { id: 'export.drive.choose', defaultMessage: 'Choose Drive folder…' },
  driveProgress: { id: 'export.drive.progress', defaultMessage: 'Uploading to Google Drive' },
  driveDone: { id: 'export.drive.done', defaultMessage: '{count, plural, one {# photo} other {# photos}} exported to Google Drive.' },
  drivePending: {
    id: 'export.drive.pending',
    defaultMessage: 'Retry with the same selection, options, account, and folder to continue this export.',
  },
  driveRetry: { id: 'export.drive.retry', defaultMessage: 'Retry Drive export' },
  driveViewReceipt: { id: 'export.drive.viewReceipt', defaultMessage: 'View completed Drive export' },
  driveUnreadable: {
    id: 'export.drive.unreadable',
    defaultMessage: 'Overlook could not open the local retry data. Discard the pending export to start again.',
  },
  driveResumePackage: { id: 'export.drive.resumePackage', defaultMessage: 'Resume encrypted package' },
  driveRetainedCredential: {
    id: 'export.drive.retainedCredential',
    defaultMessage: 'The existing encrypted package keeps its original password or key file.',
  },

  driveDiscard: { id: 'export.drive.discard', defaultMessage: 'Discard pending Drive export' },
  driveDiscardConfirm: {
    id: 'export.drive.discardConfirm',
    defaultMessage: 'Discard the local retry data? Files already uploaded stay in Google Drive.',
  },
  driveCollision: {
    id: 'export.drive.collision',
    defaultMessage: 'Overlook adds a numbered suffix when it finds a name collision. Google Drive may hide some existing files.',
  },
  drivePicking: { id: 'export.drive.picking', defaultMessage: 'Finish choosing a folder in your browser.' },

  applePhotos: { id: 'export.destination.applePhotos', defaultMessage: 'Apple Photos' },
  photoKitMetadataHint: {
    id: 'export.photoKit.metadataHint',
    defaultMessage: 'The original bytes, embedded metadata, creation date, and location are preserved where PhotoKit supports them.',
  },
  photoKitDecryptHint: {
    id: 'export.photoKit.decryptHint',
    defaultMessage: 'Apple Photos receives plain originals and may retain them after Overlook locks. Only this reviewed selection is sent.',
  },
  photoKitAccessHint: {
    id: 'export.photoKit.accessHint',
    defaultMessage: 'Export requests add-only Photos access. It cannot read or synchronize your Photos library.',
  },
  photoKitDone: {
    id: 'export.photoKit.done',
    defaultMessage: '{count} {count, plural, one {photo} other {photos}} exported and decrypted to Apple Photos.',
  },
  exportReasonEdits: {
    id: 'export.reason.edits',
    defaultMessage: 'Confirm the edits that won’t be exported, or choose another mode.',
  },
  exportReasonBlocked: { id: 'export.reason.blocked', defaultMessage: 'Include the withheld field, or export Baked.' },
  portableHint: { id: 'export.portable.hint', defaultMessage: 'Turn this off to write one portable encrypted package.' },
  portableProgress: { id: 'export.portable.progress', defaultMessage: 'Encrypting package' },
  portableDone: {
    id: 'export.portable.complete',
    defaultMessage: 'Encrypted package saved with {count, plural, one {# photo} other {# photos}}.',
  },
  portablePath: { id: 'export.portable.path', defaultMessage: 'encrypted package path' },
  portableFailure: {
    id: 'export.portable.failure',
    defaultMessage: 'The encrypted package could not be written. Check the destination and credential, then try again.',
  },
});

// ExportDialog (#99): the design's 420px export flow, safety copy verbatim
// (#497 adds the declared payload mode — Bake / Original + XMP / Original
// only — and the ADR-0031 §6 loss report that gates Export).
// The decrypt switch keeps the existing plain folder default. Selected-photo
// folder exports can opt into ADR-0039's portable package.

export interface ExportDialogProps {
  readonly open: boolean;
  /** The selection to export. */
  readonly photoIds: readonly string[];
  /** Export all ordinary visible library photos through the main-process scope. */
  readonly allPhotos?: boolean | undefined;
  readonly onClose: () => void;
}

type Phase = 'options' | 'running' | 'done';

interface Bar {
  readonly done: number;
  readonly total: number;
}

interface DestinationSelection {
  readonly path: string;
  readonly authorization: string;
  readonly driveAccount?: string | undefined;
}

export function ExportDialog({ open, photoIds, allPhotos = false, onClose }: ExportDialogProps): ReactElement | null {
  const intl = useIntl();
  const { formatCount } = useFormats();
  const { announce } = useAnnouncer();
  const destinationLabelId = useId();
  const metadataLabelId = useId();
  const exportReasonId = useId();
  const [phase, setPhase] = useState<Phase>('options');
  const [mode, setMode] = useState<ExportPayloadMode>('original-sidecars');
  const [quality, setQuality] = useState<ExportJpegQuality>('high');
  // The confirmation belongs to one loss list: when the list changes, it
  // resets (#1307).
  const [acknowledgedLosses, setAcknowledgedLosses] = useState<string | null>(null);
  const [metadata, setMetadata] = useState<'original' | 'overlook' | 'none'>('original');
  const [destinationKind, setDestinationKind] = useState<'folder' | 'apple-photos' | 'google-drive'>('folder');
  const [decrypt, setDecrypt] = useState(true);
  const [protection, setProtection] = useState<PortableProtection>('password');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [packagePath, setPackagePath] = useState<string | null>(null);
  const drive = destinationKind === 'google-drive';
  const encrypted = !decrypt && !allPhotos && destinationKind !== 'apple-photos';
  const progressLabel = drive
    ? intl.formatMessage(messages.driveProgress)
    : encrypted
      ? intl.formatMessage(messages.portableProgress)
      : 'Decrypting and writing files';
  const [drivePending, setDrivePending] = useState(false);
  const [driveStatus, setDriveStatus] = useState<DriveExportStatus | null>(null);
  const [retainedPackage, setRetainedPackage] = useState(false);
  const resumeDrivePackage = drive && encrypted && retainedPackage;
  const [driveReceipt, setDriveReceipt] = useState<string | null>(null);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [pickingDrive, setPickingDrive] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [discardingDrive, setDiscardingDrive] = useState(false);
  const pickerRequestRef = useRef(0);
  const [destination, setDestination] = useState<DestinationSelection | null>(null);
  const [bar, setBar] = useState<Bar>({ done: 0, total: allPhotos ? 0 : photoIds.length });
  const [exported, setExported] = useState(0);
  const [failed, setFailed] = useState(0);
  const [failures, setFailures] = useState<
    readonly { readonly fileName: string; readonly reason: string; readonly custody?: PhotoCustodyStatus | undefined }[]
  >([]);
  const [cancelled, setCancelled] = useState(0);
  const [previewTranscodes, setPreviewTranscodes] = useState(0);
  const [bakedEdits, setBakedEdits] = useState(0);
  const [editSidecars, setEditSidecars] = useState(0);
  const [runError, setRunError] = useState(false);
  // The preview proposes widening; only main's native ceremony can authorize it.
  const [disclosureDestination, setDisclosureDestination] = useState<DisclosureDestination>('shared');
  const [widen, setWiden] = useState<readonly DisclosureField[]>([]);
  const preflight = useExportPreflight(photoIds, allPhotos, mode, open && destinationKind !== 'apple-photos');
  const destinationClass = drive ? ('shared' as const) : disclosureDestination;
  const disclosureIntent = { destination: destinationClass, operation: { narrow: [], widen: [] } };
  const previewRequest: DisclosurePreviewRequest = {
    boundary: destinationKind === 'apple-photos' ? 'photo-kit' : 'export',
    destination: destinationClass,
    ...(allPhotos ? {} : { photoIds: [...photoIds] }),
    payload: destinationKind !== 'apple-photos' && mode === 'baked' ? 'baked' : 'original',
    mode: destinationKind === 'apple-photos' ? 'original' : mode,
    metadata: destinationKind === 'apple-photos' ? 'original' : metadata,
    operation: { narrow: [], widen: [...widen] },
  };
  const disclosurePreview = useDisclosurePreview(open && phase === 'options' ? previewRequest : null);
  const sourceSidecarInvalid = disclosurePreview?.sourceSidecars?.some((sidecar) => requiresSourceOmission(sidecar.status)) ?? false;
  const disclosureBlocked = disclosurePreview === null || disclosurePreview.blocked.length > 0 || sourceSidecarInvalid;

  useEffect(() => {
    if (!open || !drive || phase !== 'options') return;
    let current = true;
    void window.overlook.export.driveStatus({}).then(
      (status) => {
        if (current) setDriveStatus(status);
      },
      () => {
        if (current) {
          setDriveStatus({ phase: 'idle' });
          setRunError(true);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [drive, open, phase]);

  useEffect(() => {
    if (phase !== 'running') {
      return;
    }
    return destinationKind === 'apple-photos'
      ? window.overlook.photoKit.onProgress((payload) => {
          if (payload.operation === 'export') setBar({ done: payload.done, total: payload.total });
        })
      : window.overlook.export.onProgress((payload) => {
          setBar(payload);
        });
  }, [destinationKind, phase]);

  const progressQuarter = bar.total === 0 ? -1 : Math.floor((bar.done / bar.total) * 4);
  const announcedProgressQuarterRef = useRef(-2);
  useEffect(() => {
    if (phase !== 'running' || progressQuarter < 0 || announcedProgressQuarterRef.current === progressQuarter) return;
    announcedProgressQuarterRef.current = progressQuarter;
    announce(`${progressLabel}: ${formatCount(bar.done)} of ${formatCount(bar.total)}`, 'polite', 'export-progress');
  }, [announce, bar.done, bar.total, formatCount, phase, progressLabel, progressQuarter]);

  if (!open) {
    return null;
  }

  const count = photoIds.length;
  const noun = count === 1 ? 'photo' : 'photos';
  const exportLabel = allPhotos
    ? intl.formatMessage(messages.allPhotos)
    : resumeDrivePackage
      ? intl.formatMessage(messages.driveResumePackage)
      : `Export ${formatCount(count)} ${noun}`;
  // One declared payload mode (ADR-0031 §6); `format` keeps the wire shape.
  const format = mode === 'baked' ? 'jpeg' : 'original';
  const edits = mode === 'baked' ? { mode, quality: EXPORT_JPEG_QUALITIES[quality] } : { mode };
  const lossKey = (preflight?.losses ?? []).map((loss) => `${loss.photoId}:${loss.reason}`).join('\n');
  const acknowledged = lossKey !== '' && acknowledgedLosses === lossKey;
  const editsBlocked = destinationKind !== 'apple-photos' && lossKey !== '' && !acknowledged;
  // Export is unavailable, not disabled, when the user has something to do
  // about it, and says what (#1307).
  const exportReason = editsBlocked
    ? intl.formatMessage(messages.exportReasonEdits)
    : sourceSidecarInvalid
      ? intl.formatMessage(messages.exportReasonSidecar)
      : disclosurePreview !== null && disclosurePreview.blocked.length > 0
        ? intl.formatMessage(messages.exportReasonBlocked)
        : undefined;
  const intent: ExportDestinationIntent = allPhotos
    ? { operation: 'all', metadata, ...edits, disclosure: disclosureIntent }
    : {
        operation: 'selected',
        ...(drive ? { destinationKind: 'google-drive' as const } : {}),
        ...(resumeDrivePackage ? { resumeDrivePackage: true as const } : {}),
        photoIds: [...photoIds],
        format,
        metadata,
        ...edits,
        disclosure: disclosureIntent,
        ...(encrypted ? { protection } : {}),
      };
  const passwordReady =
    !encrypted ||
    resumeDrivePackage ||
    (password.length >= 8 && password.length <= 1024 && password === confirmation && strengthOf(password).score >= 3);

  const clearPassword = (): void => {
    setPassword('');
    setConfirmation('');
  };

  const discardDestination = (): void => {
    pickerRequestRef.current += 1;
    if (pickingDrive) {
      setPickingDrive(false);
      void window.overlook.export.cancelDrivePicker({});
    }
    if (destination !== null) {
      void window.overlook.export.revokeDestination({ authorization: destination.authorization });
      setDestination(null);
    }
  };

  const pickDriveFolder = (): void => {
    discardDestination();
    setDriveError(null);
    setPickingDrive(true);
    const request = ++pickerRequestRef.current;
    void window.overlook.export
      .pickDestination({ intent })
      .then((choice) => {
        if (request !== pickerRequestRef.current) {
          if (choice.authorization !== null) void window.overlook.export.revokeDestination({ authorization: choice.authorization });
          return;
        }
        setDriveError(choice.driveError ?? null);
        if (choice.path !== null && choice.authorization !== null)
          setDestination({ path: choice.path, authorization: choice.authorization, driveAccount: choice.driveAccount });
      })
      .catch(() => {
        if (request === pickerRequestRef.current) setRunError(true);
      })
      .finally(() => {
        if (request === pickerRequestRef.current) setPickingDrive(false);
      });
  };

  const close = (): void => {
    discardDestination();
    if (driveReceipt !== null) void window.overlook.export.acknowledgeDrive({ receipt: driveReceipt }).catch(() => undefined);
    onClose();
  };

  const viewDriveReceipt = (status: Extract<DriveExportStatus, { phase: 'completed' }>): void => {
    setDriveReceipt(status.receipt);
    setExported(status.exported);
    setDrivePending(false);
    setFailed(0);
    setCancelled(0);
    setRunError(false);
    setPreviewTranscodes(0);
    setBakedEdits(0);
    setEditSidecars(0);
    setPhase('done');
    announce(intl.formatMessage(messages.driveDone, { count: status.exported }));
  };

  const start = (): void => {
    const run = async () => {
      const preview = widen.length === 0 ? null : await window.overlook.disclosure.preview({ ...previewRequest, confirmWidening: true });
      if (widen.length > 0 && preview?.consent === undefined) {
        setPhase('options');
        return null;
      }
      const disclosure = { ...disclosureIntent, ...(preview?.consent === undefined ? {} : { consent: preview.consent }) };
      if (encrypted) clearPassword();
      return destinationKind === 'apple-photos'
        ? window.overlook.photoKit.export({ photoIds: [...photoIds], disclosure })
        : destination === null
          ? null
          : allPhotos
            ? window.overlook.export.runAll({ authorization: destination.authorization, metadata, ...edits, disclosure })
            : window.overlook.export.run({
                photoIds: [...photoIds],
                ...(drive ? { destinationKind: 'google-drive' as const } : {}),
                ...(resumeDrivePackage ? { resumeDrivePackage: true as const } : {}),
                authorization: destination.authorization,
                format,
                metadata,
                ...edits,
                disclosure,
                ...(encrypted ? { protection, ...(resumeDrivePackage ? {} : { portablePassword: { password, confirmation } }) } : {}),
              });
    };
    setRunError(false);
    if (drive) setBar({ done: 0, total: 0 });
    setPhase('running');
    void run()
      .then((summary) => {
        if (summary === null) return;
        setExported(summary.exported);
        setDrivePending('drivePending' in summary && summary.drivePending === true);
        setRetainedPackage('driveResumePackage' in summary && summary.driveResumePackage === true);
        setDriveReceipt('driveReceipt' in summary && typeof summary.driveReceipt === 'string' ? summary.driveReceipt : null);
        setFailed(summary.failed);
        setFailures(summary.failures);
        setCancelled(summary.cancelled);
        const path = 'packagePath' in summary && typeof summary.packagePath === 'string' ? summary.packagePath : null;
        setPackagePath(path);
        setPreviewTranscodes(
          'previewTranscodes' in summary && typeof summary.previewTranscodes === 'number' ? summary.previewTranscodes : 0,
        );
        setBakedEdits('bakedEdits' in summary && typeof summary.bakedEdits === 'number' ? summary.bakedEdits : 0);
        setEditSidecars('editSidecars' in summary && typeof summary.editSidecars === 'number' ? summary.editSidecars : 0);
        setPhase('done');
        if (summary.failed > 0) {
          const custodyFailure = summary.failures
            .map((failure) => ('custody' in failure ? (failure as { readonly custody?: PhotoCustodyStatus }).custody : undefined))
            .find((custody): custody is PhotoCustodyStatus => custody !== undefined);
          announce(
            custodyFailure === undefined
              ? `Export finished with ${formatCount(summary.failed)} ${summary.failed === 1 ? 'failure' : 'failures'}`
              : custodyPresentation(intl, custodyFailure).text,
            'assertive',
          );
        } else if (summary.cancelled > 0) {
          announce(`Export cancelled after ${formatCount(summary.exported)} ${summary.exported === 1 ? 'photo' : 'photos'}`);
        } else if (drive) {
          announce(intl.formatMessage(messages.driveDone, { count: summary.exported }));
        } else if (path !== null) {
          announce(intl.formatMessage(messages.portableDone, { count: summary.exported }));
        } else {
          announce(
            `Export complete: ${formatCount(summary.exported)} ${summary.exported === 1 ? 'photo' : 'photos'} exported and decrypted`,
          );
        }
      })
      .catch(() => {
        setRunError(true);
        if (destinationKind === 'folder') {
          setDestination(null);
          setPhase('options');
        } else {
          setPhase('done');
        }
        announce('Export failed. No source photos were changed.', 'assertive');
      });
  };

  return (
    <Dialog
      open={open}
      title="Export"
      icon="share"
      width={420}
      onClose={phase === 'running' ? undefined : close}
      footer={
        phase === 'options' ? (
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon="share"
              disabled={
                exportReason === undefined &&
                (!passwordReady || disclosureBlocked || (destinationKind !== 'apple-photos' && destination === null))
              }
              aria-disabled={exportReason === undefined ? undefined : true}
              aria-describedby={exportReason === undefined ? undefined : exportReasonId}
              onClick={exportReason === undefined ? start : undefined}
            >
              {exportLabel}
            </Button>
            {exportReason === undefined ? null : (
              <p id={exportReasonId} className="ovl-export__footerReason prose-note" data-testid="export-reason">
                {exportReason}
              </p>
            )}
          </>
        ) : phase === 'running' ? (
          <Button
            variant="ghost"
            onClick={() => {
              if (destinationKind === 'apple-photos') void window.overlook.photoKit.cancel();
              else void window.overlook.export.cancel({});
            }}
          >
            Cancel
          </Button>
        ) : (
          <>
            {drivePending ? (
              <Button
                variant="secondary"
                onClick={() => {
                  discardDestination();
                  setDriveStatus(null);
                  setPhase('options');
                }}
              >
                {intl.formatMessage(messages.driveRetry)}
              </Button>
            ) : null}
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </>
        )
      }
    >
      {phase === 'options' ? (
        <div className="ovl-export__options">
          <div className="ovl-export__card">
            <Icon name="image" size={16} />
            <div className="ovl-export__cardTitle">
              {allPhotos ? intl.formatMessage(messages.everyPhoto) : `${formatCount(count)} ${noun} selected`}
            </div>
          </div>
          <div className="ovl-export__row">
            <span>{intl.formatMessage(messages.exportTo)}</span>
            <Segmented
              label={intl.formatMessage(messages.exportDestination)}
              value={destinationKind}
              onChange={(next) => {
                if (next !== destinationKind) {
                  discardDestination();
                  clearPassword();
                  setDecrypt(true);
                  setDriveError(null);
                  setDriveStatus(null);
                  setConfirmDiscard(false);
                  if (next === 'google-drive' || drive) setWiden([]);
                }
                setDestinationKind(next);
              }}
              options={[
                { value: 'folder', icon: 'folder', label: intl.formatMessage(messages.folder) },
                ...(!allPhotos
                  ? [{ value: 'google-drive' as const, icon: 'folder' as const, label: intl.formatMessage(messages.drive) }]
                  : []),
                { value: 'apple-photos', icon: 'image', label: intl.formatMessage(messages.applePhotos), disabled: allPhotos },
              ]}
            />
          </div>
          <ExportEditsOptions
            mode={mode}
            onModeChange={(next) => {
              if (next !== mode) discardDestination();
              setMode(next);
              setAcknowledgedLosses(null);
            }}
            quality={quality}
            onQualityChange={(next) => {
              if (next !== quality) discardDestination();
              setQuality(next);
            }}
            disabled={destinationKind === 'apple-photos'}
            preflight={preflight}
            acknowledged={acknowledged}
            onAcknowledge={(checked) => setAcknowledgedLosses(checked ? lossKey : null)}
          />
          <div className="ovl-export__row" role="group" aria-labelledby={metadataLabelId}>
            <span id={metadataLabelId}>{intl.formatMessage(messages.metadata)}</span>
            <Segmented
              label={intl.formatMessage(messages.metadata)}
              value={destinationKind === 'apple-photos' ? 'original' : metadata}
              disabled={destinationKind === 'apple-photos'}
              onChange={(next) => {
                if (next !== metadata) discardDestination();
                setMetadata(next);
              }}
              options={[
                { value: 'original', label: intl.formatMessage(messages.metadataSource) },
                { value: 'overlook', label: intl.formatMessage(messages.metadataEdits) },
                { value: 'none', label: intl.formatMessage(messages.metadataNone) },
              ]}
            />
          </div>
          <div className="ovl-export__metadataHint">
            {destinationKind === 'apple-photos'
              ? intl.formatMessage(messages.photoKitMetadataHint)
              : intl.formatMessage(
                  metadata === 'original'
                    ? messages.metadataSourceHint
                    : metadata === 'overlook'
                      ? messages.metadataEditsHint
                      : messages.metadataNoneHint,
                )}
          </div>
          <DisclosurePreview
            preview={disclosurePreview}
            destination={destinationClass}
            fixedDestination={drive}
            onDestinationChange={(next) => {
              if (next !== disclosureDestination) discardDestination();
              setDisclosureDestination(next);
            }}
            widen={widen}
            onWidenChange={(next) => {
              discardDestination();
              setWiden(next);
            }}
          />
          <div className="ovl-export__decrypt">
            <div>
              <div className="ovl-export__decryptTitle">
                {allPhotos ? intl.formatMessage(messages.unencryptedOriginals) : 'Decrypt originals'}
              </div>
              <div className="ovl-export__decryptHint">
                {destinationKind === 'apple-photos'
                  ? intl.formatMessage(messages.photoKitDecryptHint)
                  : allPhotos
                    ? intl.formatMessage(messages.allPhotosHint)
                    : intl.formatMessage(messages.portableHint)}
              </div>
            </div>
            {allPhotos || destinationKind === 'apple-photos' ? null : (
              <Switch
                checked={decrypt}
                onChange={(value) => {
                  discardDestination();
                  clearPassword();
                  setDecrypt(value);
                }}
                label="Decrypt originals"
              />
            )}
          </div>
          {resumeDrivePackage ? (
            <p className="prose-note">{intl.formatMessage(messages.driveRetainedCredential)}</p>
          ) : encrypted ? (
            <PortableExportCredentials
              protection={protection}
              changeProtection={(value) => {
                if (value !== protection) {
                  discardDestination();
                  clearPassword();
                  setProtection(value);
                }
              }}
              password={password}
              changePassword={setPassword}
              confirmation={confirmation}
              changeConfirmation={setConfirmation}
            />
          ) : null}
          {drive ? (
            <>
              <div className="ovl-export__row" role="group" aria-labelledby={destinationLabelId}>
                <span id={destinationLabelId}>{intl.formatMessage(messages.drive)}</span>
                {driveStatus?.phase === 'completed' ? (
                  <Button variant="secondary" size="sm" onClick={() => viewDriveReceipt(driveStatus)}>
                    {intl.formatMessage(messages.driveViewReceipt)}
                  </Button>
                ) : driveStatus?.phase === 'unreadable' ? null : (
                  <Button
                    variant="secondary"
                    icon="folder"
                    size="sm"
                    disabled={pickingDrive || discardingDrive || driveStatus === null}
                    onClick={pickDriveFolder}
                  >
                    {destination?.path ?? intl.formatMessage(messages.chooseDrive)}
                  </Button>
                )}
              </div>
              {pickingDrive ? (
                <p className="prose-note" role="status">
                  {intl.formatMessage(messages.drivePicking)}
                </p>
              ) : null}
              {destination?.driveAccount === undefined ? null : <p className="prose-note">{destination.driveAccount}</p>}
              {driveStatus?.phase === 'unreadable' ? (
                <p className="prose-note" role="alert">
                  {intl.formatMessage(messages.driveUnreadable)}
                </p>
              ) : driveStatus?.phase === 'completed' ? null : (
                <p className="prose-note">{intl.formatMessage(messages.driveCollision)}</p>
              )}
              {driveError === null ? null : (
                <p className="prose-note" role="alert">
                  {driveError}
                </p>
              )}
              {driveStatus?.phase !== 'completed' &&
              (drivePending || driveStatus?.phase === 'pending' || driveStatus?.phase === 'unreadable') ? (
                <div>
                  {confirmDiscard ? <p className="prose-note">{intl.formatMessage(messages.driveDiscardConfirm)}</p> : null}
                  <Button
                    variant="ghost"
                    disabled={discardingDrive}
                    onClick={() => {
                      if (!confirmDiscard) {
                        setConfirmDiscard(true);
                        return;
                      }
                      discardDestination();
                      setDiscardingDrive(true);
                      void window.overlook.export
                        .discardDrive({})
                        .then(() => {
                          setConfirmDiscard(false);
                          setDrivePending(false);
                          setRetainedPackage(false);
                          setDriveStatus({ phase: 'idle' });
                        })
                        .catch(() => setRunError(true))
                        .finally(() => setDiscardingDrive(false));
                    }}
                  >
                    {intl.formatMessage(messages.driveDiscard)}
                  </Button>
                </div>
              ) : null}
            </>
          ) : destinationKind === 'folder' ? (
            <div className="ovl-export__row" role="group" aria-labelledby={destinationLabelId}>
              <span id={destinationLabelId}>Destination</span>
              <Button
                variant="secondary"
                icon="folder"
                size="sm"
                onClick={() => {
                  void window.overlook.export.pickDestination({ intent }).then(({ path, authorization }) => {
                    if (path !== null && authorization !== null) {
                      setRunError(false);
                      setDestination({ path, authorization });
                    }
                  });
                }}
              >
                {destination === null ? 'Choose folder…' : (destination.path.split('/').at(-1) ?? destination.path)}
              </Button>
            </div>
          ) : (
            <div className="ovl-export__photosNotice prose-note">
              <Icon name="info" size={12} />
              {intl.formatMessage(messages.photoKitAccessHint)}
            </div>
          )}
          {destinationKind !== 'folder' || destination === null ? null : (
            <CopyableValue
              value={destination.path}
              label={intl.formatMessage(messages.copyDestination)}
              className="ovl-export__destinationPath"
            />
          )}
          {runError ? (
            <div className="ovl-export__failed" role="alert">
              <Icon name="triangle-alert" size={15} />
              {encrypted ? intl.formatMessage(messages.portableFailure) : 'Export failed — check the destination and try again.'}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="ovl-export__running">
          <ProgressBar
            label={drive || encrypted ? progressLabel : 'Decrypting & writing files'}
            tone="cyan"
            value={bar.done}
            max={Math.max(bar.total, 1)}
            detail={`${formatCount(bar.done)} / ${formatCount(bar.total)}`}
          />
          {phase === 'done' ? (
            runError || failed > 0 || cancelled > 0 ? (
              <div className="ovl-export__failed" role="alert">
                <Icon name="triangle-alert" size={15} />
                {runError
                  ? 'Export failed — check the destination and try again.'
                  : `${[
                      `${formatCount(exported)} exported`,
                      ...(failed > 0 ? [`${formatCount(failed)} failed`] : []),
                      ...(cancelled > 0 ? [`${formatCount(cancelled)} cancelled`] : []),
                    ].join(' · ')}.`}
                {drivePending ? <p className="prose-note">{intl.formatMessage(messages.drivePending)}</p> : null}
                {failures.length > 0 ? (
                  <details>
                    <summary>{intl.formatMessage(messages.itemFailures)}</summary>
                    <ul>
                      {failures.map(({ fileName, reason, custody }) => {
                        const detail = custody === undefined ? reason : custodyPresentation(intl, custody).text;
                        return (
                          <li key={`${fileName}:${reason}`}>
                            <CopyableValue
                              value={`${fileName}: ${detail}`}
                              label={intl.formatMessage(messages.copyFailure)}
                              prose
                              className="ovl-export__failureValue"
                            />
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                ) : null}
              </div>
            ) : (
              <div className="ovl-export__done">
                <Icon name="circle-check" size={15} />
                {destinationKind === 'apple-photos'
                  ? intl.formatMessage(messages.photoKitDone, { count: exported })
                  : drive
                    ? intl.formatMessage(messages.driveDone, { count: exported })
                    : packagePath === null
                      ? `${formatCount(exported)} ${exported === 1 ? 'photo' : 'photos'} exported and decrypted.`
                      : intl.formatMessage(messages.portableDone, { count: exported })}
                {previewTranscodes > 0 ? ` ${formatCount(previewTranscodes)} from RAW previews (preview resolution).` : ''}
                {bakedEdits > 0 ? ` ${formatCount(bakedEdits)} with edits baked.` : ''}
                {editSidecars > 0 ? ` ${formatCount(editSidecars)} edit ${editSidecars === 1 ? 'sidecar' : 'sidecars'} written.` : ''}
              </div>
            )
          ) : null}
          {phase === 'done' && packagePath !== null ? (
            <CopyableValue value={packagePath} label={intl.formatMessage(messages.portablePath)} className="ovl-export__destinationPath" />
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
