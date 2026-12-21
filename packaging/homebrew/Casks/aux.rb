cask "aux" do
  version "1.0.0,843"
  sha256 "d6ff1276ff56c8c2aeb3cad08f797d99cecb42670d8dd16180fa8359b287de11"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
