cask "aux" do
  version "1.0.0,834"
  sha256 "29a531327a6555b3a5bb61d75a83fd01e41104d378d7af85b4ed866326eaf0d6"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
