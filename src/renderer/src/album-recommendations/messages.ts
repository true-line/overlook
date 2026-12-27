import { defineMessages, type IntlShape } from 'react-intl';

import type { AlbumRecommendationReason } from '../../../shared/ipc/album-recommendation-channels.js';

export const recommendationMessages = defineMessages({
  heading: { id: 'albumRecommendations.heading', defaultMessage: 'Suggested albums' },
  add: { id: 'albumRecommendations.add', defaultMessage: 'Add to {name}' },
  dismiss: { id: 'albumRecommendations.dismiss', defaultMessage: 'Dismiss' },
  dismissLabel: { id: 'albumRecommendations.dismissLabel', defaultMessage: 'Dismiss suggestion for {name}' },
  more: { id: 'albumRecommendations.more', defaultMessage: 'More suggestions' },
  fewer: { id: 'albumRecommendations.fewer', defaultMessage: 'Fewer suggestions' },
  added: { id: 'albumRecommendations.added', defaultMessage: 'Added {count, plural, one {# photo} other {# photos}} to {name}.' },
  skipped: { id: 'albumRecommendations.skipped', defaultMessage: '{count, plural, one {# photo skipped.} other {# photos skipped.}}' },
  dismissed: { id: 'albumRecommendations.dismissed', defaultMessage: 'Suggestion dismissed.' },
  undo: { id: 'albumRecommendations.undo', defaultMessage: 'Undo' },
  undoDismissal: { id: 'albumRecommendations.undoDismissal', defaultMessage: 'Undo dismissal' },
  undone: { id: 'albumRecommendations.undone', defaultMessage: 'Album addition undone.' },
  restored: { id: 'albumRecommendations.restored', defaultMessage: 'Suggestion restored.' },
  unavailable: { id: 'albumRecommendations.unavailable', defaultMessage: 'This suggestion is no longer available.' },
  undoUnavailable: { id: 'albumRecommendations.undoUnavailable', defaultMessage: 'This change can no longer be undone here.' },
  explicitTag: { id: 'albumRecommendations.explicitTag', defaultMessage: 'This photo and album share the “{tag}” tag.' },
  memberTag: {
    id: 'albumRecommendations.memberTag',
    defaultMessage: '{count, plural, one {# photo shares} other {# photos share}} the “{tag}” tag in this album.',
  },
  capture: {
    id: 'albumRecommendations.capture',
    defaultMessage: '{count, plural, one {# photo was} other {# photos were}} taken on the same day in {place}.',
  },
  review: { id: 'albumRecommendations.review', defaultMessage: 'Review album suggestions…' },
  reviewTitle: { id: 'albumRecommendations.reviewTitle', defaultMessage: 'Review album suggestions' },
  reviewProgress: { id: 'albumRecommendations.reviewProgress', defaultMessage: 'Reviewed {count, number} of {total, number} photos' },
  reviewEmpty: { id: 'albumRecommendations.reviewEmpty', defaultMessage: 'No album suggestions for these photos.' },
  reviewDone: { id: 'albumRecommendations.reviewDone', defaultMessage: 'All selected photos reviewed.' },
  reviewNext: { id: 'albumRecommendations.reviewNext', defaultMessage: 'Review next photos' },
  reviewClose: { id: 'albumRecommendations.reviewClose', defaultMessage: 'Close review' },
  reviewAdd: { id: 'albumRecommendations.reviewAdd', defaultMessage: 'Add {count, number} to {name}' },
  reviewPhoto: { id: 'albumRecommendations.reviewPhoto', defaultMessage: 'Include {fileName} in {name}' },
});

export function recommendationReason(intl: IntlShape, reason: AlbumRecommendationReason): string {
  switch (reason.kind) {
    case 'album-tag':
      return intl.formatMessage(recommendationMessages.explicitTag, { tag: reason.tag });
    case 'member-tag':
      return intl.formatMessage(recommendationMessages.memberTag, { count: reason.count, tag: reason.tag });
    case 'capture':
      return intl.formatMessage(recommendationMessages.capture, { count: reason.count, place: reason.place });
  }
}
