import { defineMessages } from 'react-intl';

export const libraryGridMessages = defineMessages({
  nativeDragWithheld: {
    id: 'library.nativeDrag.withheld',
    defaultMessage: 'Privacy settings withhold {fields}. A Baked JPEG is unavailable for this selection.',
  },
  nativeDragBaked: {
    id: 'library.nativeDrag.baked',
    defaultMessage: 'Exported a Baked JPEG because privacy settings withhold {fields}.',
  },
  trashPolicyDays: {
    id: 'library.trash.retentionPolicy.days',
    defaultMessage: 'Items in Trash are deleted permanently after {days} days.',
  },
  trashPolicyOff: {
    id: 'library.trash.retentionPolicy.off',
    defaultMessage: 'Items in Trash are kept until you delete them permanently.',
  },
  purgedWithCloudRetry: {
    id: 'library.trash.purge.partial',
    defaultMessage: 'Deleted permanently: {purged} local; {remoteFailures} cloud pending retry',
  },
  purged: {
    id: 'library.trash.purge.complete',
    defaultMessage: 'Deleted {count, plural, one {# photo} other {# photos}} permanently',
  },
});
