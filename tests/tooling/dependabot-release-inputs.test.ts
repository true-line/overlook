import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

const root = resolve('.');
const script = join(root, 'scripts/dependabot-release-inputs.mjs');
const validator = join(root, 'scripts/validate-version-cut.mjs');
const cli = join(root, 'node_modules/@changesets/cli/bin.js');

function releaseFixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'overlook-dependabot-release-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const exec = (command: string, ...args: string[]): string =>
    execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const git = (...args: string[]): string => exec('git', ...args);
  const node = (...args: string[]): string => exec(process.execPath, ...args);
  const write = (file: string, value: object): void => writeFileSync(join(cwd, file), `${JSON.stringify(value, null, 2)}\n`);
  const pkg = { name: 'overlook', version: '0.84.1', private: true };
  const runtime = (pin: string): void => {
    const manifest = { ...pkg, devDependencies: { 'react-intl': pin } };
    write('package.json', manifest);
    write('package-lock.json', {
      name: pkg.name,
      version: pkg.version,
      lockfileVersion: 3,
      packages: { '': manifest, 'node_modules/react-intl': { version: pin, dev: true } },
    });
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(cwd, '.changeset'));
  mkdirSync(join(cwd, 'scripts'));
  writeFileSync(join(cwd, 'scripts/dependabot-release-inputs.mjs'), '// policy enabled\n');
  writeFileSync(join(cwd, '.changeset/config.json'), readFileSync(join(root, '.changeset/config.json')));
  writeFileSync(join(cwd, 'CHANGELOG.md'), '# overlook\n\n## 0.84.1\n\n- Previous release.\n');
  runtime('12.2.3');
  git('add', '.');
  git('commit', '-m', 'Baseline');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-c', 'dependabot/npm-runtime');
  runtime('13.0.0');
  git('add', '.');
  git('commit', '-m', 'Bump runtime');
  const head = git('rev-parse', 'HEAD');
  git('switch', 'main');
  git('merge', '--no-ff', 'dependabot/npm-runtime', '-m', 'Merge Dependabot runtime update');
  const merge = git('rev-parse', 'HEAD');
  const repo = { id: 123 };
  const bot = { id: 49699333 };
  const pr = {
    number: 1628,
    user: bot,
    base: { ref: 'main', repo, sha: base },
    head: { repo, sha: head },
    merge_commit_sha: merge,
    merged_at: '2026-01-01T00:00:00Z',
  };
  const signed = {
    sha: head,
    author: bot,
    committer: { login: 'web-flow' },
    commit: { verification: { verified: true, reason: 'valid' } },
  };
  const event = { pull_request: pr, repository: repo, sender: bot };
  const oracle = {
    [`commits/${head}`]: signed,
    [`commits/${merge}/pulls?per_page=100`]: [pr],
    [`pulls/${pr.number}/commits?per_page=2`]: [signed],
  };
  const replay = (body: string): unknown =>
    JSON.parse(
      node(
        '--input-type=module',
        '-e',
        `
    import { inferRuntimeInput, pullRequestInputs, mergedInputs } from ${JSON.stringify(pathToFileURL(script).href)};
    const event = ${JSON.stringify(event)};
    const merge = ${JSON.stringify(merge)};
    const oracle = ${JSON.stringify(oracle)};
    const api = (path) => oracle[path];
    ${body}
  `,
      ),
    );
  return { cwd, git, node, write, replay, base, head, merge, runtime };
}

const summary = 'Updated `react-intl` (`12.2.3` → `13.0.0`) in Dependabot PR #1628.';
const expected = [{ pull: 1628, bump: 'minor', summary }];

