# ADR-0038: Independent Library Cloning

## Status

Proposed for [#687](https://github.com/true-line/overlook/issues/687).

## Context

An Overlook library owns its catalog, encrypted media, app-lock custody, and
backup namespace. The copied-library rule in [ADR-0017](./ADR-0017-Multi-Library-Registry-Keying-And-Lifecycle.md)
detaches a discovered directory by giving it a fresh library ID. A locked
copy follows the documented recovery-required path.
[ADR-0022](./ADR-0022-Library-Relocation-And-Registry-Path-Rewrite.md) governs
relocation of one existing library. Its destination retains the source's identity
and custody. The in-app **Clone library…** operation needs a separate contract for
creating an independent library from a verified snapshot.

## Proposed decision

### Identity and authorization

- Mint a new library ULID and use the ordinary new-library provisioning path for
  the destination. Give the clone independent key custody and an empty backup
  namespace. Preserve the source's registry entry, backup configuration, and
  credentials.
- Obtain source authority through the normal open and unlock path. If the source
  needs a password or recovery, complete that ceremony before reading protected
  data. Apply the accepted recovery-required behavior for a discovered locked
  copy. For a clone created in the app, require explicit destination app-lock
  setup for a locked source and provision its authority under the new ULID before
  registration. Require the user to enroll any device-specific unlock method
  through the standard flow.
- Transfer protected albums only through their normal source authorization.
  Preserve their protection in the clone with independent destination
  credentials. Refuse the clone if required authority is missing, expires, or
  cannot be established. Treat nondelegable shared custody the same way. A
  completed clone contains the complete authorized snapshot.

### Snapshot and backup

- Copy the authoritative library data for a consistent source snapshot. Preserve
  originals, metadata, edits, album structure, favorites, Original flags, and
  library-scoped settings. Rebuild derived indexes and disposable caches in the
  clone. Provider credentials, sync baselines, pending publications, and active
  operation journals stay with the source.
- Prepare and verify destination objects through the library's established
  storage and custody APIs. Keep media encrypted during staging and verify the
  committed destination can read every required original under its own custody.
  Reset backup bookkeeping so the clone's first backup writes into its own
  namespace. Preserve the user's explicit backup coverage settings.
- **Open choice for remote-only originals.** Either recover every required
  original directly into clone-owned staging through the source's existing
  authorized recovery path, or require verified local originals before
  cloning. In either case the clone uses only its own local custody at
  registration and a missing original prevents registration.

### Staging and registration

- Keep staging on the destination volume and use a main-owned journal with the
  source snapshot, destination identity, paths, and operation state. Exclude
  staging and incomplete final directories from normal open and registration.
- Use the native destination picker, preflight capacity, and reject path
  collisions. Verify the destination catalog, content, and custody before
  activation. Activate by renaming the staged directory and then atomically
  registering the new library. Offer to open it through the usual switch flow.
- Before registration, cancellation and failure leave the source usable and
  allow the user to resume or discard staging. After a crash, require any
  needed authorization again and verify the journal and staged data before
  resuming. Reconcile an interrupted registry commit against the journal and
  registry before exposing the clone.

The current OS credential anchor store uses a path-based account. The clone
requires the ULID-keyed account specified in ADR-0017. Exercise the existing
library migration and normal recovery behavior before enabling the clone
flow. An identity or authority mismatch must stay on the normal recovery path.

## Consequences

The source and clone can be edited and backed up independently. Cloning requires
space for a full independent copy and may require multiple authorization steps.
Validation covers active and inactive sources, protected content, offloaded
originals under the selected policy, removable destinations, cancellation, and
restart at each staging and registration boundary.
