import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { defineMessages, useIntl } from 'react-intl';

import type { OverlookApi } from '../../../shared/ipc/api.js';
import type { ImportStage } from '../../../shared/ipc/channels.js';
import { formatImportMedia } from './import-labels.js';
import { Icon } from '../components/Icon.js';
import { ProgressBar } from '../components/ProgressBar.js';
import { useFormats } from '../i18n/use-formats.js';

type Operation = 'sd' | 'folder' | 'drop' | 'run';
export type ImportRunResult = Awaited<ReturnType<OverlookApi['import']['run']>>;
export type ImportFileCount = { readonly done: number; readonly total: number };

const messages = defineMessages({
  finding: { id: 'import.progress.finding', defaultMessage: 'Finding files…' },
  checking: { id: 'import.progress.checking', defaultMessage: 'Checking files for duplicates' },
  preparing: { id: 'import.progress.preparing', defaultMessage: 'Preparing files for import…' },
  preparingLibrary: { id: 'import.progress.preparingLibrary', defaultMessage: 'Preparing the import in your library…' },
  finalizing: { id: 'import.progress.finalizing', defaultMessage: 'Finalizing import…' },
  cancelling: { id: 'import.progress.cancelling', defaultMessage: 'Cancelling import…' },
  copying: { id: 'import.progress.copying', defaultMessage: 'Copying & encrypting' },
  moving: { id: 'import.progress.moving', defaultMessage: 'Moving & encrypting' },
  thumbnails: { id: 'import.progress.thumbnails', defaultMessage: 'Generating thumbnails' },
  cancelled: { id: 'import.progress.cancelledBeforeCopy', defaultMessage: 'Import cancelled while checking files.' },
  failedScan: { id: 'import.progress.failedScan', defaultMessage: 'Could not scan the selected files.' },
  failedRun: {
    id: 'import.progress.failedRun',
    defaultMessage: 'Import did not finish. Check the library and source before trying again.',
  },
  partialResult: { id: 'import.progress.partialResult', defaultMessage: '{counts} — every retained source remains untouched.' },
  copyComplete: { id: 'import.progress.copyComplete', defaultMessage: 'All {media} imported and encrypted.' },
  noNewFiles: { id: 'import.progress.noNewFiles', defaultMessage: 'No new files imported.' },
  moveComplete: {
    id: 'import.move.complete',
    defaultMessage: '{media} imported · {moved} moved · {retained} retained after encrypted custody verification.',
  },
});

export function useImportStageProgress() {
  const requestIds = useRef<Partial<Record<Operation, string>>>({});
  const [progress, setProgress] = useState<Partial<Record<Operation, ImportStage | undefined>>>({});

  useEffect(
    () =>
      window.overlook.import.onStageProgress(({ requestId, progress: update }) => {
        const current = requestIds.current;
        const operation = (Object.keys(current) as Operation[]).find((key) => current[key] === requestId);
        if (operation !== undefined) setProgress((previous) => ({ ...previous, [operation]: update }));
      }),
    [],
  );

  const begin = useCallback((operation: Operation): string => {
    const requestId = crypto.randomUUID();
    requestIds.current[operation] = requestId;
    setProgress((previous) => ({ ...previous, [operation]: undefined }));
    return requestId;
  }, []);
  const clear = (operation: Operation): void => {
    delete requestIds.current[operation];
    setProgress((previous) => ({ ...previous, [operation]: undefined }));
  };
  const isCurrent = useCallback((operation: Operation, requestId: string): boolean => requestIds.current[operation] === requestId, []);
  const currentRequest = (operation: Operation): string | undefined => requestIds.current[operation];
  return { begin, clear, currentRequest, isCurrent, progress };
}

export function ImportFileProgress({
  copy,
  thumbnails,
  total,
  moving,
}: {
  readonly copy: ImportFileCount;
  readonly thumbnails: ImportFileCount;
  readonly total: number;
  readonly moving: boolean;
}): ReactElement | null {
  const intl = useIntl();
  const { formatCount } = useFormats();
  const copyTotal = copy.total || total;
  const thumbnailTotal = thumbnails.total || total;
  if (copyTotal === 0 && thumbnailTotal === 0) return null;
  return (
    <>
      <ProgressBar
        label={intl.formatMessage(moving ? messages.moving : messages.copying)}
        tone="green"
        value={copy.done}
        max={Math.max(copyTotal, 1)}
        detail={`${formatCount(copy.done)} / ${formatCount(copyTotal)}`}
      />
      <ProgressBar
        label={intl.formatMessage(messages.thumbnails)}
        value={thumbnails.done}
        max={Math.max(thumbnailTotal, 1)}
        detail={`${formatCount(thumbnails.done)} / ${formatCount(thumbnailTotal)}`}
      />
    </>
  );
}

