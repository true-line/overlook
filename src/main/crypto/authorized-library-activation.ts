/** A synchronous activation may borrow a private master-key copy. The caller's
 * buffer is never retained; ordinary unlock and migration reopen both use it. */
export class AuthorizedLibraryActivation {
  key: Buffer | undefined;
  constructor(
    private readonly unlock: () => void,
    private readonly activate: () => void,
  ) {}

  readonly open = (master?: Buffer): void => {
    this.unlock();
    if (master === undefined) return;
    const copy = Buffer.from(master);
    this.key = copy;
    try {
      this.activate();
    } finally {
      copy.fill(0);
      this.key = undefined;
    }
  };
}
