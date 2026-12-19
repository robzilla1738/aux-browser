#!/bin/sh
# Build a test distribution from the model in a verified release, without installing Aux.
set -eu
umask 077
if [ "$#" -ne 1 ] || [ -e "$1" ]; then
    echo 'Usage: sh scripts/memory-helper/check-release.sh NEW_OUTPUT_DIRECTORY' >&2
    exit 2
fi
if [ "$(uname -s)-$(uname -m)" != Darwin-arm64 ]; then
    echo 'Use an Apple silicon Mac.' >&2
    exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
archive=Aux-1.0.0-833.zip
digest=fc60cf2d82a9fc1fb06aca4c757750238be1d3b8e6f9f338d0d2249355028d42
(
    cd "$tmp"
    curl --proto '=https' --fail --location --silent --show-error --retry 2 \
        --output "$archive" "https://withaux.com/downloads/$archive"
    printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 -c -
    unzip -q "$archive" 'Aux.app/Contents/Resources/aux/memory-distribution/models/*'
)
exec_dir=$(cd "$(dirname "$0")" && pwd)
sh "$exec_dir/check-development.sh" "$tmp/Aux.app" "$1"
