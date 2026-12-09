#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const TITLE = 'matching-file recovery leaves Unavailable immediately while transient sync errors stay visible (#1101)';

/** Reject green-looking evidence that skipped, retried or serialized the journey. */
export function summarizeRecoveryQualification(report) {
  assert.deepEqual(report.errors, [], 'qualification must have no global errors');
  for (const key of ['unexpected', 'flaky', 'skipped']) assert.equal(report.stats[key], 0, `nonzero ${key}`);
  assert.equal(report.stats.expected, 10, 'exactly ten passing journeys required');
  const tests = [];
  const visit = (suites) => {
    for (const suite of suites) {
      for (const spec of suite.specs ?? []) {
        assert.match(spec.file.replaceAll('\\', '/'), /(?:^|\/)original-recovery\.spec\.ts$/u);
        assert.equal(spec.title, TITLE, 'qualification must exercise the recovery journey');
        tests.push(...spec.tests);
      }
      visit(suite.suites ?? []);
    }
  };
  visit(report.suites);
  assert.equal(tests.length, 10, 'missing or extra executed journeys');
  const durations = [];
  const events = [];
  for (const test of tests) {
    assert.equal(test.expectedStatus, 'passed', 'no expected failures or skips');
    assert.equal(test.status, 'expected');
    assert.equal(test.results.length, 1, 'a retry cannot qualify the journey');
    const result = test.results[0];
    assert.equal(result.status, 'passed');
    assert.equal(result.retry, 0);
    assert.ok(Number.isFinite(result.duration) && result.duration > 0 && result.duration < 30_000, '30s journey budget exceeded');
    const start = Date.parse(result.startTime);
    assert.ok(Number.isFinite(start), 'missing execution time');
    durations.push(result.duration);
    events.push({ at: start, delta: 1 }, { at: start + result.duration, delta: -1 });
  }
  let active = 0;
  let peak = 0;
  for (const event of events.sort((a, b) => a.at - b.at || a.delta - b.delta)) {
    active += event.delta;
    peak = Math.max(peak, active);
  }
  assert.equal(peak, 3, 'three journeys must actually overlap');
  durations.sort((a, b) => a - b);
  return {
    cases: tests.length,
    retries: 0,
    budgetMs: 30_000,
    peakConcurrentJourneys: peak,
    testDurationMs: { min: durations[0], p50: durations[4], p95: durations[9], max: durations[9] },
    // Includes global build/setup; never present it as measured recovery time.
    wholeRunMs: report.stats.duration,
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = JSON.parse(readFileSync('test-results/original-recovery-report.json', 'utf8'));
  const summary = { headSha: process.env.GITHUB_SHA, ...summarizeRecoveryQualification(report) };
  writeFileSync('test-results/original-recovery-qualification.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary));
}
