# Synthetic C2PA signing authority (#1112)

These Ed25519 certificates and the **publicly disclosed test-only private key**
exist solely to reproduce synthetic Content Credentials. They grant no product,
account or production signing authority. All files here and the signed gradient
fixtures are dedicated under CC0-1.0, like the existing provenance fixtures.

`fixture-signer.pem` chains to `fixture-root.pem`. The leaf has digital-signature
key usage and emailProtection EKU, and is valid from 2026-12-02 through
2036-11-29. The committed root and leaf are fixed signing inputs; the CA private
key is unnecessary to reproduce the signed fixtures and is not distributed.

From the repository root, using the pinned Node version:

```sh
npm ci
npm run test:compile
node tests/fixtures/provenance/generate-c2pa-fixtures.mjs
```

The generator uses the pinned maintained C2PA SDK and a minimal fixture-only
COSE_Sign1 encoder. It signs the existing synthetic `unknown.jpg`, with an inert
JPEG comment `overlook-c2pa-subject-marker`, then flips exactly one byte of that
comment to create `signed-tampered.jpg`. Both remain decodable JPEGs. The SDK
uses fresh assertion salts, so a regenerated pair may have different hashes;
reproduction means the same cryptographic outcomes, not identical randomized
C2PA envelopes. `fixtures.json` records the checked-in pair's SHA-256 values.

The real SDK regression validates the first image's manifest, COSE signature,
certificate chain and hard binding under this fixture root. It reports a
hard-binding mismatch for the changed subject, and rejects the valid fixture
under the shipped official trust policy. Tests also exercise malformed, partial,
untrusted and absent credentials; none may become Verified.

Unit tests inject the fixture policy explicitly. The unpackaged Electron E2E
harness alone may set `OVERLOOK_C2PA_FIXTURE_TRUST=1`; main ignores all harness
environment values in packaged builds, and packaging excludes this fixture tree.
The fixture policy has a distinct evaluator identity, preventing reuse as
production evidence. Production anchors are the pinned official C2PA signer and
TSA lists, with attribution and digests in `C2PA-TRUST-NOTICE.txt`.

The SDK and worker adapter perform no network requests. Neither this generator
nor the tests contact a signing service, timestamp service or trust-list server.
