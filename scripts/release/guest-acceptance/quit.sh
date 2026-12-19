#!/bin/sh
# quit.sh: quits Aux with SIGINT to the browser process, as a person's Quit does (never SIGTERM or SIGKILL), and
# waits up to 40 s for the browser and every daemon that was listening to be gone.
# Last line: QUIT: PASS <seconds> or QUIT: FAIL <why>.
. "$(dirname "$0")/lib.sh"
pid=$(browser_pid); daemons=$(listeners)
echo "browser pid ${pid:-none}, daemon listeners $(echo $daemons)"
[ -n "$pid" ] || { echo "QUIT: FAIL Aux is not running"; exit 0; }
kill -INT "$pid" && echo "sent SIGINT to $pid at $(date +%T)"
for s in $(seq 1 40); do
  sleep 1
  [ -z "$(browser_pid)" ] && [ -z "$(listeners)" ] || continue
  alive=""; for d in $daemons; do kill -0 "$d" 2>/dev/null && alive="$alive $d"; done
  [ -z "$alive" ] && { echo "QUIT: PASS ${s}s"; exit 0; }
  echo "QUIT: FAIL daemon still alive after the browser:$alive"; exit 0
done
echo "QUIT: FAIL still running after 40 s"
