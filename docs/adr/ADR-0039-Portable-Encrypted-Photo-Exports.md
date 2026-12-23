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
