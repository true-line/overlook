import { realpathSync } from 'node:fs';
import path from 'node:path';

function canonicalLocation(value: string): string {
  let parent = path.resolve(value);
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.resolve(realpathSync.native(parent), ...suffix.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const next = path.dirname(parent);
      if (next === parent) throw error;
      suffix.push(path.basename(parent));
      parent = next;
    }
  }
}

function comparable(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** Missing packages can still share a reachable parent through an alias.
 * An unavailable remote root must not block creation at an unrelated location. */
export function sameLibraryLocation(left: string, right: string): boolean {
  if (comparable(path.resolve(left)) === comparable(path.resolve(right))) return true;
  try {
    return comparable(canonicalLocation(left)) === comparable(canonicalLocation(right));
  } catch {
    return false;
  }
}
