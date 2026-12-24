#!/usr/bin/env bash
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted || "$(uname -s)" != Darwin ]]; then
  echo 'Portable custody evidence requires a disposable GitHub-hosted macOS runner.' >&2
  exit 1
fi

fixture_root=$(mktemp -d "$RUNNER_TEMP/overlook-portable-keychain.XXXXXXXX")
keychain="$fixture_root/overlook-custody.keychain-db"

cleanup() {
  /usr/bin/security delete-keychain "$keychain" 2>/dev/null || true
  rmdir "$fixture_root"
}
trap cleanup EXIT

keychain_password=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
/usr/bin/security create-keychain -p "$keychain_password" "$keychain"
/usr/bin/security set-keychain-settings -lut 3600 "$keychain"
/usr/bin/security unlock-keychain -p "$keychain_password" "$keychain"
/usr/bin/security list-keychains -d user -s "$keychain"
/usr/bin/security default-keychain -d user -s "$keychain"
unset keychain_password

node scripts/verify-portable-custody.mjs
