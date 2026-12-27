# Acceptance Test: Portable Encrypted Export

[#490](https://github.com/true-line/overlook/issues/490) and
[ADR-0039](../adr/ADR-0039-Portable-Encrypted-Photo-Exports.md) define local
export, package verification, extraction, and portable key custody. Direct
Google Drive delivery is tracked in [#491](https://github.com/true-line/overlook/issues/491).

## Export and recover

1. Open a test library containing synthetic photos. Rotate one photo and save
   the edit. Open Export from the selection action or lightbox.
2. Choose a payload mode and keep the review and disclosure choices you would
   use for a plain export. Switch **Decrypt originals** off and choose
   **Password**. Enter and confirm a password. A weak password or a mismatch
   keeps Export unavailable. Choose a local folder and export.
3. Repeat using **Generated key**. Choose a separate save location for the
   password-protected `.key.age` file when prompted. Keep both that file and
   its password so you can recover the package on another device.
   Repeat with **Hybrid key** for Baked, Original plus XMP, and Original only.
   Follow the compatibility message and save each key separately. Confirm
   that the key from one hybrid package cannot open another package.
4. In a fresh profile, open **Settings → Privacy → Encrypted photo exports**.
   Choose **Open encrypted export…** to verify or extract with a package
   password or key file. To remember a generated key, choose **Import package
   key…** and supply both the key file and a matching package. A remembered
   key in the list can open the package without entering the key-file
   password again.
5. Compare the recovered files. Original only retains the imported bytes.
   Original plus XMP retains the original and the exported sidecars, including
   the XMP instructions Overlook can represent. Baked contains the rendered
   JPEG for the chosen edit and quality settings. Overlook's edit-loss report
   describes which instructions the chosen mode can carry.

## Recover without Overlook

Use a private working directory and the official [age v1.4.0 client](https://github.com/FiloSottile/age/releases/tag/v1.4.0),
which is pinned for automated Linux amd64 recipient acceptance. The command
prompts for the package password or the saved identity file's password.
Wait for a successful exit before opening the tar. The shipped Overlook V1
sealed identity contains an X25519 key and opens directly in that client.

[The hybrid profile](../adr/ADR-0039-Portable-Encrypted-Photo-Exports.md#proposed-amendment-for-1611-native-hybrid-key-profile)
requires official age v1.3.0 or later. Use the same direct `--identity`
command for a hybrid package and its sealed identity. Use official age v1.3.0
and v1.4.0 for the writer acceptance checks. **Generated key** continues to
create X25519 identities. **Hybrid key** creates a fresh hybrid identity for
each package. Settings → Privacy → Encrypted photo exports accepts both.

```sh
age --decrypt --output photos.tar 'Overlook export.overlook.tar.age'
age --decrypt --identity 'Overlook export.key.age' --output keyed.tar 'Overlook export.overlook.tar.age'
```

List the archive with `tar -tf photos.tar` and read its manifest with
`tar -xOf photos.tar manifest.json`. The archive should contain ordinary files
under `files/` and the v1 manifest. Check the inventory, file lengths, and
SHA-256 values before extracting into a new private directory. The manifest
describes associations and export compatibility. It cannot attest to the
sender's identity. XMP instructions can appear differently across editors.

## Hybrid writer verification

The hybrid writer test recovers all three modes through both official
CLI versions and checks one-time and remembered extraction after restart.
The [Drive acceptance](./Acceptance-Test-Google-Drive-Export.md) checks that
retry preserves the original hybrid package, persisted file ID, and key file.

## Hybrid writer release review

Keep the writer PR in draft until a reader-only release is published and
the independent security assessment clears the exact writer head. Record
the published reader tag and verify that it contains the reader and
excludes the writer before marking the writer PR ready.

Record an independent security assessment of the pinned
`age-encryption@0.4.0` and `@noble/post-quantum@0.8.1` versions and their
Overlook integration before release, as required by ADR-0039. The record
should identify the reviewer, release candidate commit, dependency versions
and integrity pins, and disposition of findings. Cover the public API and
runtime boundaries, key generation and custody, authenticated parsing,
worker isolation, and retry behavior. Include the shared Keyring custody
fix from [#1622](https://github.com/true-line/overlook/pull/1622) and the
same-account packaged recovery checks. Account for the dependency maintainers’
stated audit and JavaScript constant-time limitations. Keep the assessment
separate from ordinary code-review and interoperability receipts.

## Failure and lifecycle cases

For hybrid reader acceptance, use the frozen fixture under
`tests/fixtures/portable-export/hybrid.json`. Official age v1.3.0
generated the hybrid identity and encrypted the package. The published
TypeScript age library sealed the single identity line at scrypt
`logN=17`. The fixture records the artifact and archive digests.

1. In a fresh profile, use **Open encrypted export…** with the sealed
   key file and extract to an empty folder. Compare the recovered member
   bytes to the fixture. Import the key against that package and verify
   again after restarting the app.
2. Remember a V1 X25519 key on the same profile. Launch the V1 baseline
   and verify and forget the V1 entry. Reopen the profile in a compatible
   app, compare the hybrid record with its pre-downgrade bytes, and
   verify with the remembered hybrid key. Forget it and verify again
   with the sealed identity file. A compatible app is required to list
   and forget hybrid keys on this profile.
3. Open and import using an unsupported header, a key from the other
   profile, or a wrong passphrase. Check for the corresponding unsupported,
   mismatch or verification result, and confirm that no entry or extraction
   was created by the failed operation.
4. Import the same key again while the OS can still unlock its saved record.
   Confirm that Keyring reports the key available and the record stays intact.
   Repeat after a synthetic portable key-store reset and check the unlock
   and retry guidance. Then simulate a record that unseals to a different
   identity and check that the recovery message identifies the same key
   fingerprint shown in the Keyring. Neither failed import nor failed
   remembered extraction replaces the record or publishes files.
   Verify with the saved key file and password, confirm **Forget…** for the
   unusable record, and re-import. Repeat for both identity profiles.

- Verify with a wrong password, unrelated key file, corrupted package, and
  truncated package. Each operation fails without publishing an extraction.
- Cancel an export while it is writing. Restart after interrupting a staged
  operation and confirm that its partial output is reclaimed and previously
  existing files are untouched. Repeat while extracting to verify that both
  temporary locations are reclaimed.
- Lock or switch libraries while a package is open through Keyring. Verify
  that the work retires and cannot deliver a late key or publish an incomplete
  operation. Unlock again and confirm that a remembered key works.
- Check a destination without sufficient free space or atomic publication
  support. The app reports the destination error and preserves existing files.
- Export originals in plain mode, by the selection action and with
  Export All Unencrypted. The files remain byte-identical and openable.

Hosted Electron coverage exercises synthetic selected-photo exports, all three
payload modes, recovery with an independently pinned reference age client,
and fresh-profile Keyring import and extraction. The package unit suite covers
archive bounds, cryptographic failure, stage ownership, and OS-read revocation.
The checked-in v1 fixtures retain small synthetic packages for both credential
types so future readers are checked against their existing bytes.

## Packaged native custody evidence

Dispatch the **Package** workflow with **portable_custody_probe** on the
candidate branch. Record its exact head and the per-platform job links in
[#1620](https://github.com/true-line/overlook/issues/1620). The probe builds
disposable application directories without release signing credentials or
publication. It is compiled out of standard builds. Hosted macOS uses a
temporary Keychain. Hosted Windows uses native Electron safe storage under
the runner account. Both use isolated temporary profiles and the frozen
synthetic portable fixtures.

The packaged probe remembers and re-imports both profiles, then starts a
new process. Cancel an extraction after the real OS unseal returns and
check that the key record stays intact and no files or snapshot remain.
Cancel a real worker operation at its first decrypted output, then extract
using the remembered key and compare the recovered bytes. Record elapsed
time and sampled additional process RSS for each operation. The fixture
budgets are 45 seconds and 384 MiB above that operation's starting RSS.
These measurements apply to the scoped fixtures on the identified runtime.

The Windows runner can start the exact packaged archive with pinned
Electron if the branded executable stalls before its entry point. This
exercises native DPAPI against the packaged code. Record branded executable
coverage separately. The probe does not qualify an installed, signed build
or a provisioning profile.
