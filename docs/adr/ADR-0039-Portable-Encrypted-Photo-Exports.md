# ADR-0039: Portable Encrypted Photo Exports

## Status

Accepted 2026-12-23 for [#490](https://github.com/true-line/overlook/issues/490)
in [#1607](https://github.com/true-line/overlook/pull/1607). Direct Google
Drive delivery and live acceptance are assigned to #491.

## Context

[ADR-0031 §6](./ADR-0031-Editing-Variants-Provenance-And-Export-Boundary.md#6-export-crosses-the-plaintext-boundary-in-one-declared-mode)
defines the three photo export payloads. It leaves the package format, credentials,
and publication boundary open. The current folder exporter writes openable
files, and the dialog disables export when decryption is switched off.

[ADR-0032 §2](./ADR-0032-Sharing-And-End-To-End-Encrypted-Collaboration.md#2-item-keys-are-the-third-tier-of-the-key-hierarchy)
binds the library keyring to local library objects. A fresh profile needs to
verify a portable package key against an external package before it can hold
that key. Portable exports need their own custody policy because backup,
recovery, and library envelopes give access to different objects.

## Decision

### Package and identity formats

- Use binary [age v1](https://c2sp.org/age@v1.1.0) around an uncompressed
  POSIX pax archive. The suggested package suffix is `.overlook.tar.age`.
  Use a pinned, maintained age implementation and its standard scrypt and
  X25519 recipients. Verify that the implementation supports bounded streaming,
  configurable scrypt work, cancellation, and the pinned Electron runtime before
  selecting it. Use an independent age implementation for interoperability
  fixtures. Reuse neither Overlook's library envelope nor provider backup wire
  formats.
- A package uses one credential type. Password mode confirms a new password,
  shows the existing strength feedback, and uses the age scrypt stanza at
  `logN=17` (`N=2^17`, `r=8`, `p=1`), with the random salt and authenticated
  header defined by age. For all v1 age files, cap the header at 1 KiB through
  the terminating header MAC line and require exactly the one stanza specified
  for that file. Before launching password work, reject scrypt headers outside
  the exact writer profile. `logN=17` is both the required work factor and the
  read ceiling. Serialize KDF work outside the renderer and keep credentials
  out of command arguments, logs, events, settings, and crash diagnostics.
- Generated-key mode mints a fresh age X25519 identity per package and encrypts
  the package to its public recipient. Reuse the recovery-key-style password
  confirmation, native save picker, cancellation, and successful read-back
  before publishing the package. The separate `.key.age` file uses age's
  [passphrase-encrypted identity file](https://github.com/FiloSottile/age/blob/main/doc/age.1.ronn)
  convention. Overlook writes it as binary age v1 with the same single-stanza
  scrypt profile (`logN=17`) and header limit as the password package. Import
  and one-time opening apply those limits before KDF work and refuse files
  larger than 4 KiB. Authenticate the entire file and accept one canonical
  X25519 identity line, with an optional final LF and a 128-byte plaintext
  limit. The scope is recovery of Overlook-generated identity files. A
  third-party file with a different scrypt work factor falls outside this
  profile even if standard age accepts it. Save only the sealed file. The
  product explains that recipients need the identity file and its password
  and can share them separately from the package.

### Payload and manifest

- The same selected-photo export command and existing Baked, Original plus
  sidecars, and Original only options produce a package. Change only the output
  container. Keep the existing edit-loss acknowledgement, source-sidecar
  inspection, disclosure policy, filename collision handling, and original
  integrity checks. The explicit Export All Unencrypted command and other
  export destinations retain their current behavior.
- Archive members live under `files/` with deterministic, collision-safe names.
  The final archive member is `manifest.json`, UTF-8 JSON with `version: 1`,
  one payload `mode`, and the ordered inventory of members. Inventory entries
  identify the exact relative path, media type, byte length, SHA-256 of the
  exported bytes, and export-scoped original/variant/revision relationships.
  Record companion roles, acknowledged compatibility losses, and provenance
  outcomes as allowed by the disclosure policy. Omit library, device, account,
  and provider identifiers, source paths, hidden metadata, and the hashes of
  source bytes that were not exported. The manifest is inside the age payload.
  Use synthetic fixed archive timestamps and ownership fields. The outer
  filename defaults to a neutral name. The outer format and size are visible.
- The [POSIX pax](https://pubs.opengroup.org/onlinepubs/9699919799/utilities/pax.html)
  subset uses regular-file typeflag `0` and at most one `x` extended header
  immediately before each media or sidecar member. Limit an `x` record body to
  4 KiB and accept only `path` for long or UTF-8 names and `size` for byte
  lengths that exceed the octal ustar size field. Use only POSIX octal in the
  raw size field and a canonical nonnegative decimal integer in a `size`
  record. Enforce the package's byte budget. Reject malformed records,
  duplicate keys, vendor keys, global headers (`g`), directory entries (`5`),
  sparse encodings, links, and every other entry type. The logical `files/`
  directory is implicit.
- Apply `path` and `size` overrides to the immediately following regular file
  before validation. Only its effective name and size can reach the manifest
  or extraction. The name must be `files/<single-segment>` with a portable
  filename, or exactly `manifest.json` as the final regular member without an
  extended header. Reject duplicate or non-portable names, inconsistent lengths,
  unknown manifest versions, extra files, and data beyond the two tar end
  blocks. Validate every member against the manifest and drain to the
  authenticated final age block and end of input before reporting success.
  The manifest authenticates the inventory for the holder of the credential.
  Sender identity is outside that guarantee.

### Publication, opening, and lifecycle

- Admit a package operation through its normal application command, main-process
  disclosure check, and a native-picker destination grant bound to the sender,
  exact intent, and output type. Plan media and sidecars without changing source
  custody. Stream original bytes through the archive and age writer into an
  exclusive encrypted staging file. Bound sidecar and manifest reads and put
  hard input-byte and decoded-pixel ceilings on Baked's existing whole-image
  processing. Tell users explicitly when a limit requires a smaller selection
  or a different mode. Do not write plaintext media or archive files while
  producing a package. Keep package paths, member names, and credentials out
  of diagnostics. Show actionable file-level failures in the initiating window.
- An export package succeeds as a unit. A failed entry, cancellation, lock, or
  destination revocation before publication discards the entire partial output.
  Publish only after the archive, age stream, and destination write are closed
  successfully. Reuse the durable no-clobber file publication helper. Verify
  the destination directory and volume identity before publishing or removing
  staging. Exclude the source library and backup directories from publication.
  Record operation-owned staging in app startup recovery and reclaim it safely
  on restart. A key file that the user saved successfully before a package
  failure is still their file.
- Provide an application path to verify and extract to a user-selected local
  directory. Open the selected package once and stream its ciphertext to an
  exclusive file in an app-private, operation-owned scratch directory. Record
  the scratch location and its ownership in durable startup recovery before
  copying. Bound the copy by the source length obtained from the open handle
  and reject a short or growing input. Close the writer and use the same
  read-only snapshot for both passes. First verify the whole snapshot without
  writing plaintext files. Only then extract to private, journaled destination
  staging. This ordering keeps an invalid package from leaving partial
  plaintext on disk if the app is interrupted during verification. Changes to
  the source after copying cannot affect either pass. Verification without
  extraction, including Keyring import, needs one bounded pass and creates no
  snapshot or plaintext staging.
- Preflight space for one ciphertext copy on the scratch volume and one
  extraction tree on the destination volume, including their filesystem
  overhead. The ciphertext length bounds the total member bytes before
  verification because the archive is uncompressed. Recheck from the verified
  inventory before extraction. If both stages share a volume, sum their space
  requirements. The existing input remains in place. Report insufficient space
  before starting each stage and stop cleanly if space changes during a write.
  Publish the whole extraction directory only after checks and writes succeed
  and without replacing any existing destination. Clean up both stages on
  cancellation, failure, and restart, with the same ownership and volume
  checks used for publication. Refuse destinations where these guarantees
  cannot be upheld.
  App lock and library switches revoke active operations and wait for cleanup.
  Successful extraction is an explicit plaintext disclosure.
- A recipient can open the archive without Overlook. Document verifying age's
  successful exit before opening the resulting tar and checking the v1
  manifest before extracting. For the generated-key flow the standard age
  client accepts the sealed file directly as an identity and prompts for its
  password. This recovery path uses only the package and its credential.

### Package keys in Keyring

- Put package identities in a dedicated Keyring section. Import through the
  recovery-style key-file picker and require the user to select a package.
  Fully authenticate and validate that package before adding the identity to
  custody. A key file alone, a wrong password, and an unrelated package cannot
  add an entry. Duplicate entries are idempotent by public recipient identity.
- Store the canonical X25519 secret identity string as the input to Electron
  `safeStorage`. Persist only its OS-sealed ciphertext in the profile-scoped
  Keyring. The remembered identity can open packages without the portable
  key-file password. The sealed `.key.age` remains the separate portable copy.
  Disable remembering when OS sealing is unavailable or Electron selects Linux's
  [`basic_text` backend](https://www.electronjs.org/docs/latest/api/safe-storage).
- Allow one-time use of an identity file. Main must enforce Overlook's existing
  content-unlocked admission and a current package-operation authorization
  before calling `safeStorage` to decrypt a remembered identity. Bind that
  authorization to the current lock and library session and recheck both
  before releasing the identity to the active main-owned operation. A lock
  or library switch during an OS read invalidates a late result. Discard
  temporary secret copies after the operation and clear active and cached
  material on lock. Keep package keys out of library envelope resolution,
  backup, sync, provider credentials, and the library recovery hierarchy.
  Keyring deletion removes only this profile's remembered copy and requires
  a confirmation that names the recovery consequence.

### Destination ownership and acceptance

- [#491](https://github.com/true-line/overlook/issues/491) owns the Google Drive
  picker, authorization, upload lifecycle, and live acceptance. #490 supplies
  the finalized encrypted artifact that those operations can consume. No
  backup or offload authorization can authorize publishing a user export.
  Local export and the portable artifact contract are the completion criteria
  for #490. Direct Drive delivery and live Drive acceptance belong to #491.
- Before accepting a release, independently review the format integration,
  archive parser, filesystem authority and threat model. Use synthetic v1
  compatibility fixtures for both credential types, native-entry tests for all
  three payload modes and fresh-profile key recovery, and negative tests for
  missing/wrong credentials, malformed archives, tampering, truncation,
  bounded resources, app lock, cancellation, interrupted publication, and
  restart cleanup. Cover long and UTF-8 pax names and extended sizes, rejected
  key-file headers before KDF work, capacity and cleanup of both extraction
  stages, and lock or switch before and during an OS key read. Compare exact
  Original and preserved sidecar bytes and exercise existing plaintext export
  and disclosure behavior.

## Consequences

- Standard age and tar tooling can open the package without access to the
  source machine, library, or backup provider.
- A completed package is a separate copy. Losing its only credential can
  make it unreadable. Removing a local key cannot revoke previously shared
  credentials or extracted copies.
- Whole-package verification and atomic publication have a disk and latency
  cost. The benefit is that a corrupt, interrupted, or unauthorized operation
  cannot publish files as a successful export or extraction.

## Proposed amendment for #1611: Native hybrid key profile

This proposal extends the accepted decision for [#1611](https://github.com/true-line/overlook/issues/1611).
It requires owner approval before implementation. The accepted password and X25519
profiles remain the compatibility baseline.

### Wire profile and reader limits

Use the [C2SP age v1.1.0 hybrid recipient](https://c2sp.org/age@v1.1.0#the-mlkem768-x25519-ie-x-wing-hybrid-post-quantum-recipient-type)
(ML-KEM-768 + X25519) as one new recipient profile inside binary age v1.
Keep the `age-encryption.org/v1` version line, `.overlook.tar.age` and
`.key.age` suffixes, the V1 PAX payload and manifest, and the existing
streaming and publication rules. The package's single recipient stanza selects
the profile. This design reserves no Overlook-specific wire marker or manifest
version.

| Artifact                            | Package or envelope stanza  | Header budget through MAC and LF | Credential or authenticated plaintext                                             |
| ----------------------------------- | --------------------------- | -------------------------------- | --------------------------------------------------------------------------------- |
| V1 password package                 | `scrypt`, exactly `logN=17` | 1 KiB                            | Package password                                                                  |
| V1 X25519 package                   | `X25519`                    | 1 KiB                            | Matching V1 X25519 identity                                                       |
| Proposed hybrid package             | `mlkem768x25519`            | 2 KiB                            | Matching hybrid identity                                                          |
| Sealed identity file, both profiles | `scrypt`, exactly `logN=17` | 1 KiB                            | One native identity line, at most 128 plaintext bytes including optional final LF |

The proposed package stanza has one canonical unpadded standard Base64
argument encoding 1,120 bytes (1,494 characters), one body line encoding
32 bytes (43 characters), and the normal age header MAC line. The exact
header is 1,627 bytes including its four LFs. The stanza line is 1,512
bytes before LF. The proposed reader may buffer up to 2 KiB to classify a
package, then applies the table's per-profile cap. It must retain the
current legacy admission rules. For the hybrid case, enforce the exact
line count, argument count, lengths and canonical encodings before giving
the original bytes to the age library. The library authenticates the
header and payload. The recipient label used for early routing is
untrusted until then. Keep the rest of the stream intact and bounded,
including when the header, MAC or first payload block spans chunks.

Only the specified single recipient is allowed. Reject additional or
mixed stanzas, including a simultaneous X25519 stanza that would let the
same package open with a legacy key. Reject unsupported version lines
and unknown stanza names as unsupported. Reject truncation, extra
arguments, invalid encodings, and over-budget headers as invalid. Check
the package profile on the selected open handle or extraction snapshot
before opening a sealed identity or releasing a remembered one. For a
recognized profile, a wrong credential type or key profile gets an
explicit mismatch result. An identity of the right profile that fails
authentication follows the existing wrong-key or damaged-file path.
Do not retry as another profile or pass unrecognized input to a
different decryptor. No unsupported or failed open may publish
plaintext or add an entry to Keyring.

Both `.key.age` files use the existing binary age scrypt envelope. Keep
the 4 KiB input file ceiling, 1 KiB header ceiling, exact scrypt work factor
and 128-byte plaintext ceiling. The envelope cannot identify the key
profile. After authenticating and draining the entire key file, accept
one canonical uppercase Bech32 identity with an optional LF. The existing
identity starts with `AGE-SECRET-KEY-1` and is 74 bytes without LF. A
hybrid identity starts with `AGE-SECRET-KEY-PQ-1` and is 77 bytes without
LF. Check the exact format and validate the identity through the library's
public API. Reject a well-framed unknown identity prefix as unsupported
and malformed, multi-line or over-budget plaintext as invalid. A `.key.age`
file containing only that identity plus LF remains directly usable with
the reference CLI's `--identity` option. Keep the existing scope for
Overlook-generated files, including the strict scrypt parameters.

### Library, reference CLI and compatibility

The shipped implementation pins [`age-encryption@0.4.0`](https://www.npmjs.com/package/age-encryption/v/0.4.0).
Its public APIs include `generateHybridIdentity`, `generateX25519Identity`,
`identityToRecipient`, and streaming `Encrypter` and `Decrypter`. Use
explicit generators because the library's generic `generateIdentity`
defaults to hybrid in this version. The 1,959-character hybrid public
recipient is derived in main and passed to the library. This export flow
does not accept arbitrary recipient text or store it in Keyring.

Use the existing [portable package service](../../src/main/export/portable/service.ts)
for selected-photo export, opening and Keyring import. Extend
the [age admission gate](../../src/main/export/portable/age-profile.ts)
and [sealed identity reader](../../src/main/export/portable/identity-file.ts)
at the same main-process boundary. Keep the existing worker boundary
and the exact scrypt parameter checks before KDF work.
The implementation must verify packaging and memory/cancellation behavior
on the pinned Electron runtime through the shipped entry points.

[Official age v1.3.0](https://github.com/FiloSottile/age/releases/tag/v1.3.0)
is the minimum native CLI version for the hybrid profile. It has explicit
`age-keygen -pq`. [Official age v1.4.0](https://github.com/FiloSottile/age/releases/tag/v1.4.0)
defaults to hybrid generation and warns about legacy keys. Pin v1.4.0 for
end-user instructions and hosted acceptance, with v1.3.0 covered as the
minimum. Use the existing v1.4.0 CI asset and SHA-256 pin. The CLI can also
accept age files outside Overlook's bounded subset. Those files remain
outside the Overlook import contract.

| Input and credential                                                         | Shipped V1 app                                | Proposed app                                        | Official reference CLI                                                                        |
| ---------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| V1 password package and correct password                                     | Opens                                         | Opens                                               | Opens on v1.4.0                                                                               |
| V1 X25519 package and matching sealed identity                               | Opens                                         | Opens via one-time or remembered key                | Opens with the sealed file on v1.4.0                                                          |
| Hybrid package and matching sealed identity                                  | Refuses under existing header/identity limits | Opens via one-time or remembered key                | Opens with the sealed file on v1.3.0 and v1.4.0. v1.2.1 refuses without native hybrid support |
| Hybrid package with password or V1 key, or V1 X25519 package with hybrid key | Hybrid package or identity gate refuses       | Reports profile mismatch                            | Cannot decrypt with the supplied credential                                                   |
| Future age version, recipient stanza or authenticated identity prefix        | Refuses under existing strict parser          | Reports unsupported profile within the bounds above | Depends on the CLI version and extension support                                              |

The shipped app can show a generic invalid-key or unsupported/oversized-header
error on a hybrid file. It cannot provide a new diagnosis retroactively. Show
the compatibility requirement before someone creates or shares a hybrid package.

### Keyring and generation policy

Keep every existing package and sealed identity byte-for-byte. Existing Keyring
records stay at their current paths with their current V1 schema and IDs.
There is no bulk migration, key regeneration or re-encryption. The existing
OS-requested reseal may continue in place for the same identity and record
format.

Store hybrid records in a fixed `hybrid/` subdirectory of the portable
Keyring with a strict V2 record and a `mlkem768x25519` profile field. Keep the
existing 8,192-character sealed field and 12 KiB record limits. The V1 app
only enumerates top-level ID-shaped JSON names, so it can still list and open
its V1 entries after a downgrade. The new reader lists both supported record
types. Unsupported record versions in the hybrid directory stay on disk and
out of the selectable list. Reject a request to use or mutate an unsupported
record. Keep the 64-lowercase-hex ID as SHA-256 of the canonical public
recipient in each profile. Deduplicate repeated imports by that ID and fail
closed on conflicting entries for one ID. Check that the released identity
matches the record's profile and recipient ID before using or resealing it.
Save a new key only after authenticating and validating a matching package.
Keep OS-backed sealing, lock and library-session admission, atomic writes,
and deletion of only the selected local record. One-time recovery uses the
sealed file even when OS sealing is unavailable.

The proposed rollout adds read/import capability first and validates upgrades
and downgrades. A separately reviewed writer change can then present a
hybrid generated key as an explicit choice, with a fresh key per package and
the CLI compatibility requirement in the save/share flow. Existing generated
X25519 and password choices keep their behavior. A later default change needs
its own approval. There is no conversion of remembered X25519 keys, automatic
upgrade of existing packages, or fallback to X25519 after a hybrid export
fails. Drive consumes the finalized artifact under #491. A later writer must
bind the selected profile to Drive's intent and retry state so that retry
keeps the original artifact and credential.

### Evidence and implementation acceptance

- **Observed for the proposed wire format.** On Linux x64 with Node
  24.22.3, `age-encryption@0.4.0` streamed a synthetic PAX tar across
  multiple age blocks to a hybrid recipient and sealed its identity with
  a one-stanza scrypt envelope at `logN=17`. The CLI received only the
  package and sealed file in a fresh recipient directory, with a fresh
  home and the passphrase supplied at the TTY. Official Linux x64 age
  v1.3.0 and v1.4.0 both exited successfully when passed
  `age --decrypt --identity identity.key.age --output recovered.tar package.overlook.tar.age`.
  The recovered tar was byte-identical and its manifest member digests
  matched. v1.2.1 refused the same inputs without an output file. The
  v1.3.0 and v1.4.0 release archives were checked against the official
  asset SHA-256 values.
- **Observed in the reverse direction and on V1.** Official v1.3.0
  generated a hybrid key with `age-keygen -pq` and wrote a package
  that the TypeScript library streamed back to the exact tar. The
  shipped `age-profile.ts` also round-tripped synthetic V1 password
  and X25519 inputs and rejected the hybrid header and identity.
  v1.4.0 independently recovered the V1 password file and the V1 package
  using its sealed X25519 file directly. These probes exercised the library,
  shipped age-profile module and CLI. The hybrid app reader, export UI,
  worker lifecycle and Keyring are implementation acceptance work.
- **V1 recovery on upgrade.** Keep immutable app-generated V1 password
  and X25519 fixtures plus their sealed identity and a synthetic V1
  remembered record. Through Settings → Privacy → Encrypted photo
  exports, verify and extract with all three credential paths, import
  and reopen after restart, then downgrade the profile and repeat V1
  recovery. Compare exact artifact bytes before and after and exercise
  deletion, duplicate import, OS-sealing failure, and lock or a library
  switch during a remembered-key read.
- **Hybrid end-to-end and independent recovery.** Extend the
  [selected-photo Electron acceptance](../../tests/e2e/portable-export.spec.ts)
  to export Baked, Original plus sidecars and Original only, through the
  regular export dialog. With a clean app profile, exercise one-time and
  remembered recovery through Settings, including restart. Copy exactly
  the package and its sealed file into a fresh non-Overlook recipient
  environment and run the direct `--identity` command above against
  pinned official v1.4.0 and v1.3.0. Match the archive inventory and
  digests and compare original, Baked and companion output bytes as in
  V1 acceptance. Require successful age exit and full stream
  authentication before accepting recovered output. Reuse the hosted
  V1 regression and confirm Drive sends or retries the same finalized
  ciphertext.
- **Rejection and bounds.** Test the shipped app with hybrid package
  and identity separately, and the new reader with an unknown age
  version, stanza, and authenticated identity prefix. Exercise profile
  mismatch, wrong credential, unrelated package, tampering,
  truncation, over-budget headers and identity files, mixed and extra
  stanzas, and invalid canonical encodings. Split the 1,627-byte
  hybrid header and final age block at stream boundaries and test cap
  edges. Assert that malformed admission inputs cause no library
  decrypt/KDF call for the affected stream, and that no failed
  operation creates a remembered key or publishes plaintext. Verify
  cancellation, lock, restart cleanup and OS-sealing unavailability
  through the app's existing worker and publication paths.
