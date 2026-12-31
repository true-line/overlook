# Overlook

Overlook — a privacy-first desktop photo library app (Electron + React 18 + Vite;
see [ADR-0003](docs/adr/ADR-0003-Desktop-Stack.md)).

## Install with Homebrew

Overlook’s Homebrew cask installs the signed prerelease for Apple silicon Macs.
The app requires macOS 13 Ventura or later.

```sh
brew tap true-line/overlook https://github.com/true-line/overlook.git
brew install --cask true-line/overlook/overlook
```

If you installed Overlook from the DMG, quit it and move the existing
`Overlook.app` out of Applications before running the install command.

Run `brew update` and `brew upgrade --cask true-line/overlook/overlook` to get a
new cask version. If Overlook is already open, quit it before upgrading. To remove
the app, run `brew uninstall --cask true-line/overlook/overlook`. Your libraries
and app settings stay on disk.

## Local development

Requires the Node version pinned in [`.nvmrc`](.nvmrc) (`nvm use` picks it up).

```sh
nvm use
npm ci
npm run dev   # opens the Electron window with renderer HMR
```

### Scripts

| Script                     | Purpose                                                         |
| -------------------------- | --------------------------------------------------------------- |
| `npm run dev`              | Electron with HMR renderer + main relaunch (`electron-vite`)    |
| `npm run typecheck`        | Type-check all processes (root + main/preload/renderer)         |
| `npm run lint`             | Pins + file sizes + ESLint + cycles + dead code + type coverage |
| `npm run lint:package`     | Exact version pins in package.json (no ranges)                  |
| `npm run lint:new-files`   | 800-line budget for files new on the branch                     |
| `npm run lint:cycles`      | madge — zero circular imports in `src/`                         |
| `npm run lint:dead`        | knip — dead code, unused exports/dependencies                   |
| `npm run lint:types`       | type-coverage floor (`--at-least 99.8 --strict`)                |
| `npm run format`           | Format all files with Prettier                                  |
| `npm run format:check`     | Fail on formatting violations (CI gate)                         |
| `npm run test`             | Typecheck, compile tests, run `node --test`                     |
| `npm run test:cov`         | `test` under c8 with the `.c8rc.json` coverage floor            |
| `npm run coverage:summary` | Render c8 totals vs. floor (CI step summary)                    |
| `npm run build`            | Bundle main/preload/renderer to `out/` (`electron-vite build`)  |
| `npm run ci`               | Full local gate suite — mirrors the CI workflow                 |
| `npm run test:e2e`         | Playwright E2E (builds app via global-setup)                    |

## Testing

Unit tests live in `tests/` and run against compiled JS (image-trail's compile-then-run model:
`tsconfig.test.json` emits `src/` + `tests/` to `.test-dist/`, then `node --test` runs the
output — no loader magic). Renderer DOM tests live in `tests/dom/`; their renderer-scoped
TypeScript project emits to `.test-dist-dom/`, then `node --import` installs happy-dom and a
CSS-module hook before `node --test` runs them. `test`, `test:dom`, and `test:cov` include the
DOM lane. Coverage floors in `.c8rc.json` ratchet **upward only**.
