# Acceptance test — Library keyring (#517)

**Encryption keys** (Settings ▸ Privacy) lists the library keyring: every key
the library has sealed photos, sidecars or metadata under, with its `KEY #N`, the
`(key_ref, version)` identity's fingerprint, an optional label, what it still
seals, and whether this device holds the material. The rules are
[ADR-0032 §2](../adr/ADR-0032-Sharing-And-End-To-End-Encrypted-Collaboration.md): a key is
identified by an opaque 128-bit reference and a version, never by its
material; the registry rides the backup manifest (schema 15) so a restored
library keeps every identity; and removing a key is a custody decision that
leaves its objects **locked** — present in the library, unopenable — rather
than deleting them. KEY #1 also keys the database and can never be removed;
the write key (the one new imports seal under) cannot be removed either.
Removing a key that still seals anything is Tier D and requires the
`keyring.remove-key.v1` authorization; a key that seals nothing is Tier M.

A key file (`overlook-key-<ref>-v<N>.key`, 100 bytes) is sealed with a
password (scrypt + AES-256-GCM, the registry facts authenticated with the
key). Import names the registry row from the file's reference before any
password work, refuses a reference this library never sealed anything under,
and — after the password opens the file — refuses material that does not
open at least one object sealed under that row. Identical material already
held is idempotent; different material under a held reference is refused.

Automated coverage: `tests/e2e/keyring.spec.ts`,
`tests/crypto/keyring-service.test.ts` (reconcile, refusals, the Tier D
ceremony over the real KeyStore/DB/BlobStore, export → import round trip),
`tests/crypto/key-file.test.ts` (the sealed file), `tests/db/keyring.test.ts`
(migration 36, the registry, the locked projection),
`tests/backup/keyring-manifest.test.ts` (schema 15, link checks, restore with
an absent key), `KeyringSection.stories.tsx › Registry / RemoveCeremony /
ImportCeremony`.

## Steps

1. Launch with `OVERLOOK_SEED=4 OVERLOOK_SEED_RETIRED_KEY_FROM=2` (or import
   two photos, rotate the key from a dev build, import two more, rotate
   again). Open Settings ▸ Privacy. **Expected:** an **Encryption keys**
   section with three rows: KEY #1 (**Database**), KEY #2 (**Retired**,
   "2 photos"), KEY #3 (**Write key**). **Remove…** is disabled on KEY #1
   and KEY #3.
2. KEY #2 → **Export…**. Enter a strong password twice, tick the
   cannot-be-reset acknowledgment, press **Export key file**, choose a
   destination. **Expected:** "Key file saved to …"; the file is exactly
   100 bytes and contains neither the password nor the key.
3. KEY #2 → **Remove…**. **Expected:** a dialog titled **Remove this key?**
   naming the side effects, a counts block (Photos 2 · Sidecars 0 · Metadata
   documents 0 · Sealed bytes), and a disabled **Remove key permanently** button until the
   acknowledgment is ticked.
4. Confirm. **Expected:** "KEY #2 removed · 2 items locked"; the row now
   reads **Not on this device** with Export and Remove disabled; the two
   photos show a lock placeholder in the grid, list and feed views; the
   Inspector shows a **Custody** row "LOCKED — KEY #2 IS NOT ON THIS
   DEVICE"; the lightbox shows the lock panel instead of the image.
5. Relaunch. **Expected:** the two tiles are still locked (the registry
   persisted the absence); nothing was deleted.
6. **Import key…** → choose the exported file → wrong password →
   **Verify & import**. **Expected:** "Wrong password (or a corrupted
   file)…"; nothing installed.
7. Correct password. **Expected:** "KEY #2 imported · 2 items unlocked";
   the row reads **Imported**; the two tiles show their thumbnails again;
   KEY #3 stays the write key (imported custody is never the write key).
8. Import the same file again. **Expected:** "KEY #2 is already on this
   device — nothing changed."
