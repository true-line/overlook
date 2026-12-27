import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  COMMIT_SHA,
  DEPENDABOT_ID,
  EXACT_PIN,
  git,
  isObject,
  npmUpdatePaths,
  readJsonAt,
  resolveLockPaths,
  sameRepositoryPrMerge,
} from './classify-dependabot-npm-update.mjs';
import { validateVersionDocuments } from './validate-version-cut.mjs';

const POLICY_PATH = 'scripts/dependabot-release-inputs.mjs';
const PIN_FIELDS = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);
// These devDependencies enter the installed app through Electron or bundling.
export const BUNDLED_ROOTS = ['@formatjs/intl', 'lucide-react', 'react', 'react-dom', 'react-intl', 'zod'];
const PACKAGE_NAME = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/u;

function versionOnly(before, after) {
  if (!isObject(before) || !isObject(after) || !isDeepStrictEqual(Object.keys(before).sort(), Object.keys(after).sort())) return false;
  return Object.entries(after).every(([key, value]) => {
    const previous = before[key];
    if (isDeepStrictEqual(previous, value)) return true;
    if (!PIN_FIELDS.has(key) || !isObject(previous) || !isObject(value)) return false;
    return (
      isDeepStrictEqual(Object.keys(previous).sort(), Object.keys(value).sort()) &&
      Object.entries(value).every(
        ([name, pin]) =>
          isDeepStrictEqual(previous[name], pin) ||
          (PACKAGE_NAME.test(name) && !name.startsWith('@changesets/') && typeof pin === 'string' && EXACT_PIN.test(pin)),
      )
    );
  });
}

function shippedVersions(packages) {
  const bundled = resolveLockPaths(packages, BUNDLED_ROOTS);
  bundled.add('node_modules/electron');
  const versions = new Map();
  for (const [path, entry] of Object.entries(packages)) {
    if (!path.startsWith('node_modules/') || entry.link === true || (entry.dev === true && !bundled.has(path))) continue;
    const name = path.split('node_modules/').at(-1);
    if (!PACKAGE_NAME.test(name) || typeof entry.version !== 'string' || !EXACT_PIN.test(entry.version)) continue;
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(entry.version);
  }
  return versions;
}

export function inferRuntimeInput(base, merge, pull) {
  if (!Number.isSafeInteger(pull) || pull < 1) return null;
  const paths = npmUpdatePaths(base, merge);
  if (!paths || (paths.has('package.json') && !versionOnly(readJsonAt(base, 'package.json'), readJsonAt(merge, 'package.json'))))
    return null;
  const { packages: before, ...oldMetadata } = readJsonAt(base, 'package-lock.json');
  const { packages: after, ...newMetadata } = readJsonAt(merge, 'package-lock.json');
  if (oldMetadata.lockfileVersion !== 3 || !isDeepStrictEqual(oldMetadata, newMetadata) || !isObject(before) || !isObject(after))
    return null;
  if (!versionOnly(before[''], after[''])) return null;
  for (const name of Object.keys({ ...before, ...after })) {
    if (name === '' || isDeepStrictEqual(before[name], after[name])) continue;
    if (
      !name.startsWith('node_modules/') ||
      before[name]?.link === true ||
      after[name]?.link === true ||
      /(?:^|\/)node_modules\/@changesets\//u.test(name)
    )
      return null;
  }

  const oldVersions = shippedVersions(before);
  const newVersions = shippedVersions(after);
  const changes = [];
  let minor = false;
  for (const name of [...new Set([...oldVersions.keys(), ...newVersions.keys()])].sort()) {
    const old = [...(oldVersions.get(name) ?? [])].sort();
    const next = [...(newVersions.get(name) ?? [])].sort();
    if (isDeepStrictEqual(old, next)) continue;
    const major = (versions) => [...new Set(versions.map((v) => Number(v.split('.')[0])))].sort((a, b) => a - b);
    if (old.length > 0 && next.length > 0 && !isDeepStrictEqual(major(old), major(next))) minor = true;
    const format = (versions) => (versions.length ? versions.map((pin) => `\`${pin}\``).join(', ') : 'not present');
    changes.push(`\`${name}\` (${format(old)} → ${format(next)})`);
  }
  if (changes.length === 0) return null;
  return { pull, bump: minor ? 'minor' : 'patch', summary: `Updated ${changes.join(', ')} in Dependabot PR #${pull}.` };
}

