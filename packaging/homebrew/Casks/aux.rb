cask "aux" do
  version "1.0.0,841"
  sha256 "3c0c0829e489d59f16e66ce88e7941c025c6c9251c10906c203d0c2b3c23bf3a"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
