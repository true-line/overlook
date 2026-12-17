#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const { values } = parseArgs({ options: { 'executable-path': { type: 'string' } } });
const repo = resolve(import.meta.dirname, '..');
const fixture = resolve(repo, 'tests/fixtures/folder-deletion-focus');
const storyPath = resolve(repo, 'src/renderer/src/shell/Sidebar.stories.tsx');
const focusWait = "await waitFor(() => expect(canvas.getByRole('button', { name: /^All Photos/u })).toHaveFocus());";
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };

async function bundle(mutant) {
  const outDir = resolve(repo, 'test-results/folder-deletion-focus', mutant ? 'mutant' : 'current');
  await build({
    configFile: false,
    root: fixture,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [
      ...(mutant
        ? [
            {
              name: 'remove-focus-wait-in-memory',
              enforce: 'pre',
              transform(source, id) {
                if (id.split('?')[0] !== storyPath) return;
                assert.equal(source.split(focusWait).length, 2, 'expected one focus wait to remove');
                return source.replace(focusWait, '');
              },
            },
          ]
        : []),
      react(),
    ],
    build: { outDir, emptyOutDir: true, minify: false },
  });
  return outDir;
}

async function serve(directory) {
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      const file = resolve(directory, `.${pathname === '/' ? '/index.html' : pathname}`);
      assert.ok(!relative(directory, file).startsWith('..'));
      response.setHeader('Content-Type', mime[extname(file)] ?? 'application/octet-stream');
      response.end(await readFile(file));
    } catch {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  return server;
}

async function run(browser, directory, fault) {
  const server = await serve(directory);
  let page;
  try {
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction('typeof window.runCase === "function"', null, { timeout: 15_000 });
    await page.evaluate(`void window.runCase(${fault}).then(result => { window.reproResult = result; });`);
    await page.waitForFunction('window.reproResult !== undefined', null, { timeout: 15_000 });
    return await page.evaluate('window.reproResult');
  } finally {
    try {
      await page?.close();
    } finally {
      await new Promise((done) => server.close(done));
    }
  }
}

const current = await bundle(false);
const mutant = await bundle(true);
const browser = await chromium.launch({ executablePath: values['executable-path'], headless: true });
try {
  const normal = await run(browser, current, false);
  assert.equal(normal.ok, true, JSON.stringify(normal));
  const controlled = await run(browser, current, true);
  assert.equal(controlled.ok, true, JSON.stringify(controlled));
  assert.equal(controlled.events.filter((event) => event === 'late All Photos focus').length, 5);
  const before = await run(browser, mutant, true);
  assert.equal(before.ok, false, 'removing the focus wait must reproduce the race');
  assert.match(before.error, /pointer-events: none/u);
  assert.match(before.error, /Actions for Trips/u);
  assert.ok(before.events.includes('Actions observed clickable before late focus'));
  console.log(JSON.stringify({ normal, controlled, withoutFocusWait: before }, null, 2));
} finally {
  await browser.close();
}
