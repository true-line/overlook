import type { OverlookApi } from '../../../shared/ipc/api.js';
import {
  DEFAULT_DISCLOSURE_POLICY,
  DISCLOSURE_FIELDS,
  type DisclosureField,
  type DisclosureClass,
} from '../../../shared/disclosure/policy.js';

/** Stateful bridge for scope-editor interaction stories; never supplies metadata values. */
export function disclosureStoryFixture(): OverlookApi['disclosure'] {
  const values = new Map<string, DisclosureClass>();
  return {
    policy: () => Promise.resolve({ policy: DEFAULT_DISCLOSURE_POLICY, pinned: [] }),
    setField: () => Promise.reject(new Error('unused')),
    preview: () => Promise.reject(new Error('unused')),
    overrides: ({ scope, id }) =>
      Promise.resolve({
        overrides: [],
        fields: DISCLOSURE_FIELDS.map((field) => {
          const inherited = scope === 'photo' && field === 'title' ? 'private' : DEFAULT_DISCLOSURE_POLICY.fields[field];
          const override = values.get(`${scope}:${id}:${field}`) ?? null;
          return { field, library: DEFAULT_DISCLOSURE_POLICY.fields[field], inherited, override, resolved: override ?? inherited };
        }),
      }),
    setOverride: ({
      scope,
      id,
      field,
      class: cls,
    }: {
      scope: string;
      id: string;
      field: DisclosureField;
      class: DisclosureClass | null;
    }) => {
      const key = `${scope}:${id}:${field}`;
      if (cls === null) values.delete(key);
      else values.set(key, cls);
      return Promise.resolve({ overrides: [] });
    },
  };
}
