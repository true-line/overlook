# ADR-0037: Explicit Held-Key Custody Migration

## Status

Accepted (2026-12-20) for the explicit re-seal operation requested by
[#1132](https://github.com/true-line/overlook/issues/1132). This amendment is
recorded before its implementation; ordinary write-key rotation is unchanged.

Extends the historical re-encryption deferral in
[ADR-0004](./ADR-0004-Encryption-And-Key-Management.md) and the rotation ceremony
in [ADR-0032 §2](./ADR-0032-Sharing-And-End-To-End-Encrypted-Collaboration.md).
Uses [ADR-0036](./ADR-0036-Conflict-Safe-Cloud-Library-Sync.md) for immutable
remote publication and retained-version custody.

## Context

Imported and received keys are held custody: they can decrypt existing objects
but never acquire local sealing authority. Ordinary write-key rotation leaves
existing ciphertext on its sealing key. A user retiring the source device needs
a separate, explicit operation to move those objects onto local write custody.

The current store deduplicates originals by plaintext content hash and retains
an existing envelope on collision. Re-importing plaintext does not migrate its
key. Sibling photos can share an original, derivatives can retain another key,
and companions have their own authenticated owner. Changing only `photos.key_id`
would misstate custody. Replacing bytes without a journal would leave a crash
window between file and catalog updates.

Logical backup paths are content-addressed, but ADR-0036's authenticated object
map already binds them to immutable physical ciphertext. Historical re-sealing
must reuse that protection rather than overwrite a retained version's objects.

## Decision

### An explicit ordinary-library operation

Add a resumable **Migrate to local key** operation for present, held,
library-kind keys. It is separate from ordinary write-key rotation, import and
removal. It does not automatically run after importing a key or delete the old
key after completion. Database custody, protected domains and scoped item/space
metadata are not migrated through this operation. Unsupported domains produce a
specific refusal before their objects change; they do not acquire ordinary
library-key metadata or sealing authority.

Main snapshots the current local write key and its complete registry identity.
Only that key's existing local sealing authority can create target envelopes.
The held source remains held. The source `(key_ref, version)` is immutable;
the target's existing identity and version are immutable too. Moving objects
does not increment or relabel either registry version. A new key-material
generation is a separate write-key rotation. Old exported key files, retained
manifests and objects that have not migrated continue naming the old identity.

### Physical custody is the unit of commit

Discover originals, derivatives and sidecars using registry ownership plus their
actual envelope identities, including retained references and Trash. Bound
enumeration and streaming work; do not buffer the library or whole originals.
An absent or unreadable original/companion is reported as unresolved, never
counted as migrated. Missing optional derivative caches are skipped and are
not counted as migrated or retained source-key custody. Offloaded originals must first obtain verified custody through the
existing cancellable acquisition path; acquisition failure preserves their
coverage and old binding.

All owners of a shared physical envelope participate in one custody transition.
Preserve each envelope's authenticated original/derivative/sidecar owner,
plaintext content hash, metadata, edits and sibling relationships. A key id in
the catalog is not proof that every derivative already uses that key.

Persist a journal before staging ciphertext. It binds the library, source and
target identities, physical object and owner set, verified source facts,
staged target facts and phase. Stage with existing authenticated streaming
envelopes; plaintext stays in memory. Fully authenticate and verify staged
targets before exposing any new catalog binding. Commit the participating
catalog/retained-key changes atomically, then reconcile old-file cleanup.
Recovery inspects the durable phase and verified files before completing or
rolling back; it never chooses custody from filenames or an assumed successful
rename. Uncertain or committed custody is retained until it can be reconciled.

The journal is also an admission boundary. Import deduplication, preview repair,
backup/offload, protected migrations, purge and key removal must not race a
physical-envelope transition. Recheck ownership before commit and cover owners
created since planning. A competing mutation must wait, retry against committed
custody, or return a specific busy/conflict result. It must not publish a row
that still claims the replaced envelope's key.

### Cancellation, restart and progress

Each completed physical custody transition remains completed; cancellation stops
subsequent work and leaves uncommitted transitions safely resumable or rolled
back. A partial run does not claim that the held key has been retired. Progress
and final results distinguish completed, pending, cancelled and failed work.

Lock and library switch revoke the run, cancel supported IO and drain its
custody boundary before releasing keys or the database. Uninterruptible publication is limited to one outstanding atomic rename per
physical envelope. Drain it and any compensating rollback before cleanup or
reopening; filesystem completion has no guaranteed wall-clock bound. The
existing teardown deadline fails closed and restart recovery reconciles the
journal. Late completion cannot recreate cleaned staging or change a newly
opened library. Resumption revalidates both
key identities and current authorization; a changed target requires a fresh
plan. Cleanup is idempotent and cannot delete an envelope another owner needs.

### Backup and retained recovery

Every changed owner becomes backup-dirty. Invalidate old ciphertext-verification
and companion-presence claims so a listed old sidecar cannot satisfy a new
custody claim. Upload and verify the new ciphertext through ADR-0036's immutable
object bindings before acknowledging a new manifest generation. Preserve every
object and key obligation belonging to retained versions, conflicts, other
writers or uncertain publication. An incomplete upload leaves durable debt;
local migration completion does not imply a current healthy remote copy.

Preflight must establish that the selected provider/publication path can honor
these obligations. A legacy mutable path cannot silently overwrite the only
recoverable old binding. Where those obligations cannot be met, refuse before
migrating the affected provider-backed objects and explain the actual
capability limitation. Ordinary local-only custody remains local-only; the
operation does not change backup exclusions or choose another provider.

### Public contract and evidence

Expose main-validated preflight, start/resume, cancel and progress/result facts
through the typed IPC registry. The renderer supplies intent, not keys, storage
paths or authority to relabel custody. Audit records use object/key references,
counts and approved classifications; they contain no plaintext metadata, key
material or passwords. Existing disclosure and destructive-action contracts
still apply.

The [held-key acceptance plan](../acceptance/Acceptance-Test-Held-Key-Rotation.md)
defines required success, interruption, shared-custody and recovery evidence.
Implementation must cover real runtime wiring, not only a pure re-seal helper.

## Consequences

Historical custody migration becomes an explicit, reviewable operation without
changing ordinary rotation or granting sealing authority to imported keys.
It adds a durable local transition and requires backup/maintenance admission
coordination. Staging and retained remote generations temporarily consume
additional storage. Removing the old local key remains a separate ceremony;
migration cannot revoke copies or keys already held by other devices.
