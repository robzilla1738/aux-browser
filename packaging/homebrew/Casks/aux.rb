cask "aux" do
  version "1.0.0,850"
  sha256 "1db5244548f6e5f26d445e25c0588012056d4e96e75e3475b62eff2abc861c17"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
