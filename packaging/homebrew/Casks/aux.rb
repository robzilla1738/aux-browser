cask "aux" do
  version "1.0.0,837"
  sha256 "29633280ed2afdb678ea2d2ea0a0fb14a860e900847029688fd981bc5151a916"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