9. Seal a file with the same reference but different material (a dev
   build's `sealKeyFile`), remove KEY #2 again, and import that file.
   **Expected:** "…does not open any item it claims to seal. Nothing was
   installed." A file whose reference the library never used reads "This
   library has never sealed anything under that key".
10. Back up, then restore from a recovery bootstrap that lacks KEY #2.
    **Expected:** the restore completes; KEY #2's row is **Not on this
    device**; its photos are locked and unlock after step 7.
11. Open a library created before this release. **Expected:** every existing
    key row gains a reference and fingerprint at first open; nothing reads
    as locked; the backup manifest publishes at schema 16.

## Scoped item and space custody (#1130)

This is a main-process foundation, not the sharing/pairing interface (#518).
`createKeyringService().scoped` owns item/space creation and sealed document
edits; the renderer cannot select a key or a storage address. Use the production
factory fixtures in the tests below for setup. Existing Settings key-file
ceremonies remain the UI for import and removal.

1. Create a space and two items with identical original bytes, plus an ordinary
   copy of those bytes. **Expected:** independently wrapped item/space keys,
   distinct `(key_ref, version)` pairs and opaque original addresses; the library
   write key stays unchanged. New items announce gallery membership changes.
   Deleting, restoring or purging one scoped original leaves its siblings intact.
2. Inspect durable photo rows, FTS and the schema-17 manifest. **Expected:** only
   redacted placeholders and sealed documents, with no private filename, GPS,
   tags or plaintext original hash. An authenticated process-local projection
   supplies library queries/search without per-row decryption. Reopening rebuilds
   it in bounded pages; lock drains work before database/key release.
3. Remove the original, metadata-writer or containing-space key. **Expected:**
   the item locks immediately; private projection/search/media access disappear.
   Other absent keys keep it locked after a partial key return. Import validates
   an addressable document or original, including staged ciphertext, before
   taking custody. Report only objects that actually unlock; impostor material
   is refused. Closing during a stalled import aborts/drains it without late
   projection writes or notifications.
4. Edit title, description, tags and Favorite through the normal library metadata API,
   mixing ordinary and scoped items. Favorite Undo/Redo commits sealed state and
   history together; missing custody refuses history execution, and failed history
   publication or stale preparation rolls back the whole batch. **Expected:** one atomic publication;
   concurrent metadata changes or cancellation leave no partial batch. A received
   document gets fresh local scoped write custody rather than nonce authority
   over a received key. Original ciphertext/key identity and backup exclusion
   remain unchanged. Unavailable rows are counted honestly.
5. Back up and Sync & Open through the same pCloud library. **Expected:** ordinary
   libraries retain schema 16; scoped libraries use schema 17. Cloud comparison
   carries sealed documents, opaque original references and stable key identities,
   without private metadata or device-local key IDs. Two devices can edit and
   synchronize despite different numeric handles. Concurrent edits require a
   complete local/cloud choice for the item (or space), never a field-spliced
   sealed document. Original ciphertext stays byte-for-byte unchanged. Legacy
   comparison omits never-backed-up Trash items while retaining recoverable Trash
   and space documents. Legacy adoption keeps local scoped records and validates schema-17 originals by their
   ciphertext claims/header references, including with a locally removed item key.
6. Remove a key locally, then synchronize against an older wrapped-key set.
   **Expected:** local removal survives sync and restart. Fresh recovery without
   the scoped key completes with locked records and retained encrypted originals;
   explicit key import authenticates/materializes them. Locked staged rows are
   not reported lost by consistency repair. Scoped placeholder defaults must
   round-trip through recovery without weakening catalog verification. If both
   original and metadata keys are present, recovery authenticates the original
   under its bound key and compares its plaintext hash/size with the sealed item
   before activation; a mismatch refuses activation.
7. Offload an item after its document moves to a different key. **Expected:**
   removing its original key is refused while no local original/staged proof
   remains; restore an original first. The offloaded ledger state takes precedence
   over an extra file awaiting unlink. A retained staged original permits removal
   and validates explicit reimport; no unbound provider read is attempted.
8. Stall cloud original input after a partial destination write, then cancel,
   remove the key, or corrupt the remaining ciphertext. **Expected:** cancellation
   drains/removes the partial file without a catalog row; revocation retains a
   locked encrypted object; corruption refuses publication. A stalled restore
   finishing after purge cannot recreate the object in ordinary storage.

Associations without a sealed representation (albums, edit revisions, provenance
and derived indexes) remain refused for scoped items. Ordinary preview and
local-original recovery writers also refuse scoped rows instead of downgrading
private pixels to a library key. Sharing/pairing UX and those future sealed
association workflows are outside this slice; ordinary library operations retain
their existing behavior.

Automated main-process evidence: `tests/blobs/scoped-library-storage.test.ts`,
`tests/library/scoped-metadata-api.test.ts`,
`tests/library/scoped-custody-runtime.test.ts`,
`tests/crypto/scoped-metadata-service.test.ts`,
`tests/crypto/scoped-key-return.test.ts`,
`tests/crypto/scoped-keyring-lifecycle.test.ts`, `tests/db/scoped-metadata.test.ts`,
`tests/backup/scoped-manifest.test.ts`, `tests/backup/restore-scoped.test.ts`,
`tests/backup/cloud-scoped-catalog.test.ts`,
`tests/backup/cloud-scoped-sync.test.ts`,
`tests/backup/cloud-scoped-cancellation.test.ts`,
`tests/backup/cloud-legacy-catalog.test.ts`,
`tests/backup/cloud-legacy-scoped.test.ts` and
`tests/blobs/scoped-original-store.test.ts`. Existing keyring E2E/Storybook cover
its established UI; `KeyringSection › OriginalKeyNeedsLocalCopy` checks the
removal refusal and disabled confirmation. These synthetic tests do not claim a signed packaged-device
or live-provider manual pass; verify Settings/grid/media behavior on that build.

## Locked backup work (#1134)

Remove a retired key while one of its photos has upload or manifest-only debt,
then run backup. Expect one `BACKUP-SKIP-LOCKED` summary with skip count and
key ids per run, no original
read or upload for that photo, and no upload failure attributed to the skip.
Pending counts exclude the photo immediately; its dirty flag and status survive.
Reimport the key: the count returns and the next backup resumes the work.

Current manifests continue carrying the photo and its keyring reference. Existing remote
blobs allow a manifest to publish while the key is absent. Skipped rows alone do
not trigger a new publication. If other work requires publication and a
never-uploaded locked photo has no remote blob, publication remains incomplete
with durable debt;
the completeness barrier must not publish a false remote-copy claim. Reimporting
the key allows the upload and publication to complete. Reconciliation must not
bypass the locked-row skip. Integrity sweeps also exclude locked rows and recheck
custody after asynchronous verification, so an absent key is never treated as
corrupt ciphertext or permission to repair a remote original.

Automated coverage: `tests/backup/backup-engine.test.ts`,
`tests/backup/integrity-scrubber.test.ts`, and the production keyring
factory notification test in `tests/crypto/keyring-service.test.ts`.

A companion can use a different key from its original. Removing either key locks
the owning photo's backup work and count. Remove a key while its original upload
or verification is in flight: the row must regain its previous status and remain
dirty, with no subsequent companion upload or ledger settlement. A request already
sent to the provider may finish; it does not count as completed backup while
custody is absent. Reimport resumes the whole photo/companion transaction.

Automated race and companion-key coverage: `tests/backup/sidecar-backup.test.ts`.

## Locked export preflight (#1133)

The main export engine refuses a submitted batch containing a locked photo
before reading originals or sidecars, compiling disclosure, checking destination
space, writing files, transcoding, or emitting per-file progress. This applies
to Original, Baked, and Original + sidecars. Reimporting the missing key permits
a fresh export. `tests/export/export-engine.test.ts` exercises mixed/all-locked
batches in all three modes and successful retry after key availability returns.

The [selection adapters](#native-and-bulk-selection-custody-1235) filter locked rows before opening an
export. This engine boundary independently checks the submitted batch; a key
removed after preflight still uses the existing per-file custody failures.

Original + sidecars also refuses the whole batch when a companion key is absent,
even if the original is readable. Importing that key permits a fresh export.
Baked, Original without companions, and metadata choices that omit imported
companions do not require their keys. The engine test uses a separately encrypted
companion and verifies refusal before any original opens or output is written.

## Locked single-photo menu actions (#1133)

Open the context menu for one photo whose key is absent. Export and Duplicate
must be disabled with the Custody reason naming its missing key. Clicking either
must not invoke the action or close the menu. Open, favorite, album membership,
Original classification, and Trash remain metadata operations. A single-photo
Export Quick Action must show the same reason and refuse invocation. Restoring
the key makes the pixel actions available again.

Coverage: `PhotoContextMenu.stories.tsx` → `LockedPhotoActions` and
`tests/commands/quick-actions.test.ts`. This single-target coverage does not
qualify mixed/offscreen bulk filtering or native-menu execution parity; those
remain tracked in #1133.

The Lightbox Export button and Inspector Duplicate button must apply the same
single-photo policy. A locked photo shows its Custody reason and neither
callback starts pixel work. Lightbox Favorite and Inspector Promote remain
metadata actions. Coverage: `LightboxCustody.stories.tsx` → `LockedExport` and
`Inspector.stories.tsx` → `LockedDuplicate`.

## Complete selection custody query (#1235 prerequisite)

`library:photo-key-selection` resolves every requested ID against the active
ordinary-library view, independent of renderer paging. It preserves requested
order, deduplicates IDs, and returns readable IDs with distinct locked and
unavailable counts. It reads key-presence facts in one query without loading
photo metadata. Unknown and protected-migration-hidden IDs are unavailable.
This is a read-only snapshot, not authorization for a later pixel operation.

`tests/library/library-service.test.ts` exercises its schema-validated boundary,
mixed offscreen IDs, duplicate skip counting, missing IDs, and key return.

## Native and bulk selection custody (#1235)

Select a locked photo, including one outside the loaded grid page. Native
File → Export and the selection pill's wide and overflow Export controls must
remain disabled. Favorite and album membership remain usable. Reimport its key:
the library change event refreshes availability without changing the selection.
If the custody lookup fails, both pill layouts show “Retry photo keys” with the
failure reason instead of remaining in “Checking photo keys…”. Retry must restore
normal Export after a successful lookup without starting an export itself.
Native Export can retry a failed presentation lookup through its invocation-time
query; another failure or a locked result must still leave Export closed.

Select readable and locked photos together, including offscreen IDs. Export
opens for only the readable IDs and reports the exact locked/unavailable skip
counts. Duplicate uses the same registry policy and retains its skipped-count
message alongside the completion result. Repeated IDs count once. Unknown or
protected-migration-hidden IDs are unavailable, not readable ordinary photos.
Native dispatch targets the focused lightbox photo before the grid selection.

Command-hover Export follows the live selection when the hovered photo belongs
to it; hovering an unselected photo captures only that photo. Verify that changing
selection cancels the former pending export but preserves the latter.
Change the live selection or open another workflow while its custody query is
pending: the stale result must not open Export or publish a skipped-photo toast.
Exercise Import, Settings, library switching, activity, duplicate review, and
shell overlays such as shortcut help or offload. Closing the newer workflow
before the old query completes must not revive the request. Context-menu Export instead
retains the menu's explicit target snapshot when the grid restores its prior
selection. Verify this with an unselected photo while another photo is selected;
Export must open for the context target, without replacing the prior selection.
A newer export request or protected-scope transition cancels an older request. An earlier enabled snapshot cannot bypass
the invocation-time query; query failure keeps pixel operations closed. The
main export preflight remains authoritative if custody changes again afterward.

Coverage: `tests/library/library-service.test.ts` exercises the typed boundary
against real SQLite and key return; `tests/dom/photo-command-targets.test.tsx`
exercises native routing, offscreen and mixed targets, stale responses, key-return
refresh, and both pill layouts; `tests/main/application-menu-model.test.ts`
checks native enablement and metadata availability. Storybook
`SelectionPill.stories.tsx` → `LockedSelection` covers the browser controls.

## Self-describing envelope identity (#1131)

Ordinary envelopes written with registry-backed library keys carry a 16-byte
key reference and a 16-bit key version, rather than a numeric local key ID.
The reader accepts v1 and v2; keyring adoption switches new writes to v2 without
rewriting old objects. Per-album protected envelopes retain their isolated
format. Older application binaries cannot read newly written v2 envelopes.

1. Open a pre-keyring library, then import an original with a companion and
   generate its previews. After keyring reconciliation, new ordinary envelopes
   use v2. Existing v1 originals/previews/companions still open. Exclude a photo
   from backup and scrub: v2 custody is healthy, not falsely malformed.
2. Rotate the write key and import an identical original/companion again.
   Stored ciphertext remains unchanged and custody references the actual older
   sealing key. Export/import that retired key through the normal ceremony;
   the object validates by reference. Removing it locks the object; reopening
   restores access only after authorized key import.
3. Back up and restore the mixed-format library. Manifests, originals, sidecars
   and previews decrypt; verified retained-key records name the authenticating
   local key. Protect/unprotect preserves existing shared ordinary custody and
   correctly verifies copies written with a reference-backed key.
4. Automated cross-ID evidence imports the same reference/material under local
   ID 17 while source ID 1 resolves to unrelated material. Original and sidecar
   reads and restored/unprotect custody still resolve ID 17 without rewriting
   the ciphertext. Unknown references/versions, modified identity/nonce/context,
   truncated headers and oversized chunk lengths fail closed. Lock/removal
   revokes a resolver obtained before the transition.

Automated evidence: `tests/crypto/envelope.test.ts` (including a frozen v1
fixture), `tests/crypto/envelope-reference-custody.test.ts`,
`tests/crypto/keyring-service.test.ts`, `tests/backup/recovery-bootstrap.test.ts`,
`tests/backup/restore-discovery.test.ts`, `tests/backup/restore-engine.test.ts`,
and `tests/backup/local-custody-integrity.test.ts`. The cross-ID case is an
executed integration test, not a claim that ordinary restore renumbers keys.

### Imported-key writes and companion accounting (#1131 review)

Importing a key does not import a safe nonce allocator. With an original sealed
by that key in another library, import its key under a different local ID and
protect one of its shared siblings. Returning the protected sibling may reuse
an existing ordinary envelope, but if that envelope is missing, repair must
refuse instead of sealing with the imported key. Protected bytes and metadata
remain recoverable, and reopening the library does not grant write authority.
Locally minted retired keys still support nonce-safe repair.

A source or already-staged companion that authenticates with a different key
than its manifest row must not be entered under that row. Restore redownloads a
mismatched staged file and records only a correctly authenticated copy; a
mismatched remote companion is reported NOT FOUND. Verify key-removal usage
counts include the retained companion under its actual key.

Executed regressions: `tests/crypto/imported-key-repair.test.ts` and
`tests/backup/restore-companion-custody.test.ts` use real custody and restore
paths; the latter includes a forged completed-sidecar checkpoint.

## Explicit held-key migration (#1132)

Use [the held-key migration acceptance plan](./Acceptance-Test-Held-Key-Rotation.md)
for **Migrate KEY #N…**, cancellation/recovery, shared physical ownership and
retained remote generations. Ordinary rotation and the import/removal ceremonies
above retain their existing behavior.
