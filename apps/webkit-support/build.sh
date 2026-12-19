#!/bin/bash
set -euo pipefail
if [[ "$#" -ne 2 || "$2" != "--unsigned" ]]; then
    echo "Usage: bash build.sh OUTPUT_DIRECTORY --unsigned" >&2
    exit 2
fi
mkdir -p "$1"
module="$(cd "$1" && pwd)/AuxWebKit.dylib"
if [[ -e "$module" || -L "$module" ]]; then
    echo "Use a new directory to preserve the previous bridge." >&2
    exit 1
fi
cd "$(dirname "$0")"
# AuxWebKit.h is the browser's own header, in the Chromium overlay.
api="$(cd ../../chromium/tree/overlay/chrome/browser/aux && pwd)"
xcrun --sdk macosx clang -std=gnu23 -dynamiclib -O2 -arch arm64 -mmacosx-version-min=15.0 \
  -Wall -Wextra -Werror -Wno-unused-parameter -fobjc-arc -fblocks -fvisibility=hidden -I "$api" \
  -install_name @rpath/AuxWebKit.dylib -Wl,-exported_symbol,_AuxWebKitV1 \
  -framework AppKit -framework WebKit AuxWebKit.m AuxWKDownload.m AuxWKExtensions.m -o "$module"
