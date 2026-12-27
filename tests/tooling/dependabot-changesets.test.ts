import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

const script = resolve('scripts/classify-dependabot-npm-update.mjs');
const dependabot = { id: 49699333 };
const repository = { id: 123 };

function packageFixtures() {
  const manifest = {
    name: 'fixture',
    version: '0.1.0',
    scripts: { build: 'node app.js' },
    devDependencies: { knip: '1.0.0', 'react-intl': '1.0.0', electron: '1.0.0', '@changesets/cli': '1.0.0' },
  };
  const bump = { ...manifest, devDependencies: { ...manifest.devDependencies, knip: '1.0.1' } };
  const { scripts: _scripts, ...rootPackage } = manifest;
  const lockfile = {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    packages: {
      '': rootPackage,
      'node_modules/knip': { version: '1.0.0', dev: true },
      'node_modules/react-intl': { version: '1.0.0', dev: true, dependencies: { 'intl-helper': '1.0.0' } },
      'node_modules/react-intl/node_modules/intl-helper': { version: '1.0.0', dev: true },
      'node_modules/shipped': { version: '1.0.0' },
      'native/local-module': { version: '1.0.0' },
    },
  };
  const bumpedLockfile = {
    ...lockfile,
    packages: {
      ...lockfile.packages,
      '': { ...rootPackage, devDependencies: bump.devDependencies },
      'node_modules/knip': { version: '1.0.1', dev: true },
    },
  };
  return { manifest, bump, lockfile, bumpedLockfile };
}

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'overlook-dependabot-changesets-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path: string, json: object): void => writeFileSync(join(dir, path), `${JSON.stringify(json, null, 2)}\n`);
  const { manifest, bump, lockfile, bumpedLockfile } = packageFixtures();
  git('init', '-b', 'main');
  git('config', 'user.email', 'ci-fixture@example.invalid');
  git('config', 'user.name', 'CI fixture');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
  write('package.json', manifest);
  write('package-lock.json', lockfile);
  git('add', '.');
  git('commit', '-m', 'Base');
  const base = git('rev-parse', 'HEAD');

  function mergeChange(change: () => void) {
    git('switch', '--detach', base);
    change();
    git('add', '-A');
    git('commit', '-m', 'Proposed update');
    const head = git('rev-parse', 'HEAD');
    git('switch', '--detach', base);
    git('merge', '--no-ff', '--no-edit', head);
    const merge = git('rev-parse', 'HEAD');
    const event = {
      repository,
      sender: dependabot,
      pull_request: {
        user: dependabot,
        base: { ref: 'main', sha: base, repo: repository },
        head: { ref: 'dependabot/npm_and_yarn/knip-1.0.1', sha: head, repo: repository },
      },
    };
    return { merge, event };
  }

  function classify({ merge, event }: ReturnType<typeof mergeChange>, name = 'pull_request') {
    const eventPath = join(dir, '.git', 'event.json');
    const output = join(dir, '.git', 'output');
    writeFileSync(eventPath, JSON.stringify(event));
    writeFileSync(output, '');
    execFileSync(process.execPath, [script], {
      cwd: dir,
      env: { ...process.env, GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: eventPath, GITHUB_SHA: merge, GITHUB_OUTPUT: output },
    });
    return readFileSync(output, 'utf8');
  }

  const bumpVersions = (): void => {
    write('package.json', bump);
    write('package-lock.json', bumpedLockfile);
  };
  return { dir, mergeChange, classify, write, bumpVersions, bump, lockfile, bumpedLockfile };
}

