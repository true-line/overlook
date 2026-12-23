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

Use a private working directory and a current [age client](https://github.com/FiloSottile/age).
The command prompts interactively for the package password or the saved identity
file's password. Wait for a successful exit before opening the tar.
The automated recipient check uses the official Linux amd64 age 1.4.0 client.
Its key generator defaults to hybrid identities. The saved Overlook v1 identity
uses the X25519 profile specified in ADR-0039 and opens directly in that client.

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

## Failure and lifecycle cases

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
