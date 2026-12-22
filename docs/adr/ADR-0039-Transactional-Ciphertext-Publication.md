# ADR-0039: Transactional Ciphertext Publication

## Status

Proposed for macOS exFAT support in [#687](https://github.com/true-line/overlook/issues/687)
and the external-volume use cases in [#483](https://github.com/true-line/overlook/issues/483).

## Context

Overlook publishes authenticated ciphertext under stable logical object names.
Publication must expose one complete envelope, retain the existing winner on
collision, and preserve the authorization context required to read that winner.
The store currently uses a flushed staging file and a hard link. The Windows
clone work adds a same-volume exclusive move where hard links are unavailable.
A macOS clone on an exFAT USB volume currently stops during staging. It leaves
the source registered and the incomplete clone pending. [Clone verification and findings](https://github.com/true-line/overlook/pull/1604)

The existing constraints come from
[ADR-0004](./ADR-0004-Encryption-And-Key-Management.md),
[ADR-0005](./ADR-0005-Library-Data-Model.md),
[ADR-0010](./ADR-0010-Cloud-Restore-Staging-And-Atomic-Activation.md),
[ADR-0013](./ADR-0013-App-Lock-Key-Release-And-Protected-Albums.md), and
[ADR-0022](./ADR-0022-Library-Relocation-And-Registry-Path-Rewrite.md).
Cleanup must preserve the verified owner of a preexisting object. Protected
migrations must retain every verified source until the authorized handoff commits.
[#1431](https://github.com/true-line/overlook/issues/1431) · [#326](https://github.com/true-line/overlook/issues/326)

### Filesystem evidence

A probe on macOS 27.3.1 ARM64 used disposable files on the physical Lexar exFAT
USB volume and an internal APFS control. The Mac acceptance run identified the
exFAT mount as FSKit. The probe performed the following operations on the
same volume in each case.

| Operation                                                                                        | Lexar exFAT                                                     | APFS control                   |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- | ------------------------------ |
| `link` and `linkat(..., 0)` to an unused name                                                    | `ENOTSUP`                                                       | Published                      |
| `renamex_np(..., RENAME_EXCL)` to an occupied name                                               | `EEXIST`, both files preserved                                  | `EEXIST`, both files preserved |
| `renamex_np(..., RENAME_EXCL)` to an unused name                                                 | `ENOTSUP`                                                       | Published                      |
| Relative `renameatx_np` with `RENAME_EXCL`, with and without `RENAME_NOFOLLOW_ANY`               | `ENOTSUP` for an unused name                                    | Published                      |
| `clonefile(..., 0)` and `copyfile` with `COPYFILE_CLONE_FORCE \| COPYFILE_EXCL \| COPYFILE_DATA` | `ENOTSUP`                                                       | Published                      |
| `open` with `O_CREAT \| O_EXCL`                                                                  | The reserved pathname was visible with length zero              | Same                           |
| `symlink`                                                                                        | Created a symbolic reference                                    | Created a symbolic reference   |
| Regular-file `fsync`, `F_FULLFSYNC`, and directory `fsync`                                       | All calls succeeded                                             | All calls succeeded            |
| Directory rename onto occupied nonempty and empty directories                                    | Refused the nonempty directory and replaced the empty directory | Same                           |

An occupied-name check alone can produce `EEXIST` before the driver checks
support for exclusive rename. A qualification probe must publish to an unused
name too. Flush success establishes that the driver accepted the requests.
Qualification still requires recovery tests with device and write failures.
Creating an exclusive file or a symbolic reference provides a reservation or
indirection, respectively. A completed regular envelope at the canonical name
requires a separate publication mechanism on the sampled exFAT mount.

## Proposed decision

Use the encrypted library catalog as the publication boundary for a versioned
local object layout on volumes that lack atomic regular-file publication.
Existing supported volume paths keep using their currently qualified publication
mechanisms. Require agreement on the object layout and compatibility gate before
implementing or enabling the new mode.

### Write and commit

1. Resolve the destination volume and library identity. Obtain the usual
   library or protected-domain authority and verify the existing operation
   preconditions. Allocate an opaque candidate name in the applicable
   library-owned object directory. Record the operation and candidate identity
   in a durable encrypted intent tied to the library, volume, and scope.
2. Create the candidate exclusively within that directory. Stream ciphertext
   into it under the existing key and associated-data rules. Seal it, verify
   it through the authorized resolver, and check the content digest or other
   existing integrity claim for that object kind. Flush its contents and
   directory entry. Hold the candidate and its parent identity stable through
   commit. Treat failure to qualify these durability steps as a write refusal.
3. In a durable catalog transaction, publish one mapping from the existing
   logical object address to the verified candidate and bind its envelope
   owner. Use a unique constraint for first publication and a compare-and-swap
   for explicit replacements. Update the caller's custody, visibility, and
   recovery state in the same transaction or through its existing durable
   operation journal. Keep the catalog and its journal on the same qualified
   library volume. Validate SQLite locking, synchronous commit, checkpoint,
   and restart ordering on that volume.
4. Resolve reads through committed mappings and the current authority.
   Constrain each mapped name to its owned directory and verify the expected
   volume and identity before opening. Keep pre-commit objects outside normal
   lookup, scan, and export paths. A contender that loses the unique insert
   verifies the winner under the applicable ownership rules. Its cleanup
   operates only on its own unreferenced candidate.

### Recovery and compatibility

- Reconcile durable intents before exposing a library. After a failure before
  commit, the old mapping remains authoritative, or the logical object remains
  missing. After commit, recovery validates the referenced candidate. If
  verification fails, follow existing custody repair or recovery-required
  handling. Reconcile only against the recorded library and volume identities.
- Pin old generations for live readers and explicit replacements. Retire a
  generation only after the committed replacement is verified and no reader,
  journal, backup claim, or recovery operation still owns it. Garbage collection
  uses catalog and journal ownership evidence within each storage domain.
- Put a verified capability gate in the package format before enabling writes.
  Qualify how older builds refuse writable access to a package using the new
  layout. Gate migration on that proof. A migration validates each legacy
  regular object under its existing owner before recording a mapping. Preserve
  verified legacy bytes until migration and restart checks finish.
- Use the existing logical object identities, envelope format, and provider wire
  layout in [ADR-0007](./ADR-0007-Backup-Format-And-Offload.md).
  Keep clone registration as the outer verified commit described in the
  [cloning proposal](https://github.com/true-line/overlook/blob/07fe34dc18c843f6804e304a92b6443692a41ebe/docs/adr/ADR-0038-Independent-Library-Cloning.md).

### Call sites and invariants

| Area                                            | Required behavior                                                                                                                                                                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ordinary originals, derivatives, and companions | Route import, clone, preview generation, restore, offload, backup, and repair through the same object lookup and ownership proof. Shared originals retain the authenticated owner used by their variants. A derivative replacement advances only its authorized generation.    |
| Protected originals and companions              | Use opaque album-scoped identities and the existing authorization service for originals, both preview sizes, XMP companions, and recovery. Preserve the journal's hide, verify, commit, and purge boundaries and keep ordinary scans outside protected storage.                |
| Scoped originals and ephemeral promotion        | Preserve the existing scoped authentication checks and source cache lifetime. Promote from a verified independent candidate and resolve collisions through the committed owner. Apply the same rule to staged restore ciphertext.                                              |
| Held-key migration and cleanup                  | Replace the hard-link inode pin only with a durable generation pin that satisfies the existing replay and rollback contract. Retain its old generation across failures and verify the new one before retirement. [ADR-0037](./ADR-0037-Explicit-Held-Key-Custody-Migration.md) |
| Registry, relocation, and consistency repair    | Include committed objects and journals in package verification and movement. Resolve and retain the correct generations during scrub, purge, recovery, export, and backup. Refuse to open or register an incomplete clone.                                                     |
| External source restoration                     | Keep Move undo and external user-file writes under their existing path and publication contract. They need their own safe capability decision on volumes lacking the required primitive.                                                                                       |

### Alternatives

| Alternative                                               | Assessment                                                                                                                                                                                                           |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Filesystem-specific regular-file publication              | Preferred where a qualified atomic exclusive primitive exists. The tested Mac exFAT driver refused the hard-link, forced-clone, and exclusive-move calls.                                                            |
| Publish a symbolic reference                              | Requires a versioned on-disk contract, proof of cross-platform interpretation, target confinement, and coordinated recovery and cleanup. The successful Mac symlink probe proves creation of indirection.            |
| Publish a nonempty directory containing the envelope      | The tested rename rejected a nonempty collision and replaced an empty directory. This requires a new package layout and proof of ownership for each destination directory, along with a separate compatibility gate. |
| Reserve a final file with `O_EXCL` or copy directly to it | A reader can see an empty or incomplete file at the authoritative name. It cannot be the commit point.                                                                                                               |
| Check presence and then perform a replacing rename        | A writer can publish in the interval. Existing-envelope preservation requires an atomic decision.                                                                                                                    |
| Qualify APFS for Mac writes during design review          | The physical APFS clone and USB recovery run passed. A capability refusal can explain the Mac exFAT limitation at preflight pending a qualified publication design.                                                  |

## Consequences

An accepted design would add a local storage format and a shared publication
transaction across import, clone, protected migration, restore, and repair.
Migration, downgrade refusal, stale-object cleanup, and lookup performance each
need review. Use the prior APFS and Windows NTFS, exFAT, and FAT32 evidence as the
regression baseline for their existing paths.

Implementation acceptance requires concurrent publication and collision tests,
faults before and after flush and commit, permission and space failure, corrupt
and mismatched envelopes, shared-original ownership, and abort or restart at each
boundary. Exercise a writable Mac exFAT volume with synthetic ordinary and
protected originals, both previews and companions, clone registration,
reconnect, import, backup, restore, and independent edits. Qualify the same
format on the supported Windows filesystem and architecture matrix. Use
disposable fixtures for interrupted-write tests and keep provisioned Touch ID
verification in the independent clone hardware lane.
