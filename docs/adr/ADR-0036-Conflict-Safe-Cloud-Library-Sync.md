# ADR-0036: Conflict-Safe Cloud Library Sync

## Status

Accepted (2026-12-05, #1561; the owner's explicit instruction is to keep
Sync & Open writing to the same pCloud library with conflict handling).
Amends the single-writer assumption in
[ADR-0007](./ADR-0007-Backup-Format-And-Offload.md) and pCloud publication in
[ADR-0009](./ADR-0009-Cloud-Recovery-Bootstrap-And-Manifest-V2.md).

## Context

A restored catalog is a snapshot, not proof that the remote library has not
advanced. The source-provider ban introduced with #1549 prevents lost updates
by disabling the requested product behavior. A read/check followed by a normal
upload is also insufficient: two devices can pass that check before either
writes. Cancellation does not prove that a remote write stopped.

pCloud's upload API overwrites existing files. Its documented `copyfile`
`noover=1` operation instead refuses an existing destination. We will use that
atomic create-if-absent boundary, not an expiring client-side lock or an
unconditional upload masquerading as compare-and-swap.

## Decision

### Same library, same provider

Sync & Open retains the source library identity and pCloud account/root and
participates in ordinary manual/automatic synchronization. Existing source
markers are migrated into a version-bound sync checkpoint, not treated as a
permanent write prohibition. A restored device keeps a fresh sealing key;
received key material never gains local nonce-allocation authority.

### Immutable, conditional publication

Prepare and verify immutable encrypted objects and a complete recovery bundle
before claiming a generation. A bundle binds its manifest, wrapped keys,
original/sidecar/protected object references, library and parent version.
Stable logical manifest paths resolve through the bundle's authenticated
immutable-object map; two writers cannot overwrite each other's ciphertext.
A publication may reuse its authenticated parent's objects or its own verified
staging. Objects needed from an older device frontier are restaged at fresh
physical paths first. Acknowledgement clears staging ownership. Consequently,
cleanup cannot race a new reference to an old, no-longer-retained physical path.

An immutable generation receipt identifies the verified bundle and its parent.
Publishing the receipt uses pCloud's atomic no-overwrite copy to the next
numbered slot. Exactly one contender can claim that slot. A loser reads and
reconciles the winner; it never retries as an unconditional replacement.
Receipts remain as fencing evidence even when older payloads become eligible
for the existing retention policy. A late operation can only create its own
prepared immutable slot or lose to the recorded winner; it cannot replace a
newer bootstrap, manifest or original.

Recovery reads the committed bundle and its own matching bootstrap. The old
mutable bootstrap is legacy input, not the authoritative head of a synchronized
library. Initial adoption binds the legacy generation and fingerprint; a
subsequent legacy-writer change is detected and reconciled, not silently ignored.
All participating writers need the upgraded protocol; unsupported/malformed
claims and unverified object references fail explicitly.

Publication intents, prepared paths, account binding and completion receipts
survive restart. Unknown outcomes are reconciled against the immutable slot
before acknowledgement, cleanup or retry. Cancellation releases callers and
stops subsequent work without claiming an underlying provider operation stopped.
Prepared objects cannot be garbage-collected while an uncertain claim may refer
to them. No temporary publication lock can strand a library after process exit.

### Reconcile against the common base

Persist the authenticated common-base manifest and head fingerprint in encrypted
local state. Before publishing, compare local and remote changes against that
base. Merge independent additions and non-overlapping field changes. Equal
changes coalesce. Different changes to the same field, delete-versus-edit,
identity/custody changes and incompatible schema changes require explicit review.
Do not use timestamps, arrival order or device priority to discard an edit.

Main owns durable conflict items and decisions. The first review surface may
use a main-owned native dialog; a renderer surface sees only an admitted
projection and sends typed decisions. Neither surface supplies authority to
overwrite an unreviewed version. Choices are bound to the reviewed
local version, remote head, library and authorization epoch. A new remote head or
local edit invalidates stale decisions and produces a new analysis. Pause,
cancel, auth failure, account change and restart retain both sides' work.
A conflict is a conflict, not an authentication failure or provider-switch demand.

Applying remote changes preserves original content, edit revisions, variants,
collection membership, local-only coverage/custody and protected authorization.
Map key identities by key reference/version, never by coincident numeric IDs;
never overwrite held material or copy another device's sealing authority.
Duplicate-content imports must preserve valid ciphertext/AAD ownership. Apply
metadata and custody changes through transactional/journaled main seams, with
bounded work and cancellation, and publish only an internally consistent state.
Deletes and original-byte replacement retain their existing explicit ceremony.

### Retention, integrity and compatibility

Each installed writer has a fresh, durable device identity. A cloud bundle
retains each known device's acknowledged version frontier. A device may advance
its own frontier only after its version is committed; a received frontier never
creates local sealing authority. Offload must publish its named custody claim
before removing the last local original. An incoming exclusion cannot advance
the device's frontier until any required local original is safely retrieved.
An offline device's frontier remains a retention reference, not an expiring lease.

