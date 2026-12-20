#!/bin/sh
# Builds "Aux Computer Use.app" (arm64, release, unsigned) for the browser bundle.
#   apps/computer-use-helper/build.sh [OUT_DIR]      (default: apps/computer-use-helper/.build/app)
#   apps/computer-use-helper/build.sh --rig [OUT_DIR]  (default: apps/computer-use-helper/.build/rig/app)
# The fixture build uses a separate folder and defines AUX_RIG_START.
# VERSION and BUILD set the bundle version fields.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
brand="$here/../../assets/brand"
if [ "${1:-}" = --rig ]; then
  shift
  set -- "${1:-"$here/.build/rig/app"}" --scratch-path "$here/.build/rig" -Xswiftc -DAUX_RIG_START
fi
out=${1:-"$here/.build/app"}
app="$out/Aux Computer Use.app"
[ $# -eq 0 ] || shift

swift build --package-path "$here" -c release --arch arm64 "$@"
binary=$(swift build --package-path "$here" -c release --arch arm64 "$@" --show-bin-path)/aux-computer-use

if [ -e "$app" ] || [ -L "$app" ]; then rm -rf "$app"; fi
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
sed -e "s/@VERSION@/${VERSION:-1.0.0}/" -e "s/@BUILD@/${BUILD:-1}/" "$here/Bundle/Info.plist" > "$app/Contents/Info.plist"
plutil -lint -s "$app/Contents/Info.plist"
# Keep debug maps with the Swift build products, out of the shipped executable.
xcrun strip -S -o "$app/Contents/MacOS/aux-computer-use" "$binary"
chmod 755 "$app/Contents/MacOS/aux-computer-use"
cp "$brand/Aux.icns" "$app/Contents/Resources/AppIcon.icns"
cp "$brand/slipstream-white.png" "$app/Contents/Resources/SlipstreamMark.png"
cp "$brand/MenuBarIcon.png" "$brand/MenuBarIcon@2x.png" "$app/Contents/Resources/"
printf 'APPL????' > "$app/Contents/PkgInfo"

echo "$app"
shasum -a 256 "$app/Contents/MacOS/aux-computer-use"
