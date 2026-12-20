# Acceptance test — Explicit held-key custody migration (#1132)

Governing decision:
[ADR-0037](../adr/ADR-0037-Explicit-Held-Key-Custody-Migration.md), extending
[ADR-0032 §2](../adr/ADR-0032-Sharing-And-End-To-End-Encrypted-Collaboration.md).
This plan covers the separate, explicit migration; ordinary rotation and key
removal keep their existing ceremonies.

## Success and identity

1. Prepare a synthetic library with a present held library key, an independent
   local write key, an original, both derivative sizes and a retained source
   sidecar. Include a sibling sharing the original, a variant with independent
   derivatives, a Trash row and an object retained under another key.
2. Preflight **Migrate KEY #N…**. Verify the source/target key numbers and
   photo/companion reference counts. Restore offloaded originals first;
   preflight refuses them without changing coverage. The worker checks staging
   space for each physical envelope before copying it. The database key, write key, missing keys and unsupported
   protected/item/space domains cannot start this operation.
3. Run the migration. Authenticate every target envelope with only the local
   target key and verify original/derivative/sidecar bytes and owner contexts.
   Original bytes, metadata, edits, variant relationships and sibling ownership
   remain unchanged. Unrelated envelopes retain their original custody.
4. Verify every participating row and retained-key reference agrees with the
   actual envelope. The held source remains held and the write key remains
   locally authorized. Neither existing registry identity/version was relabeled
   or incremented in place. New imports still use the local write key.
5. Remove the source through the existing separate ceremony. Only objects with
   unresolved source custody lock. Re-import the original key file and verify
   its identity still names its old generation, never the new ciphertext. If
   no addressable source-key object remains, import must retain the existing
   no-matching-object refusal rather than claiming the file opens a target.

## Interruption and shared ownership

Cancel or inject failure during acquisition, source reads, target writes,
verification, catalog commit and cleanup. Also terminate/reopen at each durable
journal phase. Completed transitions remain valid; incomplete transitions are
resumable or rolled back with at least one verified copy preserved. Results
distinguish cancellation from per-object errors and never claim whole-key
completion while source-bound work remains.

Exercise lock, library switch, source-key removal and target-key rotation while
work awaits IO, including late success/failure from a bounded uninterruptible
operation. No stale task may repopulate staging, mutate a new library or use
revoked custody. The worker permits one outstanding atomic publication and drains it before
rollback or cleanup. Filesystem completion has no guaranteed wall-clock bound;
the existing teardown deadline fails closed rather than claiming the IO stopped.
After an interrupted process, the encrypted journal reconciles before content
opens again. Injected late-success/failure tests prove this ordering, not a
real-filesystem latency guarantee.

Interleave duplicate import, sibling/variant creation, preview repair,
protect/unprotect, purge, offload and backup at the same physical envelope.
Each operation must observe the admission boundary or revalidate committed
custody. No sibling ciphertext is lost, no row claims the replaced key and no
cleanup removes another owner's envelope. Cover missing, malformed, truncated
and corrupt source/target bytes, full disk, unavailable offloaded originals and
an original/derivative/companion with distinct keys.

## Backup and recovery

1. Publish and retain a synthetic pre-migration generation using ADR-0036's
   immutable object map. Keep a second device at that acknowledged frontier.
2. Migrate and back up. Verify fresh original and companion uploads even when
   the old logical paths are listed. New verification claims must describe the
   target ciphertext; upload or publication failure preserves durable debt.
3. Restore the retained old generation with its matching bundle/bootstrap and
   restore the new generation with its matching bundle/bootstrap. Both recover
   their own authenticated bindings. Retained, conflicted and uncertain objects
   survive cleanup; a losing concurrent publisher cannot replace either copy.
4. Exercise a provider/publication path that cannot preserve the required old
   custody. It refuses before affected objects migrate with a specific reason.
   Local-only/excluded rows retain their coverage; nothing silently uploads or
   selects another provider.

## Qualification record

Record exact head, executed tests and actual outcomes. Cover the main service,
typed IPC and renderer controls in addition to storage tests; distinguish
focused fault injection from full hosted E2E/Storybook and live provider
evidence. Run cheap local gates sequentially and leave heavy qualification to
the ordinary hosted CI run. Keep #1132 open until implementation and required
evidence satisfy this plan.

### Automated evidence

- `tests/crypto/held-key-envelope-migration.test.ts`: all envelope kinds,
  target-only authentication, cancellation during active reads/writes, late
  publication success/failure, catalog failure and restart reconciliation.
- `tests/crypto/held-key-runtime.test.ts`: real SQLCipher catalog, key store,
  shared original/sidecar ownership, independent variant derivatives, metadata
  and exclusion preservation, stale/forged/replayed plans, IPC admission,
  lock drain, partial completion, startup recovery, bounded paging across shared
  owners (including Trash) and separate key removal.
- `tests/crypto/held-key-retained-generation.test.ts`: original and companion
  ciphertext before/after migration through the production immutable object map;
  each retained binding decrypts only with its matching generation.
- `tests/backup/sidecar-backup.test.ts`: a listed stale ciphertext is replaced
  and verified; matching current ciphertext is reused.
- `tests/dom/held-key-migration.test.tsx`: newer completion survives a delayed
  start response. `KeyMigrationPanel.stories.tsx` exercises confirmation,
  completion and restore-first refusal.
- `tests/e2e/held-key-rotation.spec.ts`: production IPC and lifecycle from
  import to migration, separate source removal and relaunch without locked tiles.

Hosted E2E/Storybook results belong to the PR's checked head. Mock-provider
assertions do not claim a live pCloud run. Physical power-loss timing and
unbounded OS stalls remain manual observations, not automated latency claims.

### Review regressions

- A live foreign `library.lock` leaves an active migration journal and staging
  untouched. Recovery retains the acquired process lock through activation and
  fences same-process content reads until reconciliation finishes.
- Previously backed-up Trash keeps its historical backup time and enters the
  replacement-ciphertext queue with an honest local/error state. Upload failure
  retains that debt and the manifest record; retry verifies and republishes it.
  Never-backed Trash and excluded originals do not enter that queue.
- Offloaded originals belonging to any affected owner, including companion-only
  source-key custody, refuse before migration changes bytes or custody authority.
- A listed sidecar lost before verification is repaired on `not-found`; auth and
  transport failures propagate without selecting an upload fallback.

Companion-only re-sealing preserves the unchanged original's authority and
status. This also holds when the original is missing locally: the partial run
must retain its recorded remote source for recovery. Previously backed-up Trash
with a synced original and new companion ciphertext remains in the upload
queue; its original ciphertext remains byte-identical.

A virtual first-run directory without a journal follows ordinary activation's
existing directory/lock creation. A positive journal-directory probe acquires
the process lock before any recovery read or mutation; a negative probe never
falls through into unlocked recovery if another writer creates that directory.