Legacy originals remain recovery inputs until their existing writer has migrated
or an explicit retirement ceremony proves its custody obligations are settled.
A retained or uncertain version keeps an exclusion/purge pending; synchronization
must not report the provider copy removed while it is still retained. New sync
never deletes legacy source bytes merely because the latest catalog omits them.

Device-local numeric key ids, envelope ownership, preview addresses, metadata
counters and Activity sequence numbers are storage facts rather than competing
user edits. Stable references and object bindings select their compiled values.
Collection order and membership merge independent additions; conflicting reorders
remain explicit choices. Device-local offload flags do not change another
device's custody posture. The synchronized recovery projection promises verified
provider objects; Sync & Open materializes its complete copy, including protected
objects, while subsequent reconciliation preserves existing local offload state.

Only verified, acknowledged committed versions participate in retention. Keep
objects referenced by retained versions, unresolved conflicts or uncertain
publication. Do not report an exclusion/purge as completed until its actual
remote-custody obligation is settled. Integrity checks and recovery use the same
authenticated version/object bindings as synchronization.

The first implementation targets pCloud and its contract-test adapter. Other
providers do not acquire a pretend conditional-write capability. The Image Trail
v1 contract and its product-role sync resolver remain unchanged; cloud-library
sync uses a separate journal. Plaintext stays in memory or the encrypted catalog;
no provider API receives plaintext photo data, metadata or keys.

### Amendment: scoped metadata custody (#1130)

Schema 17 carries item/space metadata as authenticated sealed documents and
uses opaque references for item-owned originals. Its cloud projection carries
stable key references and versions, not device-local key IDs, private metadata,
or plaintext original hashes. Ordinary libraries retain schema 16 behavior.
Older clients must refuse a schema-17 bundle rather than strip scoped records
and publish an incomplete replacement.

The original and its sealed metadata may retain different scoped key versions
or locally minted writer identities. Editing received metadata uses fresh local
scoped custody when its existing key is held/read-only; it never grants nonce
allocation to received material or rewrites the original. The manifest binds
both original and document identities to the same logical item. A projection
requires all of the item's original, metadata and containing-space custody.
Key removal drops dependent projections; synchronization must not silently
reacquire material deliberately removed on this device. Explicit key import can
restore that local custody.

An item's placeholder, sealed document, key identity and opaque original claim
form one conflict unit. Concurrent versions require an explicit local/cloud
choice; merge must not splice a document from one copy with another copy's
ciphertext or custody. Space documents also merge as indivisible units. Existing
conditional publication, retention, exclusion and stale-review checks apply.

Local and restored item originals retain distinct storage identities even when
their plaintext matches an ordinary original or another item. Reconciliation
can retain verified ciphertext without its scoped key. Only authenticated
documents enter the process-local search projection after custody returns.
Projection/recovery work participates in library cancellation and draining;
the database, keys and library lock remain held until late filesystem work
retires. Cancellation does not impose a fictitious filesystem deadline.

This amendment implements ADR-0032 §2 within private library custody. It adds no
sharing/pairing ceremony or shared-space provider namespace from #518.

## Validation and consequences

### Amendment: registration and unsettled uploads

An installed device conditionally publishes its acknowledged recovery frontier
before uploading new data. Pending local edits remain pending. This prevents an
unregistered writer from creating new provider copies outside another device's
retention evidence while an exclusion is being settled.

A writer's bundle also carries its unsettled staged paths and their logical
objects, separately from verified recovery bindings. Advancing its frontier
either retains those reservations or records their reconciled removal. Other
devices preserve them through that writer's retained frontier. A retained
reservation keeps removal pending for that object while unrelated changes can
continue synchronizing; it never pretends that an unknown upload stopped or
advertises an unverified object as a healthy recovery copy.

Qualify same-library write-back and two-device sequential/concurrent changes;
non-overlapping merge, explicit edit/delete conflicts, stale decisions, nonce/key
collisions, restart, cancellation and late success/failure, offline/auth/account
changes, and recovery/retention. Tests must exercise the provider's no-overwrite
operation and actual runtime wiring, not just a pure conflict detector.

Run cheap gates locally in sequence and heavy qualification in hosted CI. Retain
actual publication/conflict evidence in the PR and acceptance documentation.
Live pCloud checks use a unique synthetic library namespace; no personal account
content is mutated by automated tests.

This adds a versioned publication protocol and durable review state. It avoids a
permanent source-provider ban and does not claim that a check-then-upload sequence
is race-safe. If an adapter cannot honor atomic create-if-absent, it cannot publish
this protocol until that capability is implemented and qualified.

References: [pCloud copyfile](https://docs.pcloud.com/methods/file/copyfile.html),
[pCloud uploadfile](https://docs.pcloud.com/methods/file/uploadfile.html).
