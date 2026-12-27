# M10: Albums, organization & deletion

**Epic:** [#45](https://github.com/qwts/photos/issues/45) · **Lane:** Lane A — UI (tail)

Lane A tail. User albums (CRUD + sidebar list + add-from-selection picker), the sidebar source filters wired to real queries (Favorites, Recent imports, Offloaded, Local only), and safe deletion: **Move to Trash**, **Restore from Trash**, and **Delete permanently…** with a configurable Off / 7 / 30 / 90-day retention fuse (default 30) and local/cloud outcome reporting.

## Issues

| #                                                 | Title                                                           | Blocked by             |
| ------------------------------------------------- | --------------------------------------------------------------- | ---------------------- |
| [#117](https://github.com/qwts/photos/issues/117) | Albums: CRUD, membership, sidebar list                          | #69, #80               |
| [#118](https://github.com/qwts/photos/issues/118) | Add to album from the selection action pill                     | #117, #78              |
| [#119](https://github.com/qwts/photos/issues/119) | Sidebar source filters wired to real queries                    | #79, #80               |
| [#120](https://github.com/qwts/photos/issues/120) | Soft delete: Trash source + restore                             | #117                   |
| [#121](https://github.com/qwts/photos/issues/121) | Permanent purge with retention                                  | #120, #107             |
| [#122](https://github.com/qwts/photos/issues/122) | E2E: album and delete/restore flows                             | #118, #119, #120, #121 |
| [#282](https://github.com/qwts/photos/issues/282) | Complete album management UI: rename, delete, and remove photos | #117, #118             |
| [#279](https://github.com/qwts/photos/issues/279) | Drag photos to albums and move photos between albums            | #117, #118, #282       |
| [#225](https://github.com/qwts/photos/issues/225) | Reorder ordinary albums by pointer, keyboard, and menu          | #117, #282             |
| [#534](https://github.com/qwts/photos/issues/534) | Trash language and irreversible-action confirmations            | ADR-0023               |
| [#606](https://github.com/qwts/photos/issues/606) | Configurable Trash retention window                             | #534, ADR-0023         |

## Acceptance coverage

| Flow                                                                                                                                                                                                                                                                                                                                                                                                                | Status                                   | Coverage                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Albums CRUD + membership over `album:*` IPC (delete never deletes photos — Clear-vs-Delete; every album edit dirties affected photos for the manifest, ADR-0007); sidebar live: inline create, counts, album-as-source grid filter (`library:page` gains `albumId`)                                                                                                                                                 | ✅ #117 (PR #216)                        | `tests/e2e/albums.spec.ts` + `tests/db/library-db.test.ts` — ledger id `m10-albums-crud`                                                                          |
| Add to album from the pill: picker popover (live counts, inline create, focus moves in on open), whole-selection add, exact-count toast ("Added 12 photos to Big Sur")                                                                                                                                                                                                                                              | ✅ #118 (PR #219)                        | e2e + `SelectionPill.stories.tsx` — ledger id `m10-add-to-album`                                                                                                  |
| Source truth: `counts()` shares `page()`'s where-clauses (drift impossible by construction); property suite — every source count === keyset page-walk total, chips AND, 'Local only' = ledger-local, deleted rows invisible outside trash                                                                                                                                                                           | ✅ #119 (PR #217)                        | `tests/db/source-truth.test.ts`                                                                                                                                   |
| Soft delete: pill + lightbox routes use Move to Trash; Trash shows the active Off / 7 / 30 / 90-day policy and per-item countdown; Restore from Trash preserves favorite/EXIF/ledger status and re-dirties; deleting a SYNCED row owes + quietly pushes a fresh manifest generation (restore-from-backup can never resurrect)                                                                                       | ✅ #120 + #534 + #606                    | `tests/e2e/trash.spec.ts` + `tests/db/soft-delete.test.ts` — ledger id `m10-soft-delete-restore`                                                                  |
| Delete permanently: exact-count Tier D ceremony, direct/stale-renderer IPC authorization, explicit local/cloud/recovery-snapshot effects, DB row → local blobs → remote last with retries; failures audited as repairable ORPHAN-REMOTE; shared-hash blobs survive; library-scoped retention sweep uses Off / 7 / 30 / 90 days (default 30) at library open                                                         | ✅ #121 + #534 + #606                    | e2e + Storybook + `tests/library/purge-service.test.ts` + `tests/library/trash-contract.test.ts` + `tests/ipc/registry.test.ts` — ledger id `m10-purge-retention` |
| Acceptance flows (album create/add/filter; delete → trash → restore; purge with confirm + remote deletion)                                                                                                                                                                                                                                                                                                          | ✅ #122 (delivered in-spec with each PR) | `albums.spec.ts` + `trash.spec.ts`                                                                                                                                |
| Complete album management UI: accessible sidebar rename/delete actions in expanded and collapsed layouts; keyboard and context-menu operation; safe album-only deletion; active-album fallback; selection removal from the current album; immediate counts, results, selection, backup-pending state, and exact-count toasts                                                                                        | ✅ #282 (PR #347)                        | `tests/e2e/albums.spec.ts` + `AlbumManagement.stories.tsx` — ledger id `m10-album-management-ui`                                                                  |
| Drag photos from virtualized grid or list rows to expanded or collapsed album targets; an unselected photo carries itself and a selected photo carries the full selection; album-to-album drops require an explicit Add or Move choice; Move inserts target membership before removing source membership; duplicate and same-album drops are visible no-ops; membership changes never rehydrate offloaded originals | ✅ #279 (PR #350)                        | `tests/e2e/album-drag-drop.spec.ts` + `Sidebar.stories.tsx` + payload/repository unit tests — ledger id `m10-album-photo-drag-drop`                               |
| Reorder ordinary albums from an expanded-rail handle, keyboard grab model, Option+Up/Down, or shared menu commands; collapsed mode retains menu commands; order persists atomically, refreshes the manifest for empty albums, and is undoable without changing active source, selection, membership, photo drops, or protected albums                                                                               | ✅ #225 (PR #674)                        | `tests/e2e/album-reorder.spec.ts` + `Sidebar.stories.tsx` + persistence/history/payload unit tests — ledger id `m10-album-reorder`                                |

Recorded decisions: album creation is an inline name row under the sidebar `+`; rename/delete use an accessible per-album action menu with keyboard and context-menu access; deleting an album never deletes its photos or blobs; the active album falls back to All Photos after deletion; the active-album selection action removes membership only; ordinary album ordering uses a dedicated handle and shared commands while the row remains the photo-drop target; photo drops from an album always ask Add or Move, and Move is target-first so failure leaves the source intact; Trash retention is library-scoped with Off / 7 / 30 / 90-day choices and a 30-day default; purge order is DB-first/remote-last so the local state never lies; destructive vocabulary and authorization follow ADR-0023's shared registry.

## Creation failure recovery (#1180)

`App/Sidebar failures / CreateRetry` exercises the name editor with a rejected
creation request. The error explains how to retry; the name and focus remain.
Repeated Enter while pending must issue only one request. Clicking elsewhere
retains a nonempty name, and **New album** refocuses that editor. Retrying with
Enter closes it and restores the opener after success. Escape cancels entry
when no request is pending. Existing Electron album flows cover successful
real creation; the story covers rejection and retry deterministically.

After a failed inline album creation, retry with Enter. On success the name
field disappears, the New album button becomes enabled, and focus returns to
that button after the UI commit. If the user moved focus away while creation
was pending, completion must preserve that focus instead.
`App/Sidebar failures / CreatePreservesMovedFocus` covers the latter case.

## Definition of done

See the epic issue [#45](https://github.com/qwts/photos/issues/45) — the epic body is canonical; this page is the planning index entry.

## Album recommendations

Inspect a photo to see a reason and an **Add** action when local tags or capture
metadata support a match. Use **Add to album → Review album suggestions…** on a
selection to confirm groups by destination and uncheck individual photos. A
confirmation adds memberships and preserves existing memberships. The in-app
Undo action targets that exact addition and refuses it if a newer command is on
top of the history stack. Edit → Undo and Redo still follow normal history order.
Undoing a suggested addition hides that pair for the active library session.

Recommendations use the active library’s visible, writable ordinary albums.
Protected, hidden-only, trashed and unavailable-key photos are excluded. The
ranker can abstain and the Inspector has no empty recommendation section. A
dismissal is stored in the encrypted library database on this device and can
be undone. Metadata lookup and ranking work offline with semantic search disabled.
The existing membership backup rules apply after an explicit Add.
