cask "overlook" do
  version "0.87.1"
  sha256 "43a719bd255ae3afbe7870f083ff8afbd4e9fda974520603855a2049de940caf"

  url "https://github.com/true-line/overlook/releases/download/v#{version}/Overlook-#{version}-arm64.dmg"
  name "Overlook"
  desc "Privacy-first photo library"
  homepage "https://github.com/true-line/overlook"

  depends_on arch: :arm64, macos: :ventura

  app "Overlook.app"
end
