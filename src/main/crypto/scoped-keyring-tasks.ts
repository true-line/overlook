/** Scoped projection/recovery work holds custody until cancellation has drained. */
export class ScopedKeyringTasks {
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private closing: Promise<void> | undefined;

  constructor(private readonly failed: (error: unknown) => void) {}

  run(task: (signal: AbortSignal) => Promise<void>): void {
    void this.perform(task).catch((error: unknown) => {
      if (!this.controller.signal.aborted) this.failed(error);
    });
  }

  perform<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const { signal } = this.controller;
    const job = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return task(signal);
    });
    this.pending.add(job);
    const remove = (): void => {
      this.pending.delete(job);
    };
    void job.then(remove, remove);
    return job;
  }

  close(): Promise<void> {
    this.controller.abort();
    this.closing ??= Promise.allSettled([...this.pending]).then(() => undefined);
    return this.closing;
  }
}
