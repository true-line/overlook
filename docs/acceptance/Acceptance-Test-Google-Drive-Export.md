# Acceptance test · Direct export to Google Drive

[Issue #491](https://github.com/true-line/overlook/issues/491) uses the selected-photo export command. ADR-0031 governs Baked, Original + XMP, and Original only. ADR-0039 governs portable packages and key files. A Drive upload always creates a binary file. Destination permissions and link-sharing settings stay under Google Drive control.

## Configuration

Use a Google Cloud project dedicated to export with the Drive and Google Picker APIs enabled, a Desktop OAuth client, and the `drive.file` scope. Set the public `GOOGLE_DRIVE_EXPORT_CLIENT_ID` build secret and, if the issued Desktop credential requires it, `GOOGLE_DRIVE_EXPORT_CLIENT_SECRET`. An unpackaged build reads the corresponding `OVERLOOK_GOOGLE_DRIVE_EXPORT_…` inputs. The backup/offload OAuth client remains separate. Production export requires OS-backed credential sealing.

The Picker runs in the system browser. Select one writable folder and return to Overlook. A read-only folder, unsupported selection, canceled sign-in, or stale intent leaves the export dialog without a usable grant. The user sees the Drive account and selected folder. Overlook applies shared disclosure review to all Drive exports.

## Operation and recovery

- Overlook stages payloads in private profile storage as encrypted files. One pending batch is kept per library. A new batch under different options or account waits until the pending export is resumed or discarded. A finalized age package and any separate identity file still follow ADR-0039.
- Uploaded files have generated Drive IDs. Every ID is journaled before resumable creation can publish it. The upload trusts server-acknowledged offsets. When a creation conflicts on retry, the app verifies the expected ID, parent, operation marker, size, and SHA-256 before counting the file. Name matches never count as verification. [Google Drive create guide](https://developers.google.com/workspace/drive/api/guides/create-file) · [Resumable upload guide](https://developers.google.com/workspace/drive/api/guides/manage-uploads)
- Name preflight covers files visible under Google's per-file scope. Drive permits duplicate names. Existing files are left in place. Personal storage quota is advisory, and shared drives use their organization's storage pool. Quota, shared-drive item limits, account expiry, folder permissions, and connectivity are separate outcomes. [Drive file metadata](https://developers.google.com/workspace/drive/api/reference/rest/v3/files) · [Shared-drive storage](https://developers.google.com/workspace/drive/api/guides/about-shareddrives) · [Drive errors](https://developers.google.com/workspace/drive/api/guides/handle-errors)
- Retry through Export with the same selection, options, account, and folder. This works after a process restart. The pending batch checks current disclosure and library state. Cancel stops the active upload and keeps verified completed files. A final request interrupted before acknowledgement is retried with the same ID. Successful results stay recoverable until the user acknowledges them with Done. Resume encrypted package reuses the finalized artifact and its original password or key file. A new password is used only after discarding the pending artifact and starting a new export. Discard removes local retry data and keeps files already published in Drive.

## Automated acceptance

The hosted Electron case invokes the selection pill, picks a mocked writable shared folder, and exports a synthetic original. The server commits the binary and drops the final response. Restart with the same profile, expire the old session, retry creation with the stored ID, return a 409, and verify the exact file by ID before the success toast. Assert only one Drive object and matching original bytes. The provider tests also verify wrong-checksum rejection, bounded checksum fallback read-back, and preserved upload identity through expired authorization and reauthorization.

## Owner-only live acceptance

Obtain explicit consent before using a real account. Use an isolated account, small synthetic photos, and dedicated private, writable shared, and read-only test folders created for this run. Run on a packaged Electron build and record its head, platform, OAuth audience mode, and outcomes. Google's External Testing mode normally expires authorizations after seven days. [OAuth audience configuration](https://support.google.com/cloud/answer/15549945)

1. Select photos through the grid and lightbox. Choose Google Drive and use the system browser to select the existing private test folder. Check that the callback returns to the initiating selection and the account and folder are correct. Cancel a second picker. Change the export intent while a third is open and confirm that its late result cannot authorize upload.
2. Export an Original only fixture, a Baked derivative, and an Original + XMP fixture. Download independently and compare hashes or inspect the expected rendered edit and sidecars. Confirm the original folder ACL and pre-existing same-name files are unchanged.
3. Export a password-protected package and a generated-key package to an existing writable shared folder and, when available, a Workspace shared drive. Recover with official age and tar. Check that the key file is only at the explicitly chosen local path and the recipient can open the package using that file and its password.
4. Pick the read-only folder. Confirm the app reports the reason and sends no payload. Disconnect the network, cancel an in-progress multi-file upload, and reauthorize the same account after invalidating the export grant. Verify completed versus pending results and unchanged file identity on retry.
5. Verify local folder export still runs through the same dialog. With consent, delete only the known test objects created by the live run.
