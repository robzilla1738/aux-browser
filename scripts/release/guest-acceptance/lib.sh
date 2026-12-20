# Shared by the guest-side scripts of scripts/release/guest_acceptance.py: where Aux is, and how to ask it.
# Sourced; every script runs as the guest's admin user, in a disposable clone, never on the host.
app=/Applications/Aux.app
exe="$app/Contents/MacOS/Aux"
cli="$app/Contents/Resources/aux/apps/cli/Aux CLI.app/Contents/MacOS/aux-cli"
logs="$HOME/aux-acceptance"
mkdir -p "$logs"
# The browser's own process (not its helpers), by its exact executable path.
browser_pid() { ps -ww -Ao pid=,comm= | awk -v e="$exe" '{p=$1; sub(/^[[:space:]]*[0-9]+[[:space:]]+/,""); if ($0==e) print p}'; }
status() { perl -e 'alarm shift; exec @ARGV' 8 "$cli" status 2>>"$logs/status.err"; }
# The daemon's port (apps/daemon/src/config.ts).
listeners() { lsof -nP -t -iTCP:21520 -sTCP:LISTEN 2>/dev/null | sort -u; }
build() { /usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$app/Contents/Info.plist"; }
installer_running() { pgrep -f 'Sparkle.framework/.*/Autoupdate' >/dev/null; }

# A partially applied delta can already contain the new Info.plist and executable.
# Verify the signed resources too before asking the running app to quit.
staged_update() {
  for staged in "$HOME/Library/Caches/$1/org.sparkle-project.Sparkle/Installation"/*/*/Aux.app; do
    [ -d "$staged" ] || continue
    codesign --verify --deep --strict "$staged" 2>/dev/null || continue
    codesign -dvvv "$staged" 2>&1 | grep -Fxq "CDHash=$2" && return 0
  done
  return 1
}
