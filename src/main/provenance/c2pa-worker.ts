import type { C2pa, Reader as C2paReader } from '@contentauth/c2pa-web';
import { parentPort, workerData } from 'node:worker_threads';
import { z } from 'zod';

import { C2PA_SUBJECT_LIMIT, type C2paResult } from './c2pa-protocol.js';
import { classifyC2paReport } from './c2pa-report.js';
import { initializeC2pa } from './c2pa-initialization.js';
import { installC2paWorkerBridge } from './c2pa-worker-bridge.js';

const requestSchema = z.object({
  bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength <= C2PA_SUBJECT_LIMIT),
  format: z.string().max(100),
  policy: z.object({ version: z.string().max(300), signerAnchors: z.string().max(256 * 1024), tsaAnchors: z.string().max(256 * 1024) }),
});
async function evaluate(): Promise<C2paResult> {
  const request = requestSchema.parse(workerData);
  const bridge = installC2paWorkerBridge();
  let sdk: C2pa | undefined;
  let reader: C2paReader | null = null;
  let reading = false;
  try {
    const initialized = await initializeC2pa();
    if (initialized === null) return { outcome: 'unverifiable', reason: 'unavailable' };
    const { Reader, Context } = initialized;
    sdk = initialized.sdk;
    const context = new Context({
      trust: { trustAnchors: request.policy.signerAnchors, verifyTrustList: true },
      tsaTrust: { trustAnchors: request.policy.tsaAnchors },
      verify: { verifyAfterReading: true, verifyTrust: true, verifyTimestampTrust: true, ocspFetch: false, remoteManifestFetch: false },
    });
    reading = true;
    reader = await Reader.fromBlob(sdk, request.format, new Blob([Uint8Array.from(request.bytes)]), context);
    if (reader === null) return { outcome: 'unverifiable', reason: 'unsupported' };
    const result = classifyC2paReport(await reader.manifestStore());
    return bridge.networkAttempted() ? { outcome: 'unverifiable', reason: 'unsupported' } : result;
  } catch {
    return { outcome: 'unverifiable', reason: reading ? 'unsupported' : 'unavailable' };
  } finally {
    request.bytes.fill(0);
    try {
      await reader?.free();
    } finally {
      try {
        sdk?.dispose();
      } finally {
        await bridge.close();
      }
    }
  }
}
if (parentPort !== null) {
  void evaluate().then(
    (result) => parentPort?.postMessage(result),
    () => parentPort?.postMessage({ outcome: 'unverifiable', reason: 'unavailable' } satisfies C2paResult),
  );
}
