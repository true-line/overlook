#!/usr/bin/env bash
set -euo pipefail

if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted || "$(uname -s)" != Darwin ]]; then
  echo 'The clone acceptance Keychain and disk image require a disposable GitHub-hosted macOS runner.' >&2
  exit 1
fi

fixture_root=$(mktemp -d "$RUNNER_TEMP/overlook-clone.XXXXXXXX")
fixture_root=$(cd "$fixture_root" && pwd -P)
keychain="$fixture_root/overlook-fixture.keychain-db"
image="$fixture_root/overlook-fixture.sparseimage"
mount="$fixture_root/mount"
exfat_image="$fixture_root/overlook-exfat.sparseimage"
exfat_mount="$fixture_root/exfat-mount"

attached_device() {
  /usr/bin/hdiutil info | awk -v image="$1" '
    /^image-path/ { found = index($0, image) }
    found && /^\/dev\/disk/ && !seen++ { print $1 }
  '
}

# System services can briefly hold a volume after its last use. A failed eject
# can also leave it unmounted, so find the device again before each attempt.
detach_image() {
  local attached attempt
  for attempt in 1 2 3 4 5 6; do
    attached=$(attached_device "$1") || return
    [[ -n "$attached" ]] || return 0
    /usr/bin/hdiutil detach "$attached" && return
    sleep 5
  done
  return 1
}

cleanup() {
  detach_image "$image" || return
  detach_image "$exfat_image" || return
  /usr/bin/security delete-keychain "$keychain" 2>/dev/null || true
  rm -rf "$fixture_root"
}
trap cleanup EXIT

keychain_password=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')
/usr/bin/security create-keychain -p "$keychain_password" "$keychain"
/usr/bin/security set-keychain-settings -lut 3600 "$keychain"
/usr/bin/security unlock-keychain -p "$keychain_password" "$keychain"
/usr/bin/security list-keychains -d user -s "$keychain"
/usr/bin/security default-keychain -d user -s "$keychain"
unset keychain_password

mkdir "$mount" "$exfat_mount"
/usr/bin/hdiutil create -size 256m -type SPARSE -fs APFS -volname OverlookCloneFixture "$image"
/usr/bin/hdiutil attach "$image" -mountpoint "$mount" -nobrowse
# hdiutil's direct ExFAT formatting fails on some hosted runtimes. Only
# format the whole virtual device returned by attaching this fresh image.
/usr/bin/hdiutil create -size 256m -type SPARSE -layout NONE "$exfat_image"
/usr/bin/hdiutil attach -nomount -plist "$exfat_image" > "$fixture_root/exfat-attach.plist"
device=$(/usr/libexec/PlistBuddy -c 'Print :system-entities:0:dev-entry' "$fixture_root/exfat-attach.plist")
[[ "$device" =~ ^/dev/disk[0-9]+$ ]]
/usr/sbin/diskutil info -plist "$device" > "$fixture_root/exfat-device.plist"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :VirtualOrPhysical' "$fixture_root/exfat-device.plist")" == Virtual ]]
/usr/sbin/diskutil eraseDisk ExFAT OVLEXFAT MBRFormat "$device"
detach_image "$exfat_image"
/usr/bin/hdiutil attach "$exfat_image" -mountpoint "$exfat_mount" -nobrowse
export OVERLOOK_CLONE_DISK_IMAGE="$image" OVERLOOK_CLONE_DISK_MOUNT="$mount"
export OVERLOOK_CLONE_UNSUPPORTED_MOUNT="$exfat_mount"
npm run test:e2e:inner -- tests/e2e/library-clone.spec.ts
