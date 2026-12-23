# M07: Export

**Epic:** [#42](https://github.com/qwts/photos/issues/42) · **Lane:** Lane B — Core

Lane B. Export writes openable files by default. Switch **Decrypt originals** off for a selected-photo folder export to write a portable encrypted package. The dialog keeps the same payload, edit-loss, disclosure, and destination review. Entry points are the multi-select action pill and the lightbox export icon.

## Issues

| #                                                 | Title                                                       | Blocked by         |
| ------------------------------------------------- | ----------------------------------------------------------- | ------------------ |
| [#97](https://github.com/qwts/photos/issues/97)   | Export engine: decrypt + write originals with progress      | #67, #70           |
| [#98](https://github.com/qwts/photos/issues/98)   | JPEG transcode export path                                  | #97, #86           |
| [#99](https://github.com/qwts/photos/issues/99)   | ExportDialog: format, decrypt switch, destination, progress | #97, #59, #60, #61 |
| [#100](https://github.com/qwts/photos/issues/100) | Export entry points: selection action pill + lightbox       | #99, #78, #92      |
| [#101](https://github.com/qwts/photos/issues/101) | E2E: select → export → decrypted files on disk              | #100               |

## Acceptance coverage

| Flow                                                                                                                                         | Status            | Coverage                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| Export engine: stream-decrypt to destination, collision suffixes, statfs preflight, partial cleanup, serialized runs, cancel-keeps-completed | ✅ #97 (PR #194)  | `tests/export/export-engine.test.ts` (real store, byte-identical)                                                   |
| JPEG transcode (q90, EXIF stripped per ADR-0006, all RAW kinds via preview policy)                                                           | ✅ #98 (PR #195)  | `tests/export/export-engine.test.ts`                                                                                |
| ExportDialog protection controls, progress and cancellation                                                                                  | #99, #490         | `ExportDialog.stories.tsx` and `tests/e2e/export-flow.spec.ts`                                                      |
| Entry points: pill + lightbox with exact counts, selection preserved                                                                         | ✅ #100 (PR #198) | `tests/e2e/export-entry.spec.ts` — ledger id `m07-export-entry-points`                                              |
| Acceptance: select→export→files on disk (sha256-vs-contentHash byte fidelity) + full-circle RAF import → JPEG export                         | ✅ #101 (PR #199) | `tests/e2e/export-flow.spec.ts`                                                                                     |
| Offloaded export reads verified encrypted temporary custody and releases it without silently changing the ledger to synced                   | ✅ #306           | `tests/export/export-engine.test.ts` + `tests/e2e/offload-ui.spec.ts` — ledger id `m08-ephemeral-offloaded-viewing` |
| Export All Unencrypted resolves every ordinary, non-trashed library photo in main, retains original formats, and reports individual failures | 🚧 #885           | `tests/db/library-db.test.ts` + `tests/export/export-runtime.test.ts` + `ExportDialog.stories.tsx`                  |
| Every filesystem export consumes one short-lived, sender- and exact-request-bound destination grant issued by the native folder picker       | ✅ #992           | `tests/export/export-destination-authority.test.ts` + `tests/tooling/export-destination-authority.test.ts`          |

JPEG transcode defaults to quality 90 and strips source EXIF/GPS. Main requires a one-use native-picker grant for selected, all, moodboard, and protected-album filesystem exports. Changing the request requires reselection.

Portable encrypted photo exports ([#490](https://github.com/true-line/overlook/issues/490))
are governed by [ADR-0039](../adr/ADR-0039-Portable-Encrypted-Photo-Exports.md).
See [portable export acceptance and recovery](../acceptance/Acceptance-Test-Portable-Encrypted-Export.md)
for package credentials, recovery with standard age tools, and Keyring import.

Google Drive is a selected-photo destination with its own authorization and
folder selection. An interrupted upload can be retried with the same selection,
options, account, and folder. See [Drive export acceptance](../acceptance/Acceptance-Test-Google-Drive-Export.md)
for the restart, private and shared destinations, and portable cases.

## Definition of done

Active cancellation and late-completion evidence:
[Export cancellation acceptance](../acceptance/Acceptance-Test-Export-Cancellation.md) (#1217).

See the epic issue [#42](https://github.com/qwts/photos/issues/42) — the epic body is canonical; this page is the planning index entry.
