# Cloud library synchronization acceptance

Issue: [#1561](https://github.com/true-line/overlook/issues/1561). Contract:
[ADR-0036](../adr/ADR-0036-Conflict-Safe-Cloud-Library-Sync.md).

## Same-library workflow

Use a synthetic library and two profiles/devices A and B with the same pCloud
account. Keep the recovery key private. Record the app commit and test outcomes,
without account identifiers, paths, media, key material or metadata values.

1. On A import originals, a source companion, an edited variant and an album;
   include a protected album when checking protected custody. Complete backup.
2. On B choose **Sync & Open** for that library. Confirm the same pCloud library
   remains selected and writable. Edit a title/favorite and add an album. Run
   backup; A's next backup must receive those changes. Repeat with automatic
   backup enabled and a newly imported original on B.
3. Change independent fields/membership on A and B before syncing. Both changes
   must survive. Make different changes to one title, then test delete-versus-edit.
   Automatic sync pauses with **Cloud changes need review before syncing**.
   Retry opens main's review; Cancel preserves both sides. Choose a side and
   confirm nonconflicting changes still combine. Older published versions remain
   available to recovery, subject to retention and acknowledged device frontiers.
4. While review is open, change the local catalog or publish another cloud head.
   The old decision must not apply. Retry must analyze the new versions. Lock,
   cancel, quit/reopen and repeat: choices never acquire authority across a new
   authorization epoch/session. Private review/decision evidence remains encrypted.
5. Interrupt uploads/publication, disconnect the network, expire authorization,
   and change the connected account. Retrying the original account reconciles
   the pending immutable claim before advancing. A synced source must not initialize
   a missing home or upload into a different remembered account. Completed local/cloud work stays
   intact. A late provider operation cannot replace another committed winner;
   cancellation does not claim that the underlying server operation stopped.
6. Before offloading, confirm main publishes the device's current frontier. On
   another device exclude or remove the photo: required local custody must be
   reacquired before applying the change. Original bytes, history, variants,
   derivatives, exclusions and protected authorization remain intact. Received
   keys decrypt existing data; only the device's own fresh key allocates nonces.
7. Repeat using an existing synced copy carrying the old source marker. Its
   source selection upgrades once; a later deliberate disconnect stays disconnected.
   After adoption, publish a newer legacy manifest with an older app. The upgraded
   app must detect it and require conservative review before binding that input
   into another cloud version; it must not silently replace or ignore cloud work.
8. Recover using a fresh profile after sequential/concurrent publications. Verify
   the newest complete catalog and originals, then damage only the newest test
   bundle and verify selection of the retained previous bundle with its own keys
   and ciphertext map. Auth/network failures must not silently select old evidence.

## Retention and uncertain work

Collection deletes only payloads released from the current, previous and known
acknowledged device versions. Permanent receipts fence stale claims. Completed
cleanup has authenticated evidence and resumes after interruption in bounded
batches. An offline device's frontier is not expired automatically.

An upload with an unknown outcome reserves only its logical object, while
unrelated changes can continue. Exclusion/removal stays pending until that
custody obligation is reconciled; absence alone is not proof that a late upload
cannot still complete. Legacy source bytes are preserved during migration and
keep source-removal debt pending. This change does not infer retirement of an
old writer from its age or delete the retained legacy source automatically.

## Evidence boundaries

- `tests/backup/cloud-sync-context.test.ts` exercises actual SQLCipher catalogs,
  keys/envelopes, Sync & Open restoration, concrete contexts, BackupEngine,
  publication, recovery, independent edits, legacy changes and conflict decisions
  using the contract storage adapter. Review is injected; it is not a native-dialog
  or real-pCloud session recording.
- `cloud-publication`, `cloud-reconciler`, `cloud-frontiers`, `cloud-collection`,
  `cloud-sync-runtime`, key/custody and recovery tests cover competing claims,
  stale decisions, transaction rollback, unknown/late outcomes, cancellation,
  lock/account separation and retained ciphertext. Caller-cancellation regressions
  hold upload/verification acknowledgements behind a gate: cancellation must return
  before that gate opens, late success/failure must not acknowledge old bindings,
  and a new upload must remain usable. The real engine integration traverses the
  active-provider adapter, so dropping its signal fails that evidence. A mock race
  is not server proof.
- Ordinary/protected cancellation preserves dirty custody without error status or
  failure audits. Throttle waits release the caller on abort; completed items stay
  completed. pCloud verification forwards cancellation to checksum and fallback
  download requests. Other adapter IO remains advisory where interruption is not
  supported; cancellation never proves that an upload did not reach the server.
- `tests/backup/pcloud-provider.test.ts` checks the actual pCloud request boundary.
  The opt-in `tests/backup/pcloud-live-contract.test.ts` additionally invokes
  `pcloud-conditional-contract.ts`: two real no-overwrite copies contend for one
  unique synthetic pathname; exactly one must win, and retries must preserve its
  exact bytes and digest. Run `npm run test:pcloud:live` with interactive owner OAuth and
  `OVERLOOK_PCLOUD_CLIENT_ID` set to the public app identifier. It never operates on a personal
  library and is not run by CI. Record its actual result separately; adding the
  harness is not evidence that a live run occurred.

Run lint, tests and docs governance locally in sequence. CI qualifies the heavy
lanes for the exact PR head. Record executed evidence and remaining manual checks
in the PR rather than labelling unexecuted checks as passed.
