import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { ProvenanceSection } from '../../src/renderer/src/inspector/ProvenanceSection.js';
import { buildProvenanceEvidence } from '../../src/shared/library/provenance.js';
import type { ProvenancePayload } from '../../src/shared/ipc/provenance-channels.js';

for (const [reason, copy] of [
  ['busy', 'Local checker busy'],
  ['timeout', 'Local check timed out'],
  ['unavailable', 'Local checker unavailable'],
  ['revoked', 'Local access changed'],
] as const)
  test(`Inspector explains ${reason} deferral and permits a real retry (#1112)`, async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const deferred: ProvenancePayload = {
      photoId: 'P1',
      evidence: null,
      unsupported: null,
      stale: false,
      status: 'deferred',
      deferredReason: reason,
    };
    const evaluated: ProvenancePayload = {
      ...deferred,
      status: 'evaluated',
      evidence: buildProvenanceEvidence({ subjectHash: 'a'.repeat(64), evaluatedAt: new Date().toISOString(), sources: [] }),
    };
    delete evaluated.deferredReason;
    let retries = 0;
    try {
      await act(async () => {
        root.render(
          <IntlProvider locale="en">
            <ProvenanceSection
              photoId="P1"
              api={{
                get: () => Promise.resolve(deferred),
                refresh: () => {
                  retries += 1;
                  return Promise.resolve(evaluated);
                },
              }}
            />
          </IntlProvider>,
        );
        await Promise.resolve();
      });
      assert.ok(host.textContent?.includes(copy));
      assert.ok(!host.textContent?.includes('Original not local'));
      const button = host.querySelector('button');
      assert.ok(button);
      assert.equal(button.disabled, false);
      await act(async () => {
        button.click();
        await Promise.resolve();
      });
      assert.equal(retries, 1);
      assert.ok(!host.textContent?.includes(copy));
      assert.ok(host.textContent?.includes('No supported evidence'));
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
