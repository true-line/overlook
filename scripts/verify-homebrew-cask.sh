#!/usr/bin/env bash
set -euo pipefail

if [[ "${RUNNER_ENVIRONMENT:-}" != github-hosted || "${GITHUB_ACTIONS:-}" != true || \
      "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo 'The cask lifecycle test requires a disposable GitHub-hosted Apple silicon runner.' >&2
  exit 1
fi

export HOMEBREW_NO_AUTO_UPDATE=1
export LC_ALL=C

fixture=$(mktemp -d "$RUNNER_TEMP/overlook-cask.XXXXXXXX")
trap 'rm -rf "$fixture"' EXIT
tap=true-line/overlook
cask=$tap/overlook
source="$fixture/tap"
app_dir="$fixture/Applications"
app="$app_dir/Overlook.app"
plist="$app/Contents/Info.plist"
library="$HOME/Pictures/Homebrew Test.overlooklibrary"
profile="$HOME/Library/Application Support/Overlook"
candidate=Casks/overlook.rb

mkdir -p "$source/Casks" "$app_dir" "$library" "$profile"
printf '%s\n' 'disposable test data' | tee "$fixture/sentinel" "$library/test-data" "$profile/test-data"

verify_preservation() {
  cmp "$fixture/sentinel" "$library/test-data"
  cmp "$fixture/sentinel" "$profile/test-data"
}

verify_app() {
  local expected_version=$1
  test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")" = "$expected_version"
  test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")" = com.zts1.overlook
  test "$(lipo -archs "$app/Contents/MacOS/Overlook")" = arm64
  codesign --verify --deep --strict --verbose=2 "$app"
  spctl --assess --type execute --verbose=4 "$app"
  verify_preservation
}

# The previous signed release provides a real upgrade path on every cask update.
baseline_version=0.87.0
baseline_sha=5c8141096295fa136c4fd41eea6c5bb528ea7f796125da7dd0ad6effedbb4bbd
git -C "$source" init --initial-branch=main
git -C "$source" config user.name 'Overlook Cask Test'
git -C "$source" config user.email 'overlook-cask-test@example.invalid'
sed -E \
  -e "s/^  version \"[^\"]*\"$/  version \"$baseline_version\"/" \
  -e "s/^  sha256 \"[^\"]*\"$/  sha256 \"$baseline_sha\"/" \
  "$candidate" > "$source/$candidate"
git -C "$source" add "$candidate"
git -C "$source" commit -m 'Add baseline cask'

brew tap "$tap" "file://$source"
brew install --cask --require-sha --appdir="$app_dir" "$cask"
verify_app "$baseline_version"

cp "$candidate" "$source/$candidate"
git -C "$source" add "$candidate"
git -C "$source" commit -m 'Update to candidate cask'
# Refresh only the test tap, leaving Homebrew itself and other taps alone.
git -C "$(brew --repository "$tap")" pull --ff-only

cask_info=$(brew info --json=v2 --cask "$cask")
version=$(jq -er '.casks[0].version' <<< "$cask_info")
macos_minimum=$(jq -er '.casks[0].depends_on.macos[">="] | select(length == 1) | .[0]' <<< "$cask_info")
brew upgrade --cask --require-sha --appdir="$app_dir" "$cask"
verify_app "$version"
declared_minimum=$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$plist")
test "${declared_minimum%%.*}" = "$macos_minimum"

brew uninstall --cask "$cask"
test ! -e "$app"
verify_preservation

brew install --cask --require-sha --appdir="$app_dir" "$cask"
verify_app "$version"
brew uninstall --cask "$cask"
test ! -e "$app"
verify_preservation
