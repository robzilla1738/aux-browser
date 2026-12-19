#!/bin/sh
# Usage: tools/make-app-icon.sh <directory containing assets/app-icons/render.html>
# The renderer is a separately supplied artwork input. The app already includes its PNG.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
aux=${1:?"Supply the directory containing assets/app-icons/render.html"}
render="$aux/assets/app-icons/render.html"
out="$here/App/Aux/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"
chrome="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
[ -f "$render" ] || { echo "No icon renderer at $render" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
"$chrome" --headless --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=1024,1024 \
  --default-background-color=00000000 --virtual-time-budget=60000 --user-data-dir="$work/profile" \
  --screenshot="$work/icon.png" "file://$render?v=obsidian&e=aurora&m=bleed" >/dev/null 2>&1
# App Store icons must be opaque; the full-bleed tile paints every pixel.
sips -g hasAlpha "$work/icon.png" | grep -q 'hasAlpha: no' || { echo "Rendered icon has an alpha channel" >&2; exit 1; }
cp "$work/icon.png" "$out"
sips -g pixelWidth -g pixelHeight "$out"
