/** Main-only lifetime fence. Existing library services are drained before the
 * migration opens its own custody; IPC getters cannot reopen the old services. */
class HeldKeyAdmission {
  private active: { controller: AbortController; drain: Promise<unknown> } | undefined;
  private readonly blocked = new Set<string>();

  content(dataDir: string): void {
    this.idle();
    if (this.blocked.has(dataDir)) throw new Error('Key custody recovery is required before opening this library.');
  }

  recovery(dataDir: string, blocked: boolean): void {
    if (blocked) this.blocked.add(dataDir);
    else this.blocked.delete(dataDir);
  }

  idle(): void {
    if (this.active !== undefined) throw new Error('The library is migrating key custody. Wait or cancel the migration.');
  }

  begin(controller: AbortController, drain: Promise<unknown>): void {
    this.idle();
    this.active = { controller, drain };
  }

  end(controller: AbortController): void {
    if (this.active?.controller === controller) this.active = undefined;
  }

  async close(mode: 'lock' | 'switch' | 'restore'): Promise<void> {
    // The operation itself quiesces existing services through restore-mode
    // teardown. Joining its own drain there would deadlock.
    if (mode === 'restore' || this.active === undefined) return;
    const active = this.active;
    active.controller.abort();
    await active.drain;
  }
}

export const heldKeyAdmission = new HeldKeyAdmission();
