# M08: Backup & offload engine (provider abstraction, mock-first)

**Epic:** [#43](https://github.com/qwts/photos/issues/43) · **Lane:** Lane B — Core (tail)

Lane B tail — the biggest domain epic. Verified encrypted backup with per-photo sync states (local/syncing/synced/offloaded/error), the **pendingCount dirtiness ledger** (any library edit increments; a completed backup clears; toolbar backup button disabled at zero — "All photos backed up"), offload (evict local original only after verified upload; on-demand rehydrate), bandwidth throttle, Wi-Fi-only gate, auto-backup-on-import.

When a library opens with eligible photos still pending from an earlier session, Overlook schedules a backup if automatic backup is enabled. The existing provider and network gates apply. The pending ledger survives a stopped run even after the import journal has been cleared.

## Issues

| #                                                 | Title                                                                     | Blocked by          |
| ------------------------------------------------- | ------------------------------------------------------------------------- | ------------------- |
| [#102](https://github.com/qwts/photos/issues/102) | ADR-0007: backup format, remote layout, offload semantics, interop stance | #65                 |
| [#103](https://github.com/qwts/photos/issues/103) | Storage-provider interface + local mock provider (CI target)              | #102                |
| [#104](https://github.com/qwts/photos/issues/104) | Sync ledger + per-photo status machine + pendingCount semantics           | #102, #69           |
| [#105](https://github.com/qwts/photos/issues/105) | Backup engine: queue, retries, throttle, Wi-Fi gate, auto-backup          | #103, #104, #111    |
| [#106](https://github.com/qwts/photos/issues/106) | Upload verification + error surfacing                                     | #105                |
| [#107](https://github.com/qwts/photos/issues/107) | Offload: evict verified originals, rehydrate on demand                    | #106                |
| [#108](https://github.com/qwts/photos/issues/108) | Backup UI wiring: toolbar, status bar, glyphs, sidebar card               | #105, #79, #80, #81 |
| [#109](https://github.com/qwts/photos/issues/109) | pCloud live provider: OAuth loopback + API client (needs credentials)     | #103                |
| [#110](https://github.com/qwts/photos/issues/110) | E2E: backup, verify, offload, rehydrate against the mock provider         | #107, #108          |
| [#281](https://github.com/qwts/photos/issues/281) | Manual offload controls and verified selected/all restore workflow        | #107, #280          |
| [#302](https://github.com/qwts/photos/issues/302) | Bounded integrity scrub repairs remote damage and recovery metadata       | #291                |
| [#306](https://github.com/qwts/photos/issues/306) | Ephemeral viewing/export custody and explicit Keep downloaded policy      | #281, #302          |
| [#277](https://github.com/qwts/photos/issues/277) | Google Drive provider: desktop OAuth, resumable object custody, restore   | #280, #287          |

## Acceptance coverage

| Flow                                                                                                                                                                                                                           | Status                               | Coverage                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0007 accepted: remote layout `/Overlook/<library-id>/{manifest,blobs/<h2>/<hash>}`, encrypt-once envelopes, generation-numbered encrypted manifest (N=2), verify-gates-offload, mock-first provider                        | ✅ #102 (ADR-0007)                   | ADR page + epic decisions                                                                                                                                                                                                                                                                    |
| StorageProvider interface + MockProvider (fs-backed; quota/auth simulation, path-traversal guards, overwrite-aware quota) + FaultInjectingProvider + registry                                                                  | ✅ #103 (PR #200)                    | `tests/backup/mock-provider.test.ts`                                                                                                                                                                                                                                                         |
| Sync ledger: per-photo status machine (local/syncing/synced/offloaded/error), illegal transitions throw, markDirty choke-point, pendingCount, migration v2                                                                     | ✅ #104 (PR #202)                    | `tests/backup/sync-ledger.test.ts` + `tests/db/migrations.test.ts`                                                                                                                                                                                                                           |
| Backup engine: dirty-set queue, resume, retry ×3 backoff, auth/quota break, throttle, Wi-Fi gate, manifest-owed retry, auto-backup-on-import                                                                                   | ✅ #105 (PR #203)                    | `tests/backup/backup-engine.test.ts` (real ledger + mock provider)                                                                                                                                                                                                                           |
| Verify-after-upload (local ciphertext sha256 vs provider.verify gates `synced`), error status + red surfacing, audit log                                                                                                       | ✅ #106 (PR #204)                    | `tests/backup/backup-engine.test.ts`                                                                                                                                                                                                                                                         |
| Offload eligibility (verified-synced + clean + shared-hash guard), thumbs stay, atomic rehydrate (staged + decrypt-rehash before publish)                                                                                      | ✅ #107 (PR #205)                    | `tests/backup/offload.test.ts` (byte-identical round-trip)                                                                                                                                                                                                                                   |
| Backup UI: toolbar button (disabled at 0), status-bar amber/green with live counts + JUST NOW stamp, tile glyphs, sidebar LOCAL·PCLOUD card with progress                                                                      | ✅ #108 (PR #207)                    | `tests/e2e/backup.spec.ts` — ledger id `m08-backup-choreography`                                                                                                                                                                                                                             |
| Acceptance: edit-re-dirties, offload → lightbox rehydrate round-trip, forced-upload-error → red retry toast + error glyph (`OVERLOOK_BACKUP_FAULT`)                                                                            | ✅ #110 (PR #208)                    | `tests/e2e/backup.spec.ts` — ledger id `m08-backup-faults-and-offload`                                                                                                                                                                                                                       |
| Manual offload: selection, context-menu, and lightbox entry points; exact mixed preflight; cancel without mutation; targeted updates; responsive overflow; verified Undo; Settings restore selected/all                        | ✅ #281                              | `tests/e2e/offload-ui.spec.ts`, `src/renderer/src/offload/OffloadDialog.stories.tsx`, `src/renderer/src/settings/SettingsDialog.stories.tsx`, and `tests/backup/offload.test.ts` — ledger id `m08-manual-offload-and-verified-restore`                                                       |
| pCloud live provider (OAuth loopback + API client)                                                                                                                                                                             | ⏳ #109 open                         | Blocked on owner credentials; mock provider is the CI target (ADR-0007)                                                                                                                                                                                                                      |
| Continuous integrity scrub: provider-scoped resume cursor, local-backed repair, remote-only fail-closed state, bootstrap/latest-manifest regeneration, targeted UI summaries                                                   | ✅ #302 (PR #312)                    | `tests/backup/integrity-scrubber.test.ts`, `tests/backup/recovery-health.test.ts`, `tests/backup/integrity-disaster-recovery.test.ts`, and opt-in `tests/backup/pcloud-live-contract.test.ts`                                                                                                |
| Ephemeral offloaded access: authenticated encrypted temporary custody, bounded shared-hash LRU, truthful lifecycle UI, Keep downloaded promotion, close/crash cleanup, and export without a ledger flip                        | ✅ #306                              | `tests/backup/ephemeral-originals.test.ts`, `tests/blobs/blob-store.test.ts`, `tests/fullres/full-service.test.ts`, `tests/export/export-engine.test.ts`, `tests/e2e/offload-ui.spec.ts`, and `src/renderer/src/lightbox/Lightbox.stories.tsx` — ledger id `m08-ephemeral-offloaded-viewing` |
| Custody-safe disconnect: exact provider/account risk counts, restore-first and emergency paths, provider-required persistence, and distinct failure truth in Settings, Inspector, Lightbox, and Export                         | ✅ #734                              | [Custody truth acceptance](../acceptance/Acceptance-Test-Custody-Truth.md), `tests/e2e/offload-ui.spec.ts`, custody routing/presentation tests, and Settings/Inspector/Lightbox/Export Storybook interactions — ledger id `m19-ephemeral-cloud-original-custody`                             |
| Google Drive: installed-app PKCE/loopback OAuth, sealed refresh-token custody, app-owned Drive tree, resumable uploads, stale-ID repair, checksum fallback, provider-neutral UI/restore, and shared disaster-recovery contract | 🟡 #277 (PR #344; live gate pending) | `tests/backup/google-drive-*.test.ts`, `tests/backup/provider-runtime.test.ts`, `tests/e2e/settings.spec.ts`, and `src/renderer/src/settings/SettingsDialog.stories.tsx` — ledger id `m20-google-drive-provider`                                                                             |

Recorded decisions: blobs travel encrypted-once (never re-encrypted, never decrypted for backup); verify-after-upload is the trust chain that offload eligibility relies on; offloaded tiles keep thumbnails (browsable offline) rendered dimmed at 55%; manual offload rechecks provider state immediately before eviction, clears selection only after confirmed success, and Undo downloads and verifies bytes before returning the record to `synced`; viewing/export keeps the ledger offloaded by default through verified encrypted temporary custody, while Keep downloaded promotes ciphertext before returning the record to `synced`; Settings restore selected/all uses the same verified path; `unknown` network state proceeds under the Wi-Fi-only gate; Image Trail interop = write only under `/Overlook/`, import deferred.

## Cloud check failures

When the cloud check fails before uploads begin, Overlook reports the failed check and offers Retry. The local upload sweep does not start. Incoming changes already applied by the cloud check can still affect the library. Authorization and capacity failures have their own notices so users can check the provider before retrying.

## Manifest publication bounds

Manifest publication has one 120-second deadline per backup run, starting at
its first publication or uncertainty reconciliation. Preparation, provider
requests, and later publication attempts share it; ordinary photo transfer is
separate. Cancellation/expiry reports `MANIFEST-PUBLISH-FAIL` with a reason and
whether a mutation has an unknown outcome, leaves manifest debt owed, and
prevents later settlement or retention in the cancelled publication.

Schema 43 records the provider/account/library, target, expected and prior
fingerprints, and whether a mutation completed or was explicitly refused before starting. The record precedes
remote mutation and survives library close/reopen. Before retry, reconciliation
must confirm the intended result of an uncertain mutation. A completed mutation
or explicit pre-mutation refusal permits retry even when verification failed.
A completed corrupt manifest is removed through the same journal before
republishing, so it cannot replace the valid predecessor in retention. A generic provider rejection is not
proof that remote work stopped. Unchanged bytes cannot prove that an abandoned replacement completed.
An unresolved outcome blocks new backup work for that library; a timeout does
not authorize a blind retry or imply remote rollback. Providers may finish a
buffered/native write after caller cancellation, so cancellation is forwarded
where supported and late results never touch the closed database.

Retention removes only generations older than the verified predecessor;
unrelated newer listing entries cannot displace it. Regression evidence is in
`tests/backup/manifest-publication.test.ts`, including stalled reads, late puts,
reopened databases, verification cancellation, and retention cancellation.

## pCloud account check deadline

Each pCloud account identity request is limited to 30 seconds and still honours caller cancellation. An expired request releases the backup attempt so the next trigger can check the account again. The account deadline only covers the identity request.

## Definition of done

See the epic issue [#43](https://github.com/qwts/photos/issues/43) — the epic body is canonical; this page is the planning index entry.