void test('exempts only a Dependabot-authored and Dependabot-triggered PR of this repository', (t) => {
  const { mergeChange, classify, bumpVersions } = setup(t);
  const botUpdate = mergeChange(bumpVersions);
  assert.equal(classify(botUpdate), 'exempt=true\n');
  assert.equal(classify(botUpdate, 'workflow_dispatch'), '');
  assert.equal(classify(botUpdate, 'merge_group'), '');
  assert.equal(classify({ ...botUpdate, merge: botUpdate.event.pull_request.head.sha }), '');

  const human = { id: 321, login: 'dependabot[bot]' };
  const { event } = botUpdate;
  assert.equal(classify({ ...botUpdate, event: { ...event, sender: human } }), '');
  assert.equal(classify({ ...botUpdate, event: { ...event, pull_request: { ...event.pull_request, user: human } } }), '');
  const forkHead = { ...event.pull_request.head, repo: { id: 456 } };
  assert.equal(classify({ ...botUpdate, event: { ...event, pull_request: { ...event.pull_request, head: forkHead } } }), '');
  for (const base of [
    { ...event.pull_request.base, ref: 'release' },
    { ...event.pull_request.base, repo: { id: 456 } },
  ]) {
    assert.equal(classify({ ...botUpdate, event: { ...event, pull_request: { ...event.pull_request, base } } }), '');
  }
});

void test('exempts dependency-only changes and retains the ordinary gate for mixed diffs', (t) => {
  const { dir, mergeChange, classify, write, bumpVersions, bump, lockfile, bumpedLockfile } = setup(t);
  const lockOnly = mergeChange(() => {
    const packages = { ...lockfile.packages, 'node_modules/nested': { version: '1.0.1', dev: true } };
    write('package-lock.json', { ...lockfile, packages });
  });
  assert.equal(classify(lockOnly), 'exempt=true\n');

  // With bot metadata the ordinary changesets gate still runs for mixed changes.
  assert.equal(
    classify(
      mergeChange(() => {
        bumpVersions();
        writeFileSync(join(dir, 'app.js'), 'console.log("product change");\n');
      }),
    ),
    '',
  );
  assert.equal(
    classify(
      mergeChange(() => {
        bumpVersions();
        write('package.json', { ...bump, scripts: { build: 'node other.js' } });
      }),
    ),
    '',
  );
  assert.equal(
    classify(
      mergeChange(() => {
        bumpVersions();
        write('package-lock.json', { ...bumpedLockfile, version: '0.2.0' });
      }),
    ),
    '',
  );
  assert.equal(
    classify(
      mergeChange(() => {
        const packages = { ...lockfile.packages, 'native/local-module': { version: '2.0.0' } };
        write('package-lock.json', { ...lockfile, packages });
      }),
    ),
    '',
  );
  assert.equal(
    classify(
      mergeChange(() => {
        bumpVersions();
        writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI change\n');
      }),
    ),
    '',
  );
});

void test('keeps invalid pin edits, shipped dependencies, and release tooling under the ordinary gate', (t) => {
  const { mergeChange, classify, write, bump, lockfile, bumpedLockfile } = setup(t);
  const { knip: _knip, ...removedPin } = bump.devDependencies;
  for (const pins of [
    removedPin,
    { ...bump.devDependencies, eslint: '1.0.0' },
    { ...bump.devDependencies, knip: '^1.0.1' },
    { ...bump.devDependencies, knip: 'npm:other@1.0.1' },
    { ...bump.devDependencies, 'react-intl': '2.0.0' },
    { ...bump.devDependencies, electron: '2.0.0' },
    { ...bump.devDependencies, '@changesets/cli': '2.0.0' },
  ]) {
    assert.equal(
      classify(
        mergeChange(() => {
          write('package.json', { ...bump, devDependencies: pins });
          write('package-lock.json', bumpedLockfile);
        }),
      ),
      '',
    );
  }

  for (const [path, entry] of [
    ['node_modules/shipped', { version: '1.0.1' }],
    ['node_modules/react-intl/node_modules/intl-helper', { version: '1.0.1', dev: true }],
  ] as const) {
    assert.equal(
      classify(
        mergeChange(() => {
          write('package-lock.json', { ...lockfile, packages: { ...lockfile.packages, [path]: entry } });
        }),
      ),
      '',
    );
  }
});
