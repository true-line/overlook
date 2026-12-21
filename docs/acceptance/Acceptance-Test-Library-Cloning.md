# Library cloning acceptance

Use the unpackaged Electron fixture tests in `tests/e2e/library-clone.spec.ts`.
They use a disposable profile, a separate destination, and test app-lock storage.

1. Open the library switcher and select **Clone library…** from the source row.
   Confirm the default display name, change it, and choose the destination.
2. Confirm required and available space appear before **Clone** becomes
   available. Clone the library and select **Open clone**. Confirm the populated
   grid opens under a new library ID. Confirm the original row still points to
   its original path. Back up the clone to the fixture provider. Confirm its
   distinct remote home was initially empty and the source backup bytes did
   not change.
3. Interrupt publication in the inactive-source fixture. Relaunch with the same
   fixture profile. Confirm **Add Existing** refuses the pending package and
   the source remains registered. Select the interrupted clone and resume. The
   clone becomes visible after successful verification and registry commit.
4. Run `tests/library/clone-engine.test.ts` through the Electron Node runner for
   crash boundaries, unavailable space, corrupt catalogs, and marker ownership.
   Run `tests/library/clone-staging.test.ts` for bound remote fixture reads,
   independently readable originals, cancellation, and failed custody checks.

`tests/crypto/credential-anchor-migration.test.ts` exercises ADR-0017 anchor
migration for existing libraries with synthetic OS storage. It checks ordinary
unlock, credential-store interruption, moved paths, and detached identities.
The migration accesses credential records and leaves media untouched.

Production cloning remains gated. Locked cloning needs an approved destination
credential enrollment and recovery contract. Protected and scoped content needs
an approved complete transfer contract under the destination identity. The
fixture path refuses these sources.