export function ImportActivity({
  progress,
  running = false,
  preparing = false,
  cancelling = false,
}: {
  readonly progress: ImportStage | undefined;
  readonly running?: boolean;
  readonly preparing?: boolean;
  readonly cancelling?: boolean;
}): ReactElement | null {
  const intl = useIntl();
  const { formatCount } = useFormats();
  if (!cancelling && progress?.stage === 'importing' && progress.total > 0) return null;
  if (!cancelling && progress?.stage === 'checking' && progress.total > 0 && (!running || progress.done < progress.total)) {
    const label = intl.formatMessage(messages.checking);
    return (
      <>
        <span className="ovl-sr-only" role="status">
          {label}
        </span>
        <ProgressBar
          label={label}
          value={progress.done}
          max={progress.total}
          detail={`${formatCount(progress.done)} / ${formatCount(progress.total)}`}
        />
      </>
    );
  }
  const message = cancelling
    ? messages.cancelling
    : progress?.stage === 'finalizing' || progress?.stage === 'importing'
      ? messages.finalizing
      : running && progress?.stage === 'checking'
        ? messages.preparingLibrary
        : preparing
          ? messages.preparing
          : messages.finding;
  return (
    <div className="ovl-import__activity" role="status">
      <Icon name="loader" size={14} />
      {intl.formatMessage(message)}
    </div>
  );
}

export function ImportScanError(): ReactElement {
  const intl = useIntl();
  return (
    <div className="ovl-import__failed" role="alert">
      <Icon name="triangle-alert" size={15} />
      {intl.formatMessage(messages.failedScan)}
    </div>
  );
}

export function ImportResult({ result, moving }: { readonly result: ImportRunResult | 'error'; readonly moving: boolean }): ReactElement {
  const intl = useIntl();
  const { formatCount } = useFormats();
  if (result === 'error' || result.cancelledDuringScan === true) {
    const failed = result === 'error';
    return (
      <div className="ovl-import__failed" role={failed ? 'alert' : 'status'}>
        <Icon name="triangle-alert" size={15} />
        {intl.formatMessage(failed ? messages.failedRun : messages.cancelled)}
      </div>
    );
  }

  const { imported, moved, retained, sidecars, duplicates, cancelled, failed } = result;
  if (failed > 0 || cancelled > 0 || (moving && retained > 0)) {
    const counts = [
      `${formatImportMedia(intl, result.importedKinds, imported)} imported`,
      ...(sidecars > 0 ? [`${formatCount(sidecars)} sidecar${sidecars === 1 ? '' : 's'}`] : []),
      ...(moving ? [`${formatCount(moved)} moved`, `${formatCount(retained)} retained`] : []),
      ...(duplicates > 0 ? [`${formatCount(duplicates)} duplicate${duplicates === 1 ? '' : 's'}`] : []),
      ...(failed > 0 ? [`${formatCount(failed)} failed`] : []),
      ...(cancelled > 0 ? [`${formatCount(cancelled)} cancelled`] : []),
    ];
    return (
      <div className="ovl-import__failed" role="alert">
        <Icon name="triangle-alert" size={15} />
        {intl.formatMessage(messages.partialResult, { counts: counts.join(' · ') })}
      </div>
    );
  }

  return (
    <div className="ovl-import__done">
      <Icon name="shield-check" size={15} />
      {moving
        ? intl.formatMessage(messages.moveComplete, {
            media: formatImportMedia(intl, result.importedKinds, imported),
            moved: formatCount(moved),
            retained: formatCount(retained),
          })
        : imported === 0
          ? intl.formatMessage(messages.noNewFiles)
          : intl.formatMessage(messages.copyComplete, { media: formatImportMedia(intl, result.importedKinds, imported) })}
    </div>
  );
}
