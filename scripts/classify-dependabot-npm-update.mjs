import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const DEPENDABOT_ID = 49699333;
export const COMMIT_SHA = /^[0-9a-f]{40}$/u;
export const EXACT_PIN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
// Keep the exemption tied to known tooling. Dev dependencies can also be
// bundled into the app (e.g. React) or own release behavior (e.g. Changesets).
const TOOLING_DEPENDENCIES = new Set([
  '@electron/osx-sign',
  '@eslint-react/eslint-plugin',
  '@eslint/js',
  '@formatjs/cli',
  '@happy-dom/global-registrator',
  '@playwright/test',
  '@storybook/addon-a11y',
  '@storybook/react-vite',
  '@storybook/test-runner',
  '@types/node',
  '@types/react',
  '@types/react-dom',
  '@vitejs/plugin-react',
  'axe-core',
  'axe-playwright',
  'c8',
  'concurrently',
  'eslint',
  'eslint-plugin-formatjs',
  'eslint-plugin-jsx-a11y',
  'eslint-plugin-react-hooks',
  'http-server',
  'husky',
  'knip',
  'lint-staged',
  'madge',
  'node-test-github-reporter',
  'playwright',
  'prettier',
  'storybook',
  'type-coverage',
  'typescript',
  'typescript-eslint',
  'vite',
  'wait-on',
]);

export function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onlyToolingPinsChanged(before, after) {
  if (!isObject(before) || !isObject(after) || !isDeepStrictEqual(Object.keys(before).sort(), Object.keys(after).sort())) {
    return false;
  }
  return Object.entries(after).every(([key, value]) => {
    if (isDeepStrictEqual(before[key], value)) return true;
    if (key !== 'devDependencies' || !isObject(before[key]) || !isObject(value)) return false;
    return (
      isDeepStrictEqual(Object.keys(before[key]).sort(), Object.keys(value).sort()) &&
      Object.entries(value).every(
        ([name, pin]) =>
          isDeepStrictEqual(before[key][name], pin) || (TOOLING_DEPENDENCIES.has(name) && typeof pin === 'string' && EXACT_PIN.test(pin)),
      )
    );
  });
}

export function readJsonAt(sha, path) {
  return JSON.parse(git('show', `${sha}:${path}`));
}

function resolvedLockPath(packages, importer, name) {
  for (let dir = importer; dir !== '.'; dir = posix.dirname(dir)) {
    if (posix.basename(dir) === 'node_modules') continue;
    const candidate = `${dir}/node_modules/${name}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
  }
  return `node_modules/${name}`;
}

function protectedLockPaths(packages) {
  const { dependencies, optionalDependencies, peerDependencies, devDependencies } = packages[''];
  const roots = [
    ...Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies }),
    ...Object.keys(devDependencies ?? {}).filter((name) => !TOOLING_DEPENDENCIES.has(name)),
  ];
  return resolveLockPaths(packages, roots);
}

export function resolveLockPaths(packages, roots) {
  const pending = roots.map((name) => `node_modules/${name}`);
  const paths = new Set();
  for (const path of pending) {
    if (paths.has(path)) continue;
    paths.add(path);
    const entry = packages[path];
    if (!entry) continue;
    const dependencies = { ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies };
    for (const name of Object.keys(dependencies)) pending.push(resolvedLockPath(packages, path, name));
  }
  return paths;
}

function onlyLockfileToolingChanged(before, after) {
  const { packages: beforePackages, ...beforeMetadata } = before;
  const { packages: afterPackages, ...afterMetadata } = after;
  if (
    beforeMetadata.lockfileVersion !== 3 ||
    !isDeepStrictEqual(beforeMetadata, afterMetadata) ||
    !isObject(beforePackages) ||
    !isObject(afterPackages) ||
    !onlyToolingPinsChanged(beforePackages[''], afterPackages[''])
  ) {
    return false;
  }

  const beforeProtected = protectedLockPaths(beforePackages);
  const afterProtected = protectedLockPaths(afterPackages);
  return Object.keys({ ...beforePackages, ...afterPackages }).every((path) => {
    const previous = beforePackages[path];
    const next = afterPackages[path];
    if (path === '' || isDeepStrictEqual(previous, next)) return true;
    return (
      path.startsWith('node_modules/') &&
      !beforeProtected.has(path) &&
      !afterProtected.has(path) &&
      (previous === undefined || (previous?.dev === true && previous.link !== true)) &&
      (next === undefined || (next?.dev === true && next.link !== true))
    );
  });
}

export function sameRepositoryPrMerge(event, merge) {
  const pr = event.pull_request;
  const repoId = event.repository?.id;
  const base = pr?.base?.sha;
  const head = pr?.head?.sha;
  if (
    !Number.isSafeInteger(repoId) ||
    pr?.base?.repo?.id !== repoId ||
    pr?.head?.repo?.id !== repoId ||
    pr?.base?.ref !== 'main' ||
    ![base, head, merge].every((sha) => typeof sha === 'string' && COMMIT_SHA.test(sha))
  ) {
    return null;
  }

  // Inspect the exact merge tree selected by pull_request CI. The parent check
  // prevents stale event metadata from classifying a different checkout.
  if (git('rev-list', '--parents', '-n', '1', merge).trim() !== `${merge} ${base} ${head}`) return null;
  return { base, head, merge };
}

export function dependabotPrMerge(event, merge) {
  if (event.pull_request?.user?.id !== DEPENDABOT_ID || event.sender?.id !== DEPENDABOT_ID) return null;
  return sameRepositoryPrMerge(event, merge);
}

export function npmUpdatePaths(base, merge) {
  const entries = git('diff', '--raw', '--no-renames', '-z', base, merge).split('\0');
  entries.pop();
  const paths = new Set();
  for (let i = 0; i < entries.length; i += 2) {
    const [change, path] = entries.slice(i, i + 2);
    if (!/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/u.test(change)) return null;
    if (path !== 'package.json' && path !== 'package-lock.json') return null;
    paths.add(path);
  }
  return paths.has('package-lock.json') ? paths : null;
}

function isDependabotNpmUpdate(event, merge) {
  const pr = dependabotPrMerge(event, merge);
  if (!pr) return false;
  const { base } = pr;
  const paths = npmUpdatePaths(base, merge);
  return (
    paths !== null &&
    (!paths.has('package.json') || onlyToolingPinsChanged(readJsonAt(base, 'package.json'), readJsonAt(merge, 'package.json'))) &&
    onlyLockfileToolingChanged(readJsonAt(base, 'package-lock.json'), readJsonAt(merge, 'package-lock.json'))
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.env.GITHUB_EVENT_NAME === 'pull_request' && process.env.GITHUB_EVENT_PATH && process.env.GITHUB_OUTPUT) {
      const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      if (isDependabotNpmUpdate(event, process.env.GITHUB_SHA)) {
        appendFileSync(process.env.GITHUB_OUTPUT, 'exempt=true\n');
      }
    }
  } catch {
    console.warn('Could not classify the Dependabot npm update. The changesets check still applies.');
  }
}
