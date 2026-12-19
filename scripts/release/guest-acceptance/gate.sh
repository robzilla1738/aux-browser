#!/bin/sh
# gate.sh <setup|ready>: waits up to 90 s for `aux-cli status` to report the browser in that state and the daemon
# ready and authorized, then requires exactly one process listening on the daemon's port.
# Prints the evidence and, last, one line: GATE <state>: PASS or GATE <state>: FAIL <why>.
. "$(dirname "$0")/lib.sh"
want=$1
for _ in $(seq 1 90); do
  if status > "$logs/status-$want.json" && /usr/bin/python3 -c '
import json, sys
s = json.load(open(sys.argv[2])); d = s.get("daemon") or {}
sys.exit(0 if s.get("browser") == sys.argv[1] and d.get("authorized") and d.get("state") == "ready" else 1)
' "$want" "$logs/status-$want.json"; then
    ok=1; break
  fi
  sleep 1
done
echo "--- aux-cli status ($(date +%T))"; cat "$logs/status-$want.json"; echo
echo "browser pid: $(browser_pid | tr '\n' ' ')"
l=$(listeners); n=$(printf '%s\n' "$l" | awk 'NF{c++}END{print c+0}')
echo "daemon listener pids: $(echo $l)  count: $n"
if [ "${ok:-0}" != 1 ]; then
  tail -20 "$logs/status.err" "$HOME/Library/Logs/Aux/startup-refusal.log" 2>/dev/null
  echo "GATE $want: FAIL status never reported $want with the daemon ready"
elif [ "$n" != 1 ]; then
  echo "GATE $want: FAIL $n daemon listeners"
else
  echo "GATE $want: PASS"
fi
