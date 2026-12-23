# ADR-0039: Portable Encrypted Photo Exports

## Status

Proposed for [#490](https://github.com/true-line/overlook/issues/490).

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

## Proposed decision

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
  header defined by age. Overlook v1 reads only the supported profile. Bound
  the header and reject other stanzas or work factors before launching password
  work. Serialize KDF work outside the renderer and keep credentials out of
  command arguments, logs, events, settings, and crash diagnostics.
- Generated-key mode mints a fresh age X25519 identity per package and encrypts
  the package to its public recipient. Reuse the recovery-key-style password
  confirmation, native save picker, cancellation, and successful read-back
  before publishing the package. The separate `.key.age` file uses age's
  [passphrase-encrypted identity file](https://github.com/FiloSottile/age/blob/main/doc/age.1.ronn)
  convention and contains exactly one standard identity. Save only the sealed
  file. The product explains that recipients need both the identity file and
  its password and that they can be shared separately from the package.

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
- Use flat ordinary files only. Reject unexpected, duplicate, or non-portable
  names, links, device/sparse entries, inconsistent lengths, unknown manifest
  versions, extra files, and trailing data. Validate every member against the
  manifest and drain to the authenticated final age block and end of input
  before reporting success. The manifest is an authenticated inventory for the
  holder of the credential. It does not assert the sender's identity.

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
  directory. Verify the whole package before making any file available. Use
  an immutable, encrypted input snapshot for validation and extraction so the
  user-selected file can change without invalidating an earlier check. During
  extraction, keep produced files in private, journaled destination staging
  until every check and write has succeeded, then publish the whole directory
  without overwriting an existing destination. Clean up staging on cancellation,
  failure, and restart. Refuse destinations where these guarantees cannot be
  upheld. App lock and library switches revoke active operations and wait for
  cleanup. Successful extraction is an explicit plaintext disclosure.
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
- Keep remembered identities in OS-backed, profile-scoped sealed storage.
  Disable remembering when OS sealing is unavailable or Electron selects Linux's
  [`basic_text` backend](https://www.electronjs.org/docs/latest/api/safe-storage).
  Allow one-time use of an identity file. Release an identity only to the
  active package operation, discard temporary secret copies when work ends,
  and clear active and cached material on lock. Keep package keys out of
  library envelope resolution, backup, sync, provider credentials, and the
  library recovery hierarchy. A saved `.key.age` file is the portable copy.
  Keyring deletion removes only this profile's remembered copy and requires a
  confirmation that names the recovery consequence.

### Destination ownership and acceptance

- [#491](https://github.com/true-line/overlook/issues/491) owns the Google Drive
  picker, authorization, upload lifecycle, and live acceptance. #490 supplies
  the finalized encrypted artifact that those operations can consume. No
  backup or offload authorization can authorize publishing a user export.
  The proposed scope split assigns #490's direct Drive requirement to #491
  and requires owner acceptance before treating local export plus the artifact
  contract as the completion criteria for #490.
- Before accepting a release, independently review the format integration,
  archive parser, filesystem authority and threat model. Use synthetic v1
  compatibility fixtures for both credential types, native-entry tests for all
  three payload modes and fresh-profile key recovery, and negative tests for
  missing/wrong credentials, malformed archives, tampering, truncation,
  bounded resources, app lock, cancellation, interrupted publication, and
  restart cleanup. Compare exact Original and preserved sidecar bytes and
  exercise existing plaintext export and disclosure behavior.

## Consequences

- Standard age and tar tooling can open the package without access to the
  source machine, library, or backup provider.
- A completed package is a separate copy. Losing its only credential can
  make it unreadable. Removing a local key cannot revoke previously shared
  credentials or extracted copies.
- Whole-package verification and atomic publication have a disk and latency
  cost. The benefit is that a corrupt, interrupted, or unauthorized operation
  cannot publish files as a successful export or extraction.
