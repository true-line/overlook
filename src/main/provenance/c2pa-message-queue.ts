/** Async Blob preparation must preserve the sender's Web Worker FIFO order. */
export function createC2paMessageQueue(onError: (error: unknown) => void): (deliver: () => Promise<void>) => void {
  let pending = Promise.resolve();
  let failed = false;
  return (deliver) => {
    pending = pending
      .then(async () => {
        if (!failed) await deliver();
      })
      .catch((error: unknown) => {
        failed = true;
        onError(error);
      });
  };
}
