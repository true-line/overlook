cask "overlook" do
  version "0.87.2"
  sha256 "76d5ca9e5bd2a92aa68edaada0c909e42a7d941f175652b9aa90fdb7385ea5ce"

  url "https://github.com/true-line/overlook/releases/download/v#{version}/Overlook-#{version}-arm64.dmg"
  name "Overlook"
  desc "Privacy-first photo library"
  homepage "https://github.com/true-line/overlook"

  depends_on arch: :arm64, macos: :ventura

  app "Overlook.app"
end
