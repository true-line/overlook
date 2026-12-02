import type { EnvelopeReference, EnvelopeKey, KeyResolver } from './envelope.js';

/** Preserve both lookup forms when custody/recovery observes actual sealing keys. */
export function observeKeyResolver(resolver: KeyResolver, observed: (id: number | undefined, available: boolean) => void): KeyResolver {
  return Object.assign(
    (id: number) => {
      const key = resolver(id);
      observed(id, key !== undefined);
      return key;
    },
    {
      byReference: (reference: EnvelopeReference) => {
        const key = resolver.byReference?.(reference);
        observed(key?.id, key !== undefined);
        return key;
      },
    },
  );
}

/** An authorized migration write key augments, never replaces, retired-key reads. */
export function withEnvelopeKey(key: EnvelopeKey, fallback?: KeyResolver): KeyResolver {
  return Object.assign((id: number) => (id === key.id ? key.key : fallback?.(id)), {
    byReference: (reference: EnvelopeReference) =>
      key.reference?.keyRef === reference.keyRef && key.reference.version === reference.version
        ? { id: key.id, key: key.key }
        : fallback?.byReference?.(reference),
  });
}

/** A declared custody row must name the key that authenticates its bytes. */
export function keyResolverForId(resolver: KeyResolver, expectedId: number): KeyResolver {
  return Object.assign((id: number) => (id === expectedId ? resolver(id) : undefined), {
    byReference: (reference: EnvelopeReference) => {
      const key = resolver.byReference?.(reference);
      return key?.id === expectedId ? key : undefined;
    },
  });
}
