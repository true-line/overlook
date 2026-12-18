# Startup Library Recovery Acceptance Test

Issue: [#1583](https://github.com/true-line/overlook/issues/1583)

Contract: ADR-0017 §1/§5 and ADR-0022 §6. An unavailable startup selection is never an implicit new library or cloud restore.

## Automated evidence

- `tests/library/startup-library-recovery.test.ts` uses real filesystem and registry state for registered/unregistered Open, encrypted Create, Retry, picker cancellation, failed choices, foreign-lock refusal, missing/empty/non-file databases, fresh profiles, interrupted activation and a damaged registry.
- `tests/library/startup-library-probe.test.ts` authenticates real encrypted databases and complete wrapped-key sets read-only. Corrupt registered/unregistered choices cannot change the selection or data, missing custody cannot mint replacements, nonce migrations are not persisted, locked/keychain-unavailable targets retain their custody boundary, and foreign leases remain intact. A missing device-wrapped master preserves the existing key-import route, also exercised end to end by `tests/e2e/keys-recovery.spec.ts`. The recovery tests exercise a missing destination through a symlinked parent and Electron's dismissal-to-`cancelId` contract.
- `tests/e2e/startup-library-recovery.spec.ts` disconnects a selected library or corrupts its nonempty database, then runs the real desktop startup through Open and Create. It checks usable content, retention of the original entry/data, and selection after relaunch. A separate malformed-registry case launches the desktop entry point and verifies the intended error is reached before appearance/theme settings can resolve a library. Native-dialog choices and the error sink use unpackaged-only harness fixtures; actual package selection and OS dismissal still require the packaged manual check.

## Packaged manual check

1. Open a library on removable or network storage. Quit, disconnect the volume, and launch Overlook. Confirm **Library unavailable** offers **Open another library…**, **Create new library…**, **Retry**, and **Quit**, with no mandatory exit after acknowledging an error.
2. Cancel each picker and select a non-library folder or a library with a corrupt nonempty database. Confirm recovery stays available and a failed target does not become the saved selection. In the real macOS Open picker, select a `.overlooklibrary` package and a legacy directory. Confirm both can be chosen and open with their own settings/provider and app-lock boundary. A protected target still requires its password; a foreign advisory lock refuses the target.
3. Repeat the unavailable startup, choose Create, and select a new location/name. Confirm the encrypted empty library opens. Try the registered missing location, including through a symlink/alias to its existing parent: refuse before creating any files or keys there. Never delete or replace the missing entry or its remote namespace.
4. Reconnect the original volume and choose Retry. Confirm the original library opens with its original identity/content. Relaunch after Open/Create and confirm the explicitly selected library opens.
5. Repeat with a deleted library directory and with its database missing or empty while the directory remains. Confirm recovery is offered rather than fresh-profile onboarding. Restore the original files afterward; no key replacement or automatic cloud restore should have occurred.
6. Press Escape or dismiss the chooser, cancel pickers, and choose failing destinations repeatedly. Confirm recovery stays available; only explicitly choosing Quit closes the app. Check normal first-run onboarding and existing interrupted-activation/relocation recovery still work.
7. Separately supply a damaged `libraries.json`. Confirm it is reported as registry damage and left byte-for-byte unchanged; no automatic reset, library creation or security bypass is permitted.
