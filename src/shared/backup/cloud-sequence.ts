/** Independent insertions/removals preserve order; incompatible concurrent
 * reorders require review. The dependency walk is bounded by the input size. */
export function mergeCloudSequence(base: readonly string[], local: readonly string[], cloud: readonly string[]): string[] | null {
  if ([base, local, cloud].some((values) => new Set(values).size !== values.length)) return null;
  const before = new Map(base.map((id, index) => [id, index]));
  const left = new Set(local);
  const right = new Set(cloud);
  const selected = [...new Set([...local, ...cloud])].filter((id) => !before.has(id) || (left.has(id) && right.has(id))).sort();
  const retained = new Set(selected);
  const reordered = (values: readonly string[]): boolean => {
    let last = -1;
    for (const id of values) {
      const rank = before.get(id);
      if (rank === undefined || !retained.has(id)) continue;
      if (rank < last) return true;
      last = rank;
    }
    return false;
  };
  const l = reordered(local);
  const r = reordered(cloud);
  if (
    l &&
    r &&
    JSON.stringify(local.filter((id) => before.has(id) && retained.has(id))) !==
      JSON.stringify(cloud.filter((id) => before.has(id) && retained.has(id)))
  )
    return null;
  const edges = new Map(selected.map((id) => [id, new Set<string>()]));
  const incoming = new Map(selected.map((id) => [id, 0]));
  for (const [values, useOrder] of [
    [local, l || !r],
    [cloud, r || !l],
  ] as const) {
    const order = values.filter((id) => retained.has(id));
    for (let index = 1; index < order.length; index += 1) {
      const from = order[index - 1];
      const to = order[index];
      if (from === undefined || to === undefined || (!useOrder && before.has(from) && before.has(to))) continue;
      const next = edges.get(from);
      if (next === undefined || next.has(to)) continue;
      next.add(to);
      incoming.set(to, (incoming.get(to) ?? 0) + 1);
    }
  }
  const ready = selected.filter((id) => incoming.get(id) === 0).reverse();
  const merged: string[] = [];
  while (ready.length > 0) {
    const id = ready.pop();
    if (id === undefined) break;
    merged.push(id);
    for (const next of [...(edges.get(id) ?? [])].sort().reverse()) {
      const count = (incoming.get(next) ?? 0) - 1;
      incoming.set(next, count);
      if (count === 0) ready.push(next);
    }
  }
  return merged.length === selected.length ? merged : null;
}
