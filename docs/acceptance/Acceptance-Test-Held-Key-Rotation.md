# Acceptance test — Explicit held-key custody migration (#1132)

Governing decision:
[ADR-0037](../adr/ADR-0037-Explicit-Held-Key-Custody-Migration.md), extending
[ADR-0032 §2](../adr/ADR-0032-Sharing-And-End-To-End-Encrypted-Collaboration.md).
This is an implementation acceptance plan. No execution evidence is claimed by
the decision-only change.

## Success and identity

1. Prepare a synthetic library with a present held library key, an independent
   local write key, an original, both derivative sizes and a retained source
   sidecar. Include a sibling sharing the original, a variant with independent
   derivatives, a Trash row and an object retained under another key.
2. Preflight **Migrate to local key**. Verify the source/target references,
   affected physical objects and owners, required space and unresolved custody
   are accurate. The database key, write key, missing keys and unsupported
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
revoked custody. Record the measured unavoidable bound.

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
