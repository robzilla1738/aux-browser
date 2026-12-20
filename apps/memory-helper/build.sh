#!/bin/sh
# Build aux-memory (release, arm64) with upstream deunicode linked into __TEXT,__deunicode.
#   build.sh [output path]   default .build/aux-memory
#   build.sh --development   separate local helper without compiler debug paths
set -eu
cd "$(dirname "$0")"
tables="$PWD/.build/deunicode.bin"
mkdir -p "$(dirname "$tables")"
python3 - "$tables" <<'PYTHON'
from pathlib import Path
import struct
import sys

source = Path('Resources/deunicode')
pointers = (source / 'pointers.bin').read_bytes()
Path(sys.argv[1]).write_bytes(struct.pack('<I', len(pointers) // 3) + pointers + (source / 'mapping.txt').read_bytes())
PYTHON
if [ "${1:-}" = --development ]; then
  # Swift can retain even the length of an absolute filename in optimized code.
  # Pass source names relative to their directory for checkout-independent fixtures.
  out="$PWD/.build/aux-memory-development"
  cd Sources/AuxMemory
  xcrun swiftc -O -whole-module-optimization -swift-version 5 -module-name AuxMemory \
    -target arm64-apple-macosx15.0 -framework CoreML \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __deunicode -Xlinker "$tables" \
    ./*.swift -o "$out"
  echo "$out"
  exit 0
fi
swift build -c release --arch arm64 \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __deunicode -Xlinker "$tables"
out="${1:-.build/aux-memory}"
# The release executable is also embedded in the signed memory distribution.
xcrun strip -S -o "$out" "$(swift build -c release --arch arm64 --show-bin-path)/aux-memory"
echo "$out"
