cask "aux" do
  version "1.0.0,847"
  sha256 "861b59f192db87b66b8d699387a47eb22e2e00f7cee7b4a07cef2226c7ca0c6c"

  url "https://withaux.com/downloads/Aux-#{version.csv.first}-#{version.csv.second}.dmg"
  name "Aux"
  desc "Web browser with a built-in agent"
  homepage "https://withaux.com/"

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: :sequoia

  app "Aux.app"
end
