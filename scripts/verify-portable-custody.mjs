import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { release as osRelease, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted');
assert(process.platform === 'darwin' || process.platform === 'win32');
const mac = process.platform === 'darwin';
const platform = mac ? 'Keychain' : 'DPAPI';
const release = path.resolve('release');
const platformDirectory = mac ? (await readdir(release)).find((name) => /^mac(?:-\w+)?$/u.test(name)) : 'win-unpacked';
assert(platformDirectory, 'Missing packaged application directory');
const root = path.join(release, platformDirectory);
const executable = mac ? path.join(root, 'Overlook.app/Contents/MacOS/Overlook') : path.join(root, 'Overlook.exe');
const archive = mac ? path.join(root, 'Overlook.app/Contents/Resources/app.asar') : path.join(root, 'resources/app.asar');
async function sha256(file) {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(file)) digest.update(bytes);
  return digest.digest('hex');
}

console.log(
  `Native portable custody: ${platform}, OS ${osRelease()}, ${process.arch}, app.asar SHA-256 ${await sha256(archive)}, ref ${process.env.GITHUB_SHA}`,
);
if (mac) {
  const signature = await run('/usr/bin/codesign', ['--display', '--verbose=4', path.join(root, 'Overlook.app')]);
  for (const line of signature.stderr.split('\n')) {
    if (/^(?:Identifier|CDHash|Signature|TeamIdentifier)=/u.test(line)) console.log(line);
  }
}

async function probe(exe, mode) {
  const executableHash = await sha256(exe);
  console.log(`${mode} executable SHA-256 ${executableHash}. Both launches use this executable and the same runner account.`);
  const profile = await mkdtemp(path.join(tmpdir(), 'overlook-portable-custody-'));
  try {
    for (const fixture of ['v1.json', 'hybrid.json']) {
      await copyFile(path.resolve('tests/fixtures/portable-export', fixture), path.join(profile, fixture));
    }
    const args = [...(mode === 'archive' ? [archive] : []), '--overlook-portable-custody-probe'];
    for (const phase of ['remember', 'reopen']) {
      let launchError;
      try {
        await run(exe, args, {
          timeout: 150_000,
          windowsHide: true,
          env: {
            ...process.env,
            OVERLOOK_INSECURE_KEYSTORE: '0',
            OVERLOOK_PORTABLE_CUSTODY_PROFILE: profile,
            OVERLOOK_PORTABLE_CUSTODY_PHASE: phase,
            OVERLOOK_PORTABLE_CUSTODY_ARCHIVE: mode === 'archive' ? '1' : '0',
          },
        });
      } catch (error) {
        launchError = error;
      }
      const started = existsSync(path.join(profile, `${phase}.started`));
      const result = path.join(profile, `${phase}.json`);
      if (!started) {
        console.log(
          `No ${mode} probe startup marker in ${phase} phase. Child exit code ${launchError?.code ?? 0}; killed ${launchError?.killed ?? false}.`,
        );
        return false;
      }
      assert(existsSync(result), `${mode} ${phase} did not write evidence before exiting`);
      const report = JSON.parse(await readFile(result, 'utf8'));
      console.log(JSON.stringify({ phase, ...report }));
      assert.equal(launchError, undefined, `${mode} ${phase} process failed`);
      assert.equal(report.success, true);
      assert.equal(report.runtime.platform, process.platform);
      assert.equal(report.runtime.arch, process.arch);
      assert.equal(report.runtime.electron, require('../package.json').devDependencies.electron);
      assert.equal(report.runtime.application, 'Overlook');
      assert.equal(report.runtime.invocation, mode === 'archive' ? 'pinned-electron-archive' : 'packaged-executable');
    }
    assert.equal(await sha256(exe), executableHash, 'Probe executable changed between launches');
    return true;
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 500 });
  }
}

assert(existsSync(executable), 'Missing branded application executable');
const complete = await probe(executable, 'branded');
if (!complete && !mac) {
  // The hosted Windows service session can stall before the branded app's
  // entry point. Record the real DPAPI result for the exact archive separately.
  assert(await probe(require('electron'), 'archive'), 'Pinned Electron could not start the Windows archive');
  throw new Error(
    'Native DPAPI passed for the packaged archive. The branded executable still needs validation in an interactive Windows session.',
  );
}
assert(complete, `The branded ${platform} probe did not reach its packaged entry point`);
