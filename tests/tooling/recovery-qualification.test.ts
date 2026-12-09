import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

interface QualificationModule {
  readonly summarizeRecoveryQualification: (report: unknown) => {
    readonly cases: number;
    readonly peakConcurrentJourneys: number;
    readonly testDurationMs: { readonly max: number };
    readonly wholeRunMs: number;
  };
}
const { summarizeRecoveryQualification } = (await import(
  pathToFileURL(join(process.cwd(), 'scripts/verify-recovery-qualification.mjs')).href
)) as QualificationModule;

function report() {
  return {
    errors: [],
    stats: { expected: 10, unexpected: 0, skipped: 0, flaky: 0, duration: 25_000 },
    suites: [
      {
        specs: [
          {
            file: 'tests/e2e/original-recovery.spec.ts',
            title: 'matching-file recovery leaves Unavailable immediately while transient sync errors stay visible (#1101)',
            tests: Array.from({ length: 10 }, (_, index) => ({
              expectedStatus: 'passed',
              status: 'expected',
              results: [
                {
                  status: 'passed',
                  retry: 0,
                  duration: 90,
                  startTime: new Date(1_800_000_000_000 + Math.floor(index / 3) * 100).toISOString(),
                },
              ],
            })),
          },
        ],
      },
    ],
  };
}

test('recovery qualification counts executed journeys and separates setup from their timings', () => {
  const summary = summarizeRecoveryQualification(report());
  assert.equal(summary.cases, 10);
  assert.equal(summary.peakConcurrentJourneys, 3);
  assert.equal(summary.testDurationMs.max, 90);
  assert.equal(summary.wholeRunMs, 25_000);
});

test('qualification refuses skips, retries, expected failures, wrong journeys and missing repetitions', () => {
  const base = report();
  for (const key of ['skipped', 'unexpected', 'flaky'] as const) {
    assert.throws(() => summarizeRecoveryQualification({ ...base, stats: { ...base.stats, [key]: 1 } }));
  }
  const tests = base.suites[0]!.specs[0]!.tests;
  const first = tests[0]!;
  for (const change of [
    { expectedStatus: 'failed' },
    { status: 'skipped' },
    { results: [] },
    { results: [...first.results, ...first.results] },
    { results: [{ ...first.results[0]!, retry: 1 }] },
    { results: [{ ...first.results[0]!, duration: 30_000 }] },
  ]) {
    const changed = report();
    Object.assign(changed.suites[0]!.specs[0]!.tests[0]!, change);
    assert.throws(() => summarizeRecoveryQualification(changed));
  }
  const missing = report();
  missing.suites[0]!.specs[0]!.tests.pop();
  assert.throws(() => summarizeRecoveryQualification(missing));
  const wrong = report();
  wrong.suites[0]!.specs[0]!.file = 'different.spec.ts';
  assert.throws(() => summarizeRecoveryQualification(wrong));
  const serial = report();
  serial.suites[0]!.specs[0]!.tests.forEach((entry, index) => {
    entry.results[0]!.startTime = new Date(1_800_000_000_000 + index * 100).toISOString();
  });
  assert.throws(() => summarizeRecoveryQualification(serial));
});

test('qualification is manual-only, bounded, and cannot substitute for the complete suite', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const workflow = readFileSync('.github/workflows/recovery-reliability.yml', 'utf8');
  assert.match(ci, /if: github.event_name == 'workflow_dispatch' && inputs.recovery_reliability/u);
  assert.match(ci, /recovery_reliability:[\s\S]*?default: false/u);
  assert.match(workflow, /workflow_call:/u);
  assert.doesNotMatch(workflow, /workflow_dispatch:|pull_request:|push:/u);
  assert.match(workflow, /--repeat-each=10 --workers=3 --retries=0/u);
  assert.match(workflow, /timeout-minutes: 10/u);
  assert.match(workflow, /verify-recovery-qualification.mjs/u);
  assert.match(workflow, /original-recovery-report.json/u);
  assert.match(workflow, /runner-capacity.json/u);
  assert.match(ci, /test "\$COMPLETE" = success/u);
  assert.match(ci, /test "\$WINDOWS_TESTS" = success/u);
  assert.match(ci, /test "\$E2E_GATE" = success/u);
});
