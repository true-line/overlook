# Startup Library Recovery Acceptance Test

Issue: [#1583](https://github.com/true-line/overlook/issues/1583)

Contract: ADR-0017 §1/§5 and ADR-0022 §6. An unavailable startup selection is never an implicit new library or cloud restore.

## Automated evidence

- `tests/library/startup-library-recovery.test.ts` uses real filesystem and registry state for registered/unregistered Open, encrypted Create, Retry, picker cancellation, failed choices, foreign-lock refusal, missing/empty/non-file databases, fresh profiles, interrupted activation and a damaged registry.
- `tests/e2e/startup-library-recovery.spec.ts` disconnects a selected library by renaming its directory, then runs the real desktop startup through Open and Create. It checks usable content, retention of the missing entry, absence of a replacement at the missing path, and selection after relaunch. Native-dialog choices use unpackaged-only harness fixtures; the normal registry/switch/bootstrap paths run unchanged.

## Packaged manual check

1. Open a library on removable or network storage. Quit, disconnect the volume, and launch Overlook. Confirm **Library unavailable** offers **Open another library…**, **Create new library…**, **Retry**, and **Quit**, with no mandatory exit after acknowledging an error.
2. Cancel each picker and select a non-library folder. Confirm recovery stays available with a useful error. Choose another registered library, and then an unregistered existing library. Confirm it opens normally, with its own settings/provider and app-lock boundary. A protected target still requires its password; a foreign advisory lock refuses the target.
3. Repeat the unavailable startup, choose Create, and select a new location/name. Confirm the encrypted empty library opens. Try the registered missing location instead: refuse before creating any files or keys there. Never delete or replace the missing entry or its remote namespace.
4. Reconnect the original volume and choose Retry. Confirm the original library opens with its original identity/content. Relaunch after Open/Create and confirm the explicitly selected library opens.
5. Repeat with a deleted library directory and with its database missing or empty while the directory remains. Confirm recovery is offered rather than fresh-profile onboarding. Restore the original files afterward; no key replacement or automatic cloud restore should have occurred.
6. Cancel or choose a failing destination repeatedly. Confirm only explicitly choosing Quit closes the app. Check normal first-run onboarding and existing interrupted-activation/relocation recovery still work.
7. Separately supply a damaged `libraries.json`. Confirm it is reported as registry damage and left byte-for-byte unchanged; no automatic reset, library creation or security bypass is permitted.
