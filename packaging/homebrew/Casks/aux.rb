cask "aux" do
  version "1.0.0,845"
  sha256 "8c1d8b7ca2ad58c658e4d0d31b2dccbdb26593b0427adbec69b753e2ce3fc25b"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
