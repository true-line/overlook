type ProgressKind = 'stage' | 'copy' | 'thumbnails';

interface FixtureRoot {
  readonly path: string;
  readonly label: string;
}

/** Diagnostic output only: retain error context while hiding fixture roots in
 * ordinary, JSON-escaped and URL-encoded process messages. */
function redactRoots(text: string, roots: readonly FixtureRoot[]): string {
  for (const root of [...roots].sort((left, right) => right.path.length - left.path.length)) {
    if (root.path === '') continue;
    const spellings = [root.path, root.path.replaceAll('\\', '/'), root.path.replaceAll('/', '\\')];
    const variants = new Set(
      spellings.flatMap((value) => [value, JSON.stringify(value).slice(1, -1), encodeURI(value), encodeURIComponent(value)]),
    );
    for (const value of [...variants].sort((left, right) => right.length - left.length)) text = text.split(value).join(root.label);
  }
  return text;
}

export class CopyImportDiagnostics {
  phase = 'launch Electron';
  private readonly startedAt = performance.now();
  private readonly progress: Partial<Record<ProgressKind, string>> = {};

  /** Fixed slots are independent of the shared fixture's application-error tail. */
  recordProgress(kind: ProgressKind, value: string): void {
    if (kind === 'stage' || kind === 'copy' || kind === 'thumbnails') this.progress[kind] = value.slice(0, 512);
  }

  format(options: {
    readonly snapshot: string;
    readonly roots: readonly FixtureRoot[];
    readonly repetition: number;
    readonly retry: number;
  }): string {
    return redactRoots(
      [
        `[copy-import] phase=${this.phase}; platform=${process.platform}; repetition=${String(options.repetition)}; retry=${String(options.retry)}; elapsed=${String(Math.round(performance.now() - this.startedAt))}ms`,
        `latest import progress=${JSON.stringify(this.progress)}`,
        options.snapshot,
      ].join('\n'),
      options.roots,
    );
  }
}

/** Called by fixture teardown after Playwright has assigned the test verdict,
 * before close can erase state after an outside whole-test timeout. */
export async function closeWithFailureDiagnostics(options: {
  readonly status: string | undefined;
  readonly expectedStatus: string;
  readonly report: () => void;
  readonly close: () => Promise<void>;
}): Promise<void> {
  if (options.status !== options.expectedStatus) {
    try {
      options.report();
    } catch (error) {
      console.error('[copy-import] failure snapshot unavailable:', error);
    }
  }
  await options.close();
}
