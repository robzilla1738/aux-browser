#!/bin/bash
# Runs the app tests, timing benchmarks included, and the UI suite on a new iPhone and iPad simulator, and on an iPhone
# Duo when Xcode has its runtime, then deletes them.
# GitHub's shared simulators are too slow for these tests, so they run on a Mac: before a release and after changing
# the app's interface or agent. tools/simulator-tests.sh ['iPhone 17' 'iPad Pro 13-inch (M5)' …]
set -euo pipefail
cd "$(dirname "$0")/.."
devices=("$@")
# The newest runtime that can run a device. iPhone Duo has a runtime of its own, which no other device can use.
runtime_for() {
  xcrun simctl list runtimes iOS -j | python3 -c '
import json, sys
fits = [r["identifier"] for r in json.load(sys.stdin)["runtimes"]
        if r["isAvailable"] and any(sys.argv[1] in (d["name"], d["identifier"]) for d in r.get("supportedDeviceTypes", []))]
print(fits[-1] if fits else "")' "$1"
}
if [ ${#devices[@]} -eq 0 ]; then
  devices=('iPhone 17' 'iPad Pro 13-inch (M5)')
  if [ -n "$(runtime_for 'iPhone Duo')" ]; then
    devices+=('iPhone Duo')
  else
    echo 'Skipping iPhone Duo: Xcode has no simulator runtime for it.' >&2
  fi
fi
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
  runtime=$(runtime_for "$device")
  [ -n "$runtime" ] || { echo "No installed iOS runtime can run $device." >&2; exit 1; }
  udid=$(xcrun simctl create "Aux tests ($device)" "$device" "$runtime")
  created+=("$udid")
  for scheme in Aux AuxUITests; do
    echo "== $scheme on $device"
    # The other UI tests expect an ordinary iPhone's screen, and XCTest can't turn or photograph an unfolded Duo.
    only=()
    if [ "$scheme $device" = 'AuxUITests iPhone Duo' ]; then only=(-only-testing:AuxUITests/DuoLayoutUITests); fi
    if ! xcodebuild test -scheme "$scheme" -configuration Debug -destination "id=$udid" \
        -derivedDataPath "$results/build" -resultBundlePath "$results/$scheme-$udid.xcresult" \
        -parallel-testing-enabled NO CODE_SIGN_IDENTITY=- -quiet ${only[@]+"${only[@]}"}; then
      failed=1
      echo "FAILED: $scheme on $device (results in $results)" >&2
    fi
  done
done
[ $failed = 0 ] && echo 'All simulator tests passed.' && rm -rf "$results"
exit $failed