function github(path) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/iu.test(repo ?? '') || !process.env.GH_TOKEN) throw new Error('GitHub read credentials are required.');
  return JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
}

function isSignedDependabotCommit(commit, sha) {
  return (
    commit.sha === sha &&
    commit.author?.id === DEPENDABOT_ID &&
    commit.committer?.login === 'web-flow' &&
    commit.commit?.verification?.verified === true &&
    commit.commit.verification.reason === 'valid'
  );
}

export function signedDependabotHead(base, head, api = github) {
  if (git('rev-list', `${base}..${head}`).trim() !== head) return false;
  return isSignedDependabotCommit(api(`commits/${head}`), head);
}

function signedDependabotPr(pr, api) {
  const commits = api(`pulls/${pr.number}/commits?per_page=2`);
  const [commit] = commits;
  return commits.length === 1 && isSignedDependabotCommit(commit, pr.head.sha);
}

export function pullRequestInputs(event, merge, api = github) {
  const pr = event.pull_request;
  if (pr?.user?.id !== DEPENDABOT_ID || pr.base?.ref !== 'main') return [];
  const source = sameRepositoryPrMerge(event, merge);
  if (!source) throw new Error(`Could not verify the exact same-repository merge for Dependabot PR #${pr.number}.`);
  const input = inferRuntimeInput(source.base, source.merge, event.pull_request.number);
  if (!input) return [];
  if (event.sender?.id !== DEPENDABOT_ID || !signedDependabotHead(source.base, source.head, api)) {
    throw new Error(`Dependabot PR #${pr.number} requires an authored changeset or a fresh update from Dependabot itself.`);
  }
  return [input];
}

function associatedDependabotPr(sha, source, api) {
  const exact = () => api(`commits/${sha}/pulls?per_page=100`).filter((pr) => pr.merged_at && pr.merge_commit_sha === sha);
  let matches = exact();
  if (matches.length === 0) {
    const candidate = source ?? sha;
    if (!isSignedDependabotCommit(api(`commits/${candidate}`), candidate)) return null;
    for (let attempt = 0; attempt < 2 && matches.length === 0; attempt += 1) {
      if (api === github) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      matches = exact();
    }
    if (matches.length === 0)
      throw new Error(`GitHub has not identified the merged Dependabot PR for ${sha}. Retry version cut when the association is visible.`);
  }
  const dependabot = matches.filter((pr) => pr.user?.id === DEPENDABOT_ID);
  if (dependabot.length === 0) return null;
  if (matches.length !== 1) throw new Error(`GitHub reported ambiguous merge provenance for ${sha}.`);
  return dependabot[0];
}