void test('a verified runtime merge supplies one real Changesets input and consumes it in the next version cut', (t) => {
  const { cwd, git, node, write, replay } = releaseFixture(t);
  assert.deepEqual(replay('console.log(JSON.stringify(pullRequestInputs(event, merge, api)));'), expected);
  assert.throws(
    () =>
      replay(
        'console.log(JSON.stringify(pullRequestInputs(event, merge, (p) => ({...api(p), commit: {verification: {verified: false}}}))));',
      ),
    /requires an authored changeset/u,
  );
  assert.throws(
    () => replay('console.log(JSON.stringify(pullRequestInputs({...event, sender: {id: 123}}, merge, api)));'),
    /requires an authored changeset/u,
  );
  assert.throws(
    () => replay('console.log(JSON.stringify(pullRequestInputs(event, merge, (p) => ({...api(p), committer: {login: "human"}}))));'),
    /requires an authored changeset/u,
  );
  assert.deepEqual(replay('console.log(JSON.stringify(mergedInputs(merge, api)));'), expected);
  assert.deepEqual(
    replay('oracle[`commits/${merge}/pulls?per_page=100`][0].user = { id: 123 }; console.log(JSON.stringify(mergedInputs(merge, api)));'),
    [],
  );

  write('.git/inputs.json', expected);
  node(script, 'materialize', '.git/inputs.json');
  node(script, 'remove', '.git/inputs.json');
  assert.equal(existsSync(join(cwd, '.changeset', 'dependabot-runtime-1628.md')), false);
  node(script, 'materialize', '.git/inputs.json');
  node(cli, 'status', '--output', '.git/status.json');
  const status = JSON.parse(readFileSync(join(cwd, '.git/status.json'), 'utf8')) as { releases: { newVersion: string }[] };
  assert.equal(status.releases[0]?.newVersion, '0.85.0');
  node(cli, 'version');
  node(join(root, 'scripts/sync-package-lock-version.mjs'));
  git('add', '.');
  assert.match(node(validator, '.git/inputs.json'), /Validated version cut 0\.85\.0/u);
  const changelogPath = join(cwd, 'CHANGELOG.md');
  const changelog = readFileSync(changelogPath, 'utf8');
  writeFileSync(changelogPath, changelog.replace(summary, 'Omitted dependency update.'));
  git('add', 'CHANGELOG.md');
  assert.throws(() => node(validator, '.git/inputs.json'), /must include the generated note for PR #1628 exactly once/u);
  const invalidCut = git('commit-tree', git('write-tree'), '-p', git('rev-parse', 'HEAD'), '-m', 'Version without runtime note');
  assert.throws(
    () => replay(`console.log(JSON.stringify(mergedInputs(${JSON.stringify(invalidCut)}, api)));`),
    /previous version cut did not consume its Dependabot release inputs/u,
  );
  writeFileSync(changelogPath, changelog);
  git('add', 'CHANGELOG.md');
  git('commit', '-m', 'Consume runtime release input');
  assert.deepEqual(replay(`console.log(JSON.stringify(mergedInputs(${JSON.stringify(git('rev-parse', 'HEAD'))}, api)));`), []);
});

void test('a merged PR with unverifiable source can recover through a tracked authored release note', (t) => {
  const { cwd, git, node, write, replay } = releaseFixture(t);
  const unverified = 'oracle["pulls/1628/commits?per_page=2"][0].committer = { login: "human" };';
  const multiple = 'oracle["pulls/1628/commits?per_page=2"].push(oracle["pulls/1628/commits?per_page=2"][0]);';
  assert.throws(
    () => replay(`${unverified} console.log(JSON.stringify(mergedInputs(merge, api)));`),
    /requires an authored minor changeset/u,
  );
  assert.throws(
    () => replay(`${multiple} console.log(JSON.stringify(mergedInputs(merge, api)));`),
    /requires an authored minor changeset/u,
  );
  writeFileSync(join(cwd, '.changeset', 'runtime-recovery.md'), `---\n"overlook": minor\n---\n\n${summary}\n`);
  git('add', '.changeset/runtime-recovery.md');
  git('commit', '-m', 'Record verified release input manually');
  const head = JSON.stringify(git('rev-parse', 'HEAD'));
  const plan = [{ ...expected[0], authored: true }];
  assert.deepEqual(replay(`${multiple} console.log(JSON.stringify(mergedInputs(${head}, api)));`), plan);
  write('.git/inputs.json', plan);
  node(script, 'materialize', '.git/inputs.json');
  assert.equal(existsSync(join(cwd, '.changeset', 'dependabot-runtime-1628.md')), false);
  node(cli, 'version');
  node(join(root, 'scripts/sync-package-lock-version.mjs'));
  git('add', '.');
  assert.match(node(validator, '.git/inputs.json'), /Validated version cut 0\.85\.0/u);
});

void test('rejects a runtime PR with a follow-up source commit before it reaches release history', (t) => {
  const { git, replay, base, head, merge } = releaseFixture(t);
  const tree = git('rev-parse', `${merge}^{tree}`);
  const extra = git('commit-tree', tree, '-p', head, '-m', 'Add a second source commit');
  const revised = git('commit-tree', tree, '-p', base, '-p', extra, '-m', 'Merge a two-commit branch');
  assert.throws(
    () =>
      replay(`
      event.pull_request.head.sha = ${JSON.stringify(extra)};
      console.log(JSON.stringify(pullRequestInputs(event, ${JSON.stringify(revised)}, api)));
    `),
    /requires an authored changeset/u,
  );
});

void test('replays an authenticated squash merge and retries a missing GitHub association', (t) => {
  const { git, replay, base, merge } = releaseFixture(t);
  const squash = git('commit-tree', git('rev-parse', `${merge}^{tree}`), '-p', base, '-m', 'Squash merge');
  assert.deepEqual(
    replay(`
    const squash = ${JSON.stringify(squash)};
    event.pull_request.merge_commit_sha = squash;
    oracle[\`commits/\${squash}/pulls?per_page=100\`] = [event.pull_request];
    console.log(JSON.stringify(mergedInputs(squash, api)));
  `),
    expected,
  );
  assert.deepEqual(
    replay(`
    let reads = 0;
    const delayed = (path) => path.includes('/pulls?') && reads++ === 0 ? [] : api(path);
    console.log(JSON.stringify(mergedInputs(merge, delayed)));
  `),
    expected,
  );
  assert.throws(
    () =>
      replay(`
    console.log(JSON.stringify(mergedInputs(merge, (path) => path.includes('/pulls?') ? [] : api(path))));
  `),
    /GitHub has not identified the merged Dependabot PR/u,
  );
  assert.deepEqual(
    replay(`
    console.log(JSON.stringify(mergedInputs(merge, (path) => path.includes('/pulls?') ? [] : {...api(path), author: {id: 123}})));
  `),
    [],
  );
  assert.throws(
    () =>
      replay(`
    oracle[\`commits/\${merge}/pulls?per_page=100\`].push({...event.pull_request, number: 1999});
    console.log(JSON.stringify(mergedInputs(merge, api)));
  `),
    /ambiguous merge provenance/u,
  );
});

void test('replays multiple runtime inputs in merge order and distinguishes patch bumps', (t) => {
  const { git, replay, runtime } = releaseFixture(t);
  git('switch', '-c', 'next-runtime');
  runtime('13.0.1');
  git('add', '.');
  git('commit', '-m', 'Patch runtime');
  const head = git('rev-parse', 'HEAD');
  git('switch', 'main');
  git('merge', '--no-ff', 'next-runtime', '-m', 'Merge runtime patch');
  const merge = git('rev-parse', 'HEAD');
  assert.deepEqual(
    replay(`
    const head = ${JSON.stringify(head)};
    const next = ${JSON.stringify(merge)};
    oracle[\`commits/\${next}/pulls?per_page=100\`] = [{...event.pull_request, number: 1629, head: {...event.pull_request.head, sha: head}, merge_commit_sha: next}];
    oracle['pulls/1629/commits?per_page=2'] = [{...oracle['pulls/1628/commits?per_page=2'][0], sha: head}];
    console.log(JSON.stringify(mergedInputs(next, api)));
  `),
    [...expected, { pull: 1629, bump: 'patch', summary: 'Updated `react-intl` (`13.0.0` → `13.0.1`) in Dependabot PR #1629.' }],
  );
});

void test('leaves mixed diffs and Changesets migrations under the authored-note policy', (t) => {
  const { cwd, git, write, replay, base, runtime } = releaseFixture(t);
  git('switch', '--detach', base);
  runtime('13.0.0');
  writeFileSync(join(cwd, 'product.js'), 'export const changed = true;\n');
  git('add', '.');
  git('commit', '-m', 'Mix a product change with a runtime update');
  const mixed = git('rev-parse', 'HEAD');
  assert.equal(replay(`console.log(JSON.stringify(inferRuntimeInput(${JSON.stringify(base)}, ${JSON.stringify(mixed)}, 1628)));`), null);

  git('switch', '--detach', base);
  runtime('13.0.0');
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
  manifest.devDependencies['@changesets/cli'] = '3.2.0';
  write('package.json', manifest);
  git('add', '.');
  git('commit', '-m', 'Mix a release-tool migration with a runtime update');
  const versionTools = git('rev-parse', 'HEAD');
  assert.equal(
    replay(`console.log(JSON.stringify(inferRuntimeInput(${JSON.stringify(base)}, ${JSON.stringify(versionTools)}, 1628)));`),
    null,
  );
});

void test('runtime-note inventory covers the dev packages imported by app code', async () => {
  const { BUNDLED_ROOTS } = (await import(pathToFileURL(script).href)) as { BUNDLED_ROOTS: string[] };
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
  const sourcePaths = execFileSync('git', ['ls-files', '-z', 'src/*.ts', 'src/*.tsx'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((path) => path && !/\.stories\.[cm]?tsx?$/u.test(path));
  const imports = new Set<string>();
  for (const path of sourcePaths) {
    const source = readFileSync(join(root, path), 'utf8');
    for (const [, specifier] of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/gu)) {
      if (!specifier) continue;
      const name = specifier
        .split('/')
        .slice(0, specifier.startsWith('@') ? 2 : 1)
        .join('/');
      if (Object.hasOwn(manifest.devDependencies, name)) imports.add(name);
    }
  }
  assert.deepEqual([...imports].sort(), [...BUNDLED_ROOTS, 'electron'].sort());
});

void test('version cut can combine generated release input with an authored changeset', (t) => {
  const { cwd, git, node, write } = releaseFixture(t);
  writeFileSync(join(cwd, '.changeset/product.md'), '---\n"overlook": patch\n---\n\nFix a product regression.\n');
  git('add', '.changeset/product.md');
  git('commit', '-m', 'Record product change');
  write('.git/inputs.json', expected);
  node(script, 'materialize', '.git/inputs.json');
  node(cli, 'version');
  node(join(root, 'scripts/sync-package-lock-version.mjs'));
  git('add', '.');
  assert.match(node(validator, '.git/inputs.json'), /Validated version cut 0\.85\.0/u);
  const changelog = readFileSync(join(cwd, 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes(summary));
  assert.ok(changelog.includes('Fix a product regression.'));
});
