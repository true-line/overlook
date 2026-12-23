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
  is inactive and locked, open it through the normal switcher and complete its
  password or recovery ceremony. After opening it, the clone command asks for
  fresh password authorization with the existing retry and recovery rules.
  Enroll a new destination password at the source anchor policy. Save and read
  back the destination's ADR-0008 recovery file outside both packages before
  sealing the destination master and copying content. Require normal opt-in
  for any device-specific unlock method after the clone is opened.
- Transfer protected albums only through their normal source authorization.
  Ask for a fresh owner password per album through an operation-scoped release
  that closes when cloning finishes. Give each clone album a distinct new
  password, album key, recovery slot and opaque media references. Keep protected
  metadata and media inside the protected domain, including while staged. Existing
  disclosure and export rules apply after opening. Refuse nondelegable scoped
  or native interop data and in-progress changes to album protection. A completed
  clone contains the complete authorized snapshot.

### Snapshot and backup

- Copy the authoritative library data for a consistent source snapshot. Preserve
  originals, metadata, edits, album structure, favorites, Original flags, and
  library-scoped settings. Rebuild derived indexes and disposable caches in the
  clone. Provider credentials, sync baselines, pending publications, and active
  operation journals stay with the source.
- For an inactive source, hold its normal per-library lock and open a private
  encrypted copy of the catalog and its WAL. SQLite can create or update
  shared-memory files even with a read-only connection. The private copy is
  removed on close or at app startup after an interruption.
- Prepare and verify destination objects through the library's established
  storage and custody APIs. Keep media encrypted during staging and verify the
  committed destination can read every required original under its own custody.
  Reset backup bookkeeping so the clone's first backup writes into its own
  namespace. Preserve the user's explicit backup coverage settings.
- Recover remote-only originals directly into clone-owned staging when the
  source's existing custody record authorizes the provider, account, and remote
  home. Read and authenticate the source object, then seal and verify it under
  the clone's fresh key. Leave source custody records and remote objects intact.
  A missing original, unbound custody, or unavailable account aborts staging.
  Protected ciphertext requires verified local custody because its per-object
  ledger has no provider-account binding for an independent transfer. Use the
  normal authorized rehydrate flow to make those objects available first.
  Protected storage is counted only after owner authentication.

### Staging and registration

- Keep staging on the destination volume and use a main-owned journal with the
  source snapshot, destination identity, paths, and operation state. Exclude
  staging and incomplete final directories from normal open and registration.
- Use the native destination picker, preflight capacity, and exclusively reserve
  a package with a name derived from the clone identity. Keep its catalog under
  a staging name and the package marked pending. Verify the staged catalog,
  content, and custody before atomically renaming the catalog to `library.db`.
  The new registry entry is the commit point. Clear the pending marker after
  that commit and offer to open the clone through the usual switch flow.
- Before registration, cancellation and failure leave the source usable and
  allow the user to resume or discard staging. After a crash, require any
  needed authorization again and verify the journal and staged data before
  resuming. Reconcile an interrupted registry commit against the journal and
  registry before exposing the clone. Relaunching a locked or protected copy
  before registration requires a fresh credential ceremony and starts a new
  staging identity from the source. The main-owned journal contains no passwords.
  An exported key from the interrupted attempt stays at the user-selected path
  and is never overwritten by the new attempt.

## Consequences

The source and clone can be edited and backed up independently. Cloning requires
space for a full independent copy and may require multiple authorization steps.
Validation covers active and inactive sources, protected content, offloaded
originals under the selected policy, removable destinations, cancellation, and
restart at each staging and registration boundary.
