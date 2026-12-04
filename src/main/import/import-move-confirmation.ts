import { posix, win32 } from 'node:path';

export interface ImportMoveSource {
  readonly path?: string | undefined;
  readonly files?: readonly string[] | undefined;
}

const MAX_PREVIEW_PATHS = 3;
const MAX_PREVIEW_PATH_LENGTH = 96;

function formatPath(path: string, shorten: boolean): string {
  // Keep each path on one logical line and distinguish literal backslashes
  // from the escapes used to display line breaks and other controls.
  const escaped = path.replaceAll(/[\\\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, (character) =>
    character === '\\' ? '\\\\' : `\\u{${character.codePointAt(0)?.toString(16)}}`,
  );
  if (!shorten) return escaped;

  const characters = Array.from(escaped);
  if (characters.length <= MAX_PREVIEW_PATH_LENGTH) return escaped;
  const prefixLength = Math.floor(MAX_PREVIEW_PATH_LENGTH / 3);
  const suffixLength = MAX_PREVIEW_PATH_LENGTH - prefixLength - 1;
  return `${characters.slice(0, prefixLength).join('')}…${characters.slice(-suffixLength).join('')}`;
}

export function describeImportMoveSource(source: ImportMoveSource): string {
  if (source.path !== undefined) return `Requested source folder:\n${formatPath(source.path, false)}`;

  // Native message boxes do not provide a scrollable path list.
  const paths = source.files ?? [];
  const remaining = Math.max(0, paths.length - MAX_PREVIEW_PATHS);
  const preview = paths.slice(0, MAX_PREVIEW_PATHS).map((path) => formatPath(path, remaining > 0));
  return [
    `${paths.length.toLocaleString()} requested source ${paths.length === 1 ? 'path' : 'paths'}:`,
    ...preview,
    ...(remaining > 0 ? [`… and ${remaining.toLocaleString()} more`] : []),
  ].join('\n');
}

export function isAbsoluteImportPath(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return posix.isAbsolute(candidate);
  const root = win32.parse(candidate).root;
  return win32.isAbsolute(candidate) && root !== '\\' && root !== '/';
}

export function isCanonicalImportPath(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!isAbsoluteImportPath(candidate, platform)) return false;
  const comparable = platform === 'win32' ? candidate.replaceAll('/', '\\') : candidate;
  return (platform === 'win32' ? win32 : posix).normalize(comparable) === comparable;
}

export async function requireMoveImportConfirmation(
  mode: 'copy' | 'move',
  source: ImportMoveSource,
  confirmMove?: (source: ImportMoveSource) => Promise<boolean>,
  recheckContentAdmission?: () => void,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (mode !== 'move') return true;
  const paths = source.files ?? (source.path === undefined ? [] : [source.path]);
  if (paths.length === 0 || paths.some((candidate) => !isCanonicalImportPath(candidate, platform))) {
    throw new Error('Move import sources must use absolute paths without non-canonical segments');
  }
  const confirmed = (await confirmMove?.(source)) === true;
  if (confirmed) recheckContentAdmission?.();
  return confirmed;
}
