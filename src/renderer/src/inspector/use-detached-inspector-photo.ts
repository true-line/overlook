import { useEffect, useState } from 'react';
import type { PhotoRecord } from '../../../shared/library/types.js';

type Selection = { readonly photoId: string | null };

/** A detached window owns its record cache and must follow main-process changes. */
export function useDetachedInspectorPhoto({ photoId }: Selection): PhotoRecord | null {
  const [snapshot, setSnapshot] = useState<{ photoId: string; photo: PhotoRecord | null } | null>(null);
  useEffect(() => {
    if (photoId === null) return;
    let active = true;
    let generation = 0;
    const load = (): void => {
      const request = ++generation;
      void window.overlook.library
        .get({ id: photoId })
        .then(({ photo }) => {
          if (active && request === generation) setSnapshot({ photoId, photo });
        })
        .catch(() => {
          if (active && request === generation) setSnapshot({ photoId, photo: null });
        });
    };
    const unsubscribe = window.overlook.library.onChanged(({ photoIds }) => {
      if (photoIds.length === 0 || photoIds.includes(photoId)) load();
    });
    load();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [photoId]);
  // A fresh window snapshot can still point at the same photo. Keep its
  // Inspector mounted while that record is refreshed after a mutation.
  return snapshot?.photoId === photoId ? snapshot.photo : null;
}
