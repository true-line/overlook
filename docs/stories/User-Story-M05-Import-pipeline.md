# M05: Import pipeline

**Epic:** [#40](https://github.com/qwts/photos/issues/40) · **Lane:** Lane B — Core

Lane B. Real import from an SD card or folder: volume detection with new-vs-total counting, EXIF extraction, thumbnail generation (RAW via embedded preview for v1), copy-or-move semantics (**Move deletes from source only after verified import** — the design shows an inline amber warning), encrypt-on-import (always on), all with the per-stage progress the ImportDialog renders (copy+encrypt bar, thumbnails bar, mono `n / total` counts).

The Import dialog shows activity while discovering local files and shows how
many candidates it has checked for duplicates once discovery supplies a total.
Starting a local or Google Drive import rechecks the files before opening the
journal. Copy and thumbnail counts then use the fresh import total. Finalizing
starts before journal and staging cleanup and stays visible until the result
is ready, even when the recheck finds no new files. Cancel targets the current
batch, including while it is queued, and reports cancellation even if the
scanner checked zero files.

## Issues

| #                                                 | Title                                                                       | Blocked by              |
| ------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------- |
| [#83](https://github.com/qwts/photos/issues/83)   | ADR-0006: media processing — thumbnails, EXIF, RAW policy, native modules   | —                       |
| [#84](https://github.com/qwts/photos/issues/84)   | Volume/folder detection with new-vs-total counting                          | #83, #49                |
| [#85](https://github.com/qwts/photos/issues/85)   | EXIF/metadata extraction module                                             | #83                     |
| [#86](https://github.com/qwts/photos/issues/86)   | Thumbnail generation worker with RAW embedded-preview fallback              | #83, #67, #70           |
| [#87](https://github.com/qwts/photos/issues/87)   | Import engine: copy/move + encrypt + record, crash-safe, per-stage progress | #84, #85, #86, #69      |
| [#88](https://github.com/qwts/photos/issues/88)   | ImportDialog: options → running (dual progress) → done                      | #87, #59, #60, #61, #62 |
| [#89](https://github.com/qwts/photos/issues/89)   | Recent-imports source + import completion toast                             | #87                     |
| [#90](https://github.com/qwts/photos/issues/90)   | E2E: fixture SD-card import end-to-end                                      | #88, #89, #76           |
| [#500](https://github.com/qwts/photos/issues/500) | Repair missing dimensions and orientation for every decodable format        | #85, #86, #87           |
| [#489](https://github.com/qwts/photos/issues/489) | Allow verified Move for local-folder and dropped-file imports               | #87, #237               |

## Acceptance coverage

| Flow                                                                                                                                       | Status           | Coverage                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Source discovery + scan (volumes, allowlist, SHA-256 dedupe, progressive counts)                                                           | ✅ #84 (PR #174) | `tests/import/source-scanner.test.ts`                                                                                               |
| EXIF extraction (never-fabricate, RAF embedded preview, floating wall-clock takenAt)                                                       | ✅ #85 (PR #176) | `tests/import/exif.test.ts`                                                                                                         |
| Thumbnail worker pool (sharp WebP derivatives, metadata stripped, crash-safe, encrypted at rest)                                           | ✅ #86 (PR #182) | `tests/import/thumbnail-pool.test.ts`                                                                                               |
| Import engine (journal resume, per-file Move verify-then-delete, dual progress, serialization)                                             | ✅ #87 (PR #183) | `tests/import/import-engine*.test.ts` (kill-test matrix + real-store integration w/ orphan scan)                                    |
| ImportDialog options/running/done, verbatim copy + Move warning                                                                            | ✅ #88 (PR #184) | `ImportDialog.stories.tsx` play tests + `tests/e2e/import-flow.spec.ts` — ledger id `m05-import-dialog`                             |
| Completion toast (exact counts, Show action, 4s dismiss) + Recent imports jump                                                             | ✅ #89 (PR #185) | `tests/library/app-state.test.ts` + `tests/e2e/import-flow.spec.ts` — ledger id `m05-recent-imports-toast`                          |
| Full path in CI: fixture card in → encrypted library out (no-plaintext scan, Move source emptied post-verification, Cancel semantics)      | ✅ #90 (PR #186) | `tests/e2e/import-flow.spec.ts`                                                                                                     |
| Folder/drop Move: fresh consent, exact moved/retained counts, package/symlink exclusion, active-library refusal, verified per-file cleanup | ✅ #489          | `tests/import/import-engine.test.ts`, `tests/import/import-service.test.ts`, `tests/import/source-scanner.test.ts`, Storybook + E2E |
| Format-neutral dimensions: orientation-normalized metadata, authoritative decoder values, one-time legacy repair, and mismatch diagnostic  | ✅ #500          | `tests/import/exif.test.ts`, `tests/import/thumbnail-pool.test.ts`, `tests/db/library-db.test.ts`, `tests/e2e/export-flow.spec.ts`  |

Notable: the #90 E2E caught a real fresh-profile bug (photos.key_id FK row only written by the dev seed) — fixed in library bootstrap.

## Definition of done

See the epic issue [#40](https://github.com/qwts/photos/issues/40) — the epic body is canonical; this page is the planning index entry.

## Import media labels (#1539)

The source card lists only formats present among new files (including PNG,
Video and Audio); zero RAW/JPG buckets must not masquerade as another format.
Photo/video/audio counts in the import button and completion messages reflect
that inventory. Completion uses successful imported outcomes, independently of
preview totals, duplicates, failures, and cancellation. Byte-confirmed kinds
win over suffix hints for every candidate; classification reuses the bounded
header retained during the required hash read. Resumed results retain the committed kind
even if source bytes change before a retry, including older journals. Recovery
recognizes a committed row before fallible source reads or cancellation when the
insert preceded its journal checkpoint; remaining Move cleanup still requires
verified custody. Move
retains its verified-custody counts.

Acceptance:

1. Import one PNG: the source card says `1 PNG`; the action says `Import 1 photo`.
2. Import one MP4: the action says `Import 1 video`; the completed modal and
   post-close toast report one video, never one photo.
3. Select a PNG and MP4: list both formats and one photo plus one video. If a
   recheck finds a duplicate or a file fails/cancels, count only successfully
   imported kinds in the result; keep failure/cancellation/retained counts.
4. Repeat with folder, drop, and Google Drive sources. Apple Photos uses the
   selected assets' media types, then the shared engine's successful result.
   Check singular/plural copy and the completion announcement, including successful
   media and all failure/cancellation counts in a partial result. Move still
   requires explicit consent and verified custody before source deletion.

Automated evidence: `tests/import/source-scanner.test.ts`,
`tests/import/import-engine.test.ts`, `tests/dom/import-progress.test.tsx`, and
hosted `tests/e2e/video-media.spec.ts` / `video-playback.spec.ts`. The existing
import-flow and PhotoKit E2E paths retain ordinary image and Move coverage.
