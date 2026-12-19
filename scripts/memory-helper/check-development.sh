#!/bin/sh
# Check the local development distribution on an Apple silicon Mac.
set -eu
umask 077
if [ "$#" -ne 2 ]; then
    echo 'Usage: sh scripts/memory-helper/check-development.sh APP_OR_MODEL_DIRECTORY NEW_OUTPUT_DIRECTORY' >&2
    exit 2
fi
if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
    echo 'Use an Apple silicon Mac.' >&2
    exit 1
fi
command -v zstd >/dev/null || { echo 'Install Zstandard first.' >&2; exit 1; }
root=$(cd "$(dirname "$0")/../.." && pwd)
sh "$root/apps/memory-helper/build.sh" --development
python3 -B "$root/scripts/memory-helper/build-distribution.py" \
    --development-model "$1" --unsigned-helper "$root/apps/memory-helper/.build/aux-memory-development" "$2"
export AUX_TEST_MEMORY_DISTRIBUTION
AUX_TEST_MEMORY_DISTRIBUTION=$(cd "$2" && pwd)
cd "$root"
node --test --test-timeout=300000 apps/daemon/test/memory-index.test.mjs apps/daemon/test/memory-seed.test.mjs
