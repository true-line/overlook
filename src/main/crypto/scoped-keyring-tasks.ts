/** Scoped projection/recovery work holds custody until cancellation has drained. */
export class ScopedKeyringTasks {
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<void>>();
  private closing: Promise<void> | undefined;

  constructor(private readonly failed: (error: unknown) => void) {}

  run(task: (signal: AbortSignal) => Promise<void>): void {
    const { signal } = this.controller;
    if (signal.aborted) return;
    const job = Promise.resolve()
      .then(async () => {
        signal.throwIfAborted();
        await task(signal);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) this.failed(error);
      })
      .finally(() => this.pending.delete(job));
    this.pending.add(job);
  }

  close(): Promise<void> {
    this.controller.abort();
    this.closing ??= Promise.allSettled([...this.pending]).then(() => undefined);
    return this.closing;
  }
}
