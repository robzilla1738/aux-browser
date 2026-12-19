#!/bin/sh
# launch.sh: opens Aux as a person would, through LaunchServices, and keeps its output in the guest's logs.
. "$(dirname "$0")/lib.sh"
open -n -a "$app" --stdout "$logs/browser.stdout" --stderr "$logs/browser.stderr" && echo "launched at $(date +%T)"
