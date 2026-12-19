#!/bin/bash
# Check before XcodeGen so the source file is included in both app targets.
set -eu
cd "$(dirname "$0")/.."
table=App/Aux/Design/ProviderGlyphPaths.swift
generated=$(/usr/bin/shasum -a 256 "$table")
if [[ ${generated%% *} != 42e530210fe9ebce53e115f3d5c09aa3ca6ae0748f6105811786dba58358487d ]]; then
  echo "The provider table changed. Verify the source icons and generator." >&2
  exit 1
fi
source=App/Aux/Design/ProviderGlyphSupplement.swift
if [[ ! -f "$source" ]]; then
  echo "Missing ProviderGlyphSupplement.swift. Restore the tracked file before building." >&2
  exit 2
fi
actual=$(/usr/bin/shasum -a 256 "$source")
if [[ ${actual%% *} != 65ff7df1a73c1ac088e44562966d693a50d8f18fc87b631b3d35c7a214e206fe ]]; then
  echo "The provider paths changed. Check the vector layers before updating the digest." >&2
  exit 1
fi