function hasAuthoredInput(head, input) {
  const notes = git('ls-tree', '-r', '--name-only', '-z', head, '--', '.changeset').split('\0');
  for (const path of notes) {
    if (!/^\.changeset\/(?!README\.md$)[A-Za-z0-9_-]+\.md$/u.test(path)) continue;
    const text = git('show', `${head}:${path}`).replaceAll('\r\n', '\n');
    const doc = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/u.exec(text);
    const bump = doc && /^['"]?overlook['"]?:\s*(major|minor|patch)\s*$/mu.exec(doc[1])?.[1];
    if (bump && doc[2].trim() === input.summary) {
      if (input.bump === 'minor' && bump === 'patch')
        throw new Error(`The authored changeset for PR #${input.pull} requires at least a minor bump.`);
      return true;
    }
  }
  return false;
}

function inputsSinceVersionCut(head, api) {
  if (!COMMIT_SHA.test(head ?? '')) throw new Error('A full release base commit is required.');
  const version = readJsonAt(head, 'package.json').version;
  const history = git('log', '--first-parent', '--format=%H', head, '--', 'package.json', 'package-lock.json').trim().split('\n');
  const inputs = [];
  let cut;
  for (const sha of history) {
    const [, base, source, extra] = git('rev-list', '--parents', '-n', '1', sha).trim().split(' ');
    // Older PRs used the authored-note policy. A version cut consumes all inputs
    // up to and including its first parent, even if that version has not yet been tagged.
    if (!base || !git('ls-tree', base, '--', POLICY_PATH).trim()) break;
    if (readJsonAt(base, 'package.json').version !== version) {
      cut = { base, sha };
      break;
    }
    if (extra || !inferRuntimeInput(base, sha, 1)) continue;
    const pr = associatedDependabotPr(sha, source, api);
    if (!pr) continue;
    const input = inferRuntimeInput(base, sha, pr.number);
    if (!input) throw new Error(`Could not reconstruct the runtime note for PR #${pr.number}.`);
    if (hasAuthoredInput(head, input)) {
      inputs.push({ ...input, authored: true });
    } else if (
      pr.base?.ref !== 'main' ||
      !Number.isSafeInteger(pr.base.repo?.id) ||
      pr.base.repo.id !== pr.head?.repo?.id ||
      (source && pr.head?.sha !== source) ||
      !signedDependabotPr(pr, api)
    ) {
      throw new Error(`PR #${pr.number} requires an authored ${input.bump} changeset containing this exact note:\n${input.summary}`);
    } else {
      inputs.push(input);
    }
  }
  return { inputs: inputs.reverse(), cut };
}

export function mergedInputs(head, api = github) {
  const { inputs, cut } = inputsSinceVersionCut(head, api);
  if (cut) {
    const { inputs: consumed } = inputsSinceVersionCut(cut.base, api);
    if (consumed.length > 0) {
      const errors = validateVersionDocuments({
        basePackage: readJsonAt(cut.base, 'package.json'),
        nextPackage: readJsonAt(cut.sha, 'package.json'),
        baseLock: readJsonAt(cut.base, 'package-lock.json'),
        nextLock: readJsonAt(cut.sha, 'package-lock.json'),
        baseChangelog: git('show', `${cut.base}:CHANGELOG.md`),
        nextChangelog: git('show', `${cut.sha}:CHANGELOG.md`),
        generatedInputs: consumed,
      });
      if (errors.length > 0)
        throw new Error(`The previous version cut did not consume its Dependabot release inputs:\n- ${errors.join('\n- ')}`);
    }
  }
  return inputs;
}

function changePath({ pull }) {
  if (!Number.isSafeInteger(pull) || pull < 1) throw new Error('Invalid Dependabot pull request number.');
  return `.changeset/dependabot-runtime-${pull}.md`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [operation, plan] = process.argv.slice(2);
  if (!plan) throw new Error('A release plan path is required.');
  switch (operation) {
    case 'pr': {
      const inputs = pullRequestInputs(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')), process.env.GITHUB_SHA);
      writeFileSync(plan, JSON.stringify(inputs));
      for (const { bump, summary } of inputs) console.log(`Dependabot release input [${bump}] ${summary}`);
      break;
    }
    case 'main':
      writeFileSync(plan, JSON.stringify(mergedInputs(git('rev-parse', 'HEAD').trim())));
      break;
    case 'materialize':
      for (const input of JSON.parse(readFileSync(plan, 'utf8'))) {
        if (input.authored) continue;
        writeFileSync(changePath(input), `---\n"overlook": ${input.bump}\n---\n\n${input.summary}\n`, { flag: 'wx' });
      }
      break;
    case 'remove':
      for (const input of JSON.parse(readFileSync(plan, 'utf8'))) {
        if (!input.authored) rmSync(changePath(input), { force: true });
      }
      break;
    default:
      throw new Error(`Unknown Dependabot release input operation: ${operation}`);
  }
}
