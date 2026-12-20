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
const fixture = resolve(repo, 'tests/fixtures/lightbox-pan-readiness');
const storyPath = resolve(repo, 'src/renderer/src/lightbox/Lightbox.stories.tsx');
const readinessWait = 'await waitForImageOverflow(viewport, image);';
const panKeys = "await userEvent.keyboard('{ArrowRight}{ArrowDown}');";
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' };

async function bundle(mutant) {
  const outDir = resolve(repo, 'test-results/lightbox-pan-readiness', mutant ? 'mutant' : 'current');
  await build({
    configFile: false,
    root: fixture,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'control-key-dispatch-timing-in-memory',
        enforce: 'pre',
        transform(source, id) {
          if (id.split('?')[0] !== storyPath) return;
          assert.equal(source.split(panKeys).length, 2, 'expected one pan-key sequence');
          return source.replace(
            panKeys,
            "await userEvent.keyboard('{ArrowRight}{ArrowDown}', { delay: Number(new URLSearchParams(window.location.search).get('keyDelay') ?? '0') });",
          );
        },
      },
      ...(mutant
        ? [
            {
              name: 'remove-overflow-wait-in-memory',
              enforce: 'pre',
              transform(source, id) {
                if (id.split('?')[0] !== storyPath) return;
                assert.equal(source.split(readinessWait).length, 2, 'expected one readiness wait to replace');
                return source.replace(readinessWait, "await expect(viewport).toHaveAttribute('data-mode', 'custom');");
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

async function run(browser, directory, fault, keyDelay = 0) {
  const server = await serve(directory);
  let page;
  try {
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/?keyDelay=${keyDelay}`);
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
  const results = { normal };
  for (const keyDelay of [0, 150]) {
    const controlled = await run(browser, current, true, keyDelay);
    assert.equal(controlled.ok, true, JSON.stringify(controlled));
    assert.ok(controlled.events.some((event) => event.kind === 'measurement queued'));
    assert.ok(controlled.events.some((event) => event.kind === 'measurement released'));
    assert.ok(controlled.events.some((event) => event.kind === 'release scheduled after viewport read'));
    const arrows = controlled.events.filter((event) => event.key?.startsWith('Arrow'));
    assert.deepEqual(
      arrows.map((event) => event.key),
      ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'],
    );
    for (const { state } of arrows) {
      assert.equal(state.zoom, '1.250');
      assert.ok(state.width > 0 && state.height > 0);
      assert.ok(state.imageWidth > state.width + 1 && state.imageHeight > state.height + 1);
    }
    assert.equal(controlled.state.x, '0.0');
    assert.equal(controlled.state.y, '0.0');
    const before = await run(browser, mutant, true, keyDelay);
    assert.equal(before.ok, false, 'restoring the original mode-only assertion must reproduce the race');
    assert.match(before.error, /expected 0 to be less than 0/u);
    const premature = before.events.find((event) => event.key === 'ArrowRight');
    assert.equal(premature?.state.zoom, '1.250');
    assert.equal(premature?.state.imageWidth, 0);
    assert.equal(premature?.state.imageHeight, 0);
    assert.ok(before.events.some((event) => event.kind === 'release scheduled after ArrowRight'));
    results[`keyDelay${keyDelay}`] = { controlled, withoutReadinessWait: before };
  }
  console.log(JSON.stringify(results, null, 2));
} finally {
  await browser.close();
}
