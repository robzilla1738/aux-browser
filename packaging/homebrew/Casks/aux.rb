cask "aux" do
  version "1.0.0,839"
  sha256 "e5a9404ccb2c0952e8598a5e0b1f0304b6532622cc3b05d1cca3c7de093c787d"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
