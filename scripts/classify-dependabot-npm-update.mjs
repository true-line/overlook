import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';

const DEPENDABOT_ID = 49699333;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const EXACT_PIN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const DEPENDENCY_FIELDS = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onlyPinnedVersionsChanged(before, after) {
  if (!isObject(before) || !isObject(after) || !isDeepStrictEqual(Object.keys(before).sort(), Object.keys(after).sort())) {
    return false;
  }
  return Object.entries(after).every(([key, value]) => {
    if (isDeepStrictEqual(before[key], value)) return true;
    if (!DEPENDENCY_FIELDS.has(key) || !isObject(before[key]) || !isObject(value)) return false;
    return (
      isDeepStrictEqual(Object.keys(before[key]).sort(), Object.keys(value).sort()) &&
      Object.values(value).every((pin) => typeof pin === 'string' && EXACT_PIN.test(pin))
    );
  });
}

function readJsonAt(sha, path) {
  return JSON.parse(git('show', `${sha}:${path}`));
}

function onlyLockfileDependenciesChanged(before, after) {
  const { packages: beforePackages, ...beforeMetadata } = before;
  const { packages: afterPackages, ...afterMetadata } = after;
  return (
    beforeMetadata.lockfileVersion === 3 &&
    isDeepStrictEqual(beforeMetadata, afterMetadata) &&
    isObject(beforePackages) &&
    isObject(afterPackages) &&
    onlyPinnedVersionsChanged(beforePackages[''], afterPackages['']) &&
    Object.keys({ ...beforePackages, ...afterPackages }).every(
      (path) => path === '' || path.startsWith('node_modules/') || isDeepStrictEqual(beforePackages[path], afterPackages[path]),
    )
  );
}

function isDependabotNpmUpdate(event, merge) {
  const pr = event.pull_request;
  const repoId = event.repository?.id;
  const base = pr?.base?.sha;
  const head = pr?.head?.sha;
  if (
    pr?.user?.id !== DEPENDABOT_ID ||
    event.sender?.id !== DEPENDABOT_ID ||
    !Number.isSafeInteger(repoId) ||
    pr.base?.repo?.id !== repoId ||
    pr.head?.repo?.id !== repoId ||
    pr.base?.ref !== 'main' ||
    ![base, head, merge].every((sha) => typeof sha === 'string' && COMMIT_SHA.test(sha))
  ) {
    return false;
  }

  // Inspect the exact merge tree selected by pull_request CI. The parent check
  // prevents stale event metadata from classifying a different checkout.
  if (git('rev-list', '--parents', '-n', '1', merge).trim() !== `${merge} ${base} ${head}`) return false;
  const entries = git('diff', '--raw', '--no-renames', '-z', base, merge).split('\0');
  entries.pop();
  const paths = new Set();
  for (let i = 0; i < entries.length; i += 2) {
    const [change, path] = entries.slice(i, i + 2);
    if (!/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/u.test(change)) return false;
    if (path !== 'package.json' && path !== 'package-lock.json') return false;
    paths.add(path);
  }

  return (
    paths.has('package-lock.json') &&
    (!paths.has('package.json') || onlyPinnedVersionsChanged(readJsonAt(base, 'package.json'), readJsonAt(merge, 'package.json'))) &&
    onlyLockfileDependenciesChanged(readJsonAt(base, 'package-lock.json'), readJsonAt(merge, 'package-lock.json'))
  );
}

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
