#!/bin/bash
# The phone's post-quantum service roots (RemoteServiceTrust.build) are Aux's own (packages/service-channel/roots.ts):
# the same addresses, roots and minimum epochs, in the same order. With --release, the production api and relay
# addresses must also have a root, so no release ships a phone that talks to Aux in the plain.
#
#   tools/check-service-roots.sh [--release] <Aux checkout> [RemoteServiceChannel.swift]
#
# A Release build of the app runs it (project.yml), against $(AUX_REPO), the monorepo root by default.
set -euo pipefail

release=false
if [[ ${1:-} == --release ]]; then release=true; shift; fi
[[ $# -ge 1 ]] || { echo "usage: $0 [--release] <Aux checkout> [RemoteServiceChannel.swift]" >&2; exit 64; }
roots="$1/packages/service-channel/roots.ts"
swift="${2:-$(cd "$(dirname "$0")/.." && pwd)/Packages/AuxKit/Sources/AuxRemote/RemoteServiceChannel.swift}"

fail() { echo "error: service roots: $*" >&2; exit 1; }
[[ -f $roots ]] || fail "no $roots (set AUX_REPO to the repository root)"
[[ -f $swift ]] || fail "no $swift"

# Prints `base root epoch` per record between the lines matching $2 and $3, refusing any line it can't read.
records() {
  local file=$1 start=$2 end=$3 pattern=$4 inside=false line count=0
  while IFS= read -r line || [[ -n $line ]]; do
    if ! $inside; then [[ $line =~ $start ]] && inside=true; continue; fi
    [[ $line =~ $end ]] && { [[ $count -gt 0 ]] || fail "no records in $file"; return 0; }
    [[ $line =~ ^[[:space:]]*(//.*)?$ ]] && continue
    [[ $line =~ $pattern ]] || fail "can't read this record in $file: $line"
    local root=${BASH_REMATCH[3]:-null} epoch=${BASH_REMATCH[5]:-1}
    [[ $epoch -ge 1 ]] || epoch=1
    echo "${BASH_REMATCH[1]} $root $epoch"
    count=$((count + 1))
  done < "$file"
  fail "no record list in $file"
}

ours=$(records "$swift" 'static let build = RemoteServiceTrust\(\[$' '^[[:space:]]*\]\)$' \
  '^[[:space:]]*try! Record\(base: "([^"]+)", root: (nil|"([A-Za-z0-9_-]+)")(, minimumEpoch: ([0-9]+))?\),$')
theirs=$(records "$roots" 'SERVICE_TRUST: readonly TrustRecord\[\] = \[$' '^\];$' \
  "^[[:space:]]*\{base: '([^']+)', root: (null|'([A-Za-z0-9_-]+)')(, minimumEpoch: ([0-9]+))?\},\$")

[[ $ours == "$theirs" ]] || fail "RemoteServiceTrust.build differs from $roots:
$(diff <(echo "$theirs") <(echo "$ours") || true)"

if $release; then
  for base in https://api.withaux.com https://relay.withaux.com; do
    root=$(awk -v base="$base" '$1 == base { print $2 }' <<< "$ours")
    [[ -n $root && $root != null ]] || fail "$base has no root: a release would reach it in the plain"
  done
fi
echo "service roots match $roots$($release && echo ', production pinned')"
