# Library cloning acceptance

Use the unpackaged Electron fixtures in `tests/e2e/library-clone.spec.ts`.
They use a disposable profile, a separate destination, and synthetic media
and backup data.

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
   The local fixture uses an inactive source with a bound, offloaded original.
   Confirm the clone has a local original and the source package and remote
   backup retain their original bytes.
4. Open a locked source. Protect a fixture album, relock it, and start a clone.
   Confirm the wizard requires the current app password and each protected
   album password, a new destination app password and protected album passwords,
   and an independent recovery key export. Confirm the clone initially opens
   locked. Unlock it with the destination password, verify the protected
   album stays hidden until its new password is used, then switch to the source
   and confirm its existing app and album passwords still work.
5. Run `tests/library/clone-engine.test.ts` through the Electron Node runner for
   crash boundaries, a capacity refusal followed by successful retry, a changed
   volume identity, ambiguous credential writes, corrupt catalogs, marker
   ownership, and upgrade of a private copy of an inactive legacy catalog.
   Run `tests/library/clone-staging.test.ts` for bound remote fixture reads,
   independently readable originals, cancellation, and failed custody checks.

`tests/crypto/credential-anchor-migration.test.ts` exercises ADR-0017 anchor
migration for existing libraries with synthetic OS storage. It checks ordinary
unlock, credential-store interruption, moved paths, and detached identities.
The migration accesses credential records and leaves media untouched.

For a native-store and removable-volume check, repeat the locked and protected
case with a disposable library and a removable drive on macOS and Windows.
Export the destination recovery key to a separate volume. Close and reconnect
the package, reopen through the switcher, and verify the destination password
and recovery key through the ordinary app-lock recovery view. For source
custody that cannot be proved, verify cloning fails before registration.

Hosted macOS and Windows x64 also clone a locked library to a disk image using
the OS credential store, restart it, and recover it through the lock screen.
The images cover APFS on macOS and NTFS, exFAT, and FAT32 on Windows. They detach
the image after a crash, refuse registration while it is absent, and resume
after remount. On macOS, a separate writable exFAT image exercises the
unsupported-destination check. Choosing that volume must direct the user to
APFS, keep **Clone** disabled, and leave no package or pending journal. The
Windows FAT-family fixtures also check that two concurrent
publications preserve exactly one complete ciphertext and that a protected
original, both preview derivatives, and its imported XMP companion survive
cloning and open under the destination’s independent custody. FAT32 limits each file
to 4 GiB minus one byte, including its encryption envelope. Confirm the dialog
refuses an oversized file before copying when the size is known. Physical USB
disconnects and device-specific biometric enrollment need a separate check on
authorized disposable hardware. The physical macOS qualification uses APFS.
For Touch ID, use a privately provisioned build containing the clone feature
in a disposable macOS login with Touch ID enrolled. The unit fixture
simulates a missing or replaced destination by moving its directory.

The hosted Electron fixtures record total clone time and sampled IPC round-trip
latency while a synthetic copy runs. The timing artifact is informational.
