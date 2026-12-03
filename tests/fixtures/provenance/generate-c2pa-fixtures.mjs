// Synthetic, TEST-ONLY Ed25519 signing authority. Never add this root to production.
// Run after npm run test:compile. C2PA's builder uses fresh assertion salts, so
// regenerated envelopes need not be byte-identical; the committed pair differs
// by exactly one subject byte, and its signature/hard-binding is reproducible.
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { sign, X509Certificate, createHash } from 'node:crypto';
import { installC2paWorkerBridge } from '../../../.test-dist/src/main/provenance/c2pa-worker-bridge.js';
const dir = new URL('./', import.meta.url);
const read = (name) => readFile(new URL(name, dir));
const bridge = installC2paWorkerBridge();
const { createC2pa, Builder, Context } = await import('@contentauth/c2pa-web');
const require = createRequire(import.meta.url);
const sdk = await createC2pa({ wasmSrc: await WebAssembly.compile(await readFile(require.resolve('@contentauth/c2pa-web/resources/c2pa.wasm'))) });
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const out = Buffer.alloc(n < 65536 ? 3 : 5); out[0] = (major << 5) | (n < 65536 ? 25 : 26);
  if (n < 65536) out.writeUInt16BE(n, 1); else out.writeUInt32BE(n, 1);
  return out;
}
// Minimal fixture-only CBOR encoder for COSE_Sign1, not a product parser.
function cbor(value) {
  if (value === null) return Buffer.from([0xf6]);
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === 'string') { const b = Buffer.from(value); return Buffer.concat([head(3, b.length), b]); }
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k,v]) => [cbor(k),cbor(v)])]);
  throw new Error('unsupported fixture CBOR');
}
const root = (await read('c2pa/fixture-root.pem')).toString();
const leaf = (await read('c2pa/fixture-signer.pem')).toString();
const key = await read('c2pa/fixture-signer.key');
const chain = [new X509Certificate(leaf).raw, new X509Certificate(root).raw];
const signer = {
  alg: 'ed25519', reserveSize: async () => 12000,
  sign: async (data, reserve) => {
    const headers = cbor(new Map([[1, -8]]));
    const signature = sign(null, cbor(['Signature1', headers, Buffer.alloc(0), data]), key);
    let padding = reserve - 1000;
    for (let attempt = 0; attempt < 5; attempt++) {
      const encoded = Buffer.concat([Buffer.from([0xd2]), cbor([headers, new Map([[33,chain],['pad',Buffer.alloc(padding)]]), null, signature])]);
      if (encoded.length === reserve) return Uint8Array.from(encoded);
      padding += reserve - encoded.length;
    }
    throw new Error('fixture signature reservation failed');
  },
};
const deadline = setTimeout(() => { throw new Error('fixture signing exceeded 30 seconds'); }, 30_000);
let builder;
try {
  const context = new Context({ trust: { trustAnchors: root, verifyTrustList: true }, tsaTrust: { trustAnchors: root },
    verify: { verifyAfterReading: true, verifyAfterSign: true, verifyTrust: true, ocspFetch: false, remoteManifestFetch: false } });
  builder = await Builder.fromDefinition(sdk, {
    claim_generator_info: [{ name: 'Overlook fixture signer', version: '1' }], title: 'Signed fixture', format: 'image/jpeg', claim_version: 1,
    instance_id: 'xmp:iid:7a3515aa-4dc3-4e62-aab6-885fcdb9ea16',
    assertions: [{ label: 'c2pa.actions', data: { actions: [{ action: 'c2pa.created', when: '2026-12-02T00:00:00Z',
      digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture' }] } }],
  }, context);
  await builder.updateManifestProperty('label', 'urn:uuid:386ac239-ef54-415b-ab54-897944fdef42');
  const source = await read('unknown.jpg');
  const marker = Buffer.from('overlook-c2pa-subject-marker');
  const input = Buffer.concat([source.subarray(0,2), Buffer.from([0xff,0xfe,0,marker.length + 2]), marker, source.subarray(2)]);
  const valid = Buffer.from(await builder.sign(signer, 'image/jpeg', new Blob([input])));
  const tampered = Buffer.from(valid); const offset = tampered.indexOf(marker);
  if (offset < 0) throw new Error('subject marker missing'); tampered[offset] ^= 1;
  const fixtures = [];
  for (const [name, bytes] of [['signed-valid.jpg', valid], ['signed-tampered.jpg', tampered]]) {
    await writeFile(new URL(name, dir), bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    console.log(name, sha256);
    fixtures.push({ file: `../${name}`, sha256 });
  }
  await writeFile(new URL('c2pa/fixtures.json', dir), JSON.stringify({ license: 'CC0-1.0', generator: '../generate-c2pa-fixtures.mjs', fixtures }, null, 2) + '\n');
} finally {
  clearTimeout(deadline);
  key.fill(0);
  try { await builder?.free(); } finally { sdk.dispose(); await bridge.close(); }
}
