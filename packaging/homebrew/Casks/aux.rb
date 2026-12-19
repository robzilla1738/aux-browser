cask "aux" do
  version "1.0.0,833"
  sha256 "d4d1448118354c05b0bb126c5c0480698d026d0a459c14446fd7f6a6159e325e"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
