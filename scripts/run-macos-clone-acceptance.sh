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
exfat_device=''

cleanup() {
  if /sbin/mount | grep -Fq " on $mount ("; then
    /usr/bin/hdiutil detach "$mount" || return
  fi
  if /sbin/mount | grep -Fq " on $exfat_mount ("; then
    /usr/bin/hdiutil detach "$exfat_mount" || return
  elif [[ -n "$exfat_device" ]]; then
    /usr/bin/hdiutil detach "$exfat_device" || return
  fi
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
exfat_device="$device"
/usr/sbin/diskutil eraseDisk ExFAT OVLEXFAT MBRFormat "$exfat_device"
/usr/bin/hdiutil detach "$exfat_device"
exfat_device=''
/usr/bin/hdiutil attach "$exfat_image" -mountpoint "$exfat_mount" -nobrowse
export OVERLOOK_CLONE_DISK_IMAGE="$image" OVERLOOK_CLONE_DISK_MOUNT="$mount"
export OVERLOOK_CLONE_UNSUPPORTED_MOUNT="$exfat_mount"
npm run test:e2e:inner -- tests/e2e/library-clone.spec.ts
