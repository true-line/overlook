/** Creation, key return and edits resume backup through the same existing policy gate. */
export function pendingCountEvents(emit: (event: { readonly count: number }) => void, schedule: () => void): (count: number) => void {
  return (count) => {
    emit({ count });
    if (count > 0) schedule();
  };
}
