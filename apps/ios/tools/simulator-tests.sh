#!/bin/bash
# Runs the app tests, timing benchmarks included, and the UI suite on a new iPhone and iPad simulator, then deletes them.
# GitHub's shared simulators are too slow for these tests, so they run on a Mac: before a release and after changing
# the app's interface or agent. tools/simulator-tests.sh ['iPhone 17' 'iPad Pro 13-inch (M5)' …]
set -euo pipefail
cd "$(dirname "$0")/.."
devices=("$@")
[ ${#devices[@]} -gt 0 ] || devices=('iPhone 17' 'iPad Pro 13-inch (M5)')
runtime=$(xcrun simctl list runtimes iOS -j | python3 -c 'import json, sys; print([r["identifier"] for r in json.load(sys.stdin)["runtimes"] if r["isAvailable"]][-1])')
results=$(mktemp -d)
created=()
cleanup() {
  for udid in "${created[@]}"; do xcrun simctl shutdown "$udid" 2>/dev/null || true; xcrun simctl delete "$udid"; done
}
trap cleanup EXIT
command -v xcodegen >/dev/null || { echo 'Install XcodeGen first: brew install xcodegen' >&2; exit 1; }
bash tools/check-app-inputs.sh
xcodegen generate --quiet
failed=0
for device in "${devices[@]}"; do
  udid=$(xcrun simctl create "Aux tests ($device)" "$device" "$runtime")
  created+=("$udid")
  for scheme in Aux AuxUITests; do
    echo "== $scheme on $device"
    if ! xcodebuild test -scheme "$scheme" -configuration Debug -destination "id=$udid" \
        -derivedDataPath "$results/build" -resultBundlePath "$results/$scheme-$udid.xcresult" \
        -parallel-testing-enabled NO CODE_SIGN_IDENTITY=- -quiet; then
      failed=1
      echo "FAILED: $scheme on $device (results in $results)" >&2
    fi
  done
done
[ $failed = 0 ] && echo 'All simulator tests passed.' && rm -rf "$results"
exit $failed
