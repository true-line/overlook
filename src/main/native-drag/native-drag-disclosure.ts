import { BOUNDARY_FIELDS, discloses, type DisclosureField, type DisclosurePlan } from '../../shared/disclosure/policy.js';
import type { PhotoRecord } from '../../shared/library/types.js';
import type { ActivityDraft } from '../activity/activity-publication.js';

export class NativeDragDisclosureError extends Error {
  constructor(readonly fields: readonly DisclosureField[]) {
    super(`Original drag refused: withheld ${fields.join(', ')}. Use Export Baked.`);
  }
}

export function nativeWithheldFields(plan: DisclosurePlan): readonly DisclosureField[] {
  if (plan.boundary !== 'export' || plan.destination !== 'public' || plan.widened.length > 0)
    throw new Error('Native drag disclosure plan unavailable');
  // Null extraction results do not attest that original bytes are metadata-free.
  // Preserve lazy custody by requiring permission for every potential field.
  return BOUNDARY_FIELDS.export.filter((field) => !discloses(plan, field));
}

export function nativeDragActivity(photo: PhotoRecord, baked: boolean): ActivityDraft {
  return {
    eventType: 'photo.exported',
    entityIds: [photo.id],
    outcome: 'succeeded',
    payload: {
      scope: 'native-drag',
      format: baked ? 'jpeg' : 'original',
      disclosureClass: 'public',
      disclosureWidened: '',
      disclosureNarrowed: '',
      disclosurePublic: baked ? '' : BOUNDARY_FIELDS.export.join(','),
    },
  };
}
