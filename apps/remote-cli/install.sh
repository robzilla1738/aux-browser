#!/bin/sh
# Installs Aux's portable CLI (aux.mjs) on Linux or macOS, for using Aux on your Mac from here.
#   curl -fsSL https://withaux.com/cli/install.sh | sh
# It installs ~/.aux/cli/aux.mjs and a ~/.local/bin/aux launcher when this machine's Node can make Aux's hybrid
# key exchange (ML-KEM-768, Node 24.7 or later), which every current Mac requires. On Linux without such a Node it
# installs the single-file binary, which carries its own. Every download is checked against the published SHA-256.
# A CLI already installed here that is 1.4.0 or later updates itself instead (aux update): it takes the new release only
# with the ML-DSA signature of the release root built into it, and never one older than it last accepted.
# AUX_CLI_BASE_URL overrides the download location; AUX_CLI_SOURCE installs a local aux.mjs (for testing) without
# downloading.
set -eu

BASE="${AUX_CLI_BASE_URL:-https://withaux.com/cli}"
DIR="${AUX_CLI_HOME:-$HOME/.aux/cli}"
BIN="${AUX_BIN_DIR:-$HOME/.local/bin}"
fail() { echo "aux install: $*" >&2; exit 1; }

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
fetch() { # url, destination: the file and its .sha256, verified
  command -v curl >/dev/null 2>&1 || fail "curl is required"
  url=$1 destination=$2
  shift 2
  case "$url" in
    http://*|https://*)
      # Use one anonymous ID for the payload transfer, including any redirects or retries.
      attempt=$(od -An -N16 -tx1 /dev/urandom | tr -d '[:space:]') || attempt=
      if [ -n "$attempt" ]; then set -- -H "Aux-Download-Attempt: $attempt"; fi
      ;;
  esac
  curl -fsSL "$@" "$url" -o "$destination" || fail "could not download $url"
  checksum=$(curl -fsSL "$url.sha256") || fail "could not download $url.sha256"
  expected=${checksum%% *}
  [ -n "$expected" ] && [ "$(sha256 "$destination")" = "$expected" ] || fail "checksum mismatch for $url"
}

# The installed CLI updates itself when it can check Aux's release signature (1.4.0 and later). Only its refusal of the release
# (exit 65, RELEASE_REFUSED_EXIT in pq-update.mjs: a bad signature or root, changed bytes, an older release) stops here; if it
# can't update for any other reason (network, a release still publishing), the install goes on with the installed CLI.
self_update() { # the installed payload, run as its launcher runs it
  [ -z "${AUX_CLI_SOURCE:-}" ] || return 1
  case "$("$@" --version 2>/dev/null)" in ''|0.*|1.[0-3].*) return 1 ;; esac
  status=0
  AUX_CLI_HOME="$DIR" AUX_CLI_BASE_URL="$BASE" "$@" update || status=$?
  [ "$status" -ne 65 ] || fail "the installed aux refused the update; it is unchanged"
  [ "$status" -eq 0 ] || echo "Keeping the installed aux, which couldn't update itself just now; run this again later to update it." >&2
}

# On a Mac with Aux, ~/.local/bin/aux links to the native CLI inside Aux.app. Leave it alone.
if [ -L "$BIN/aux" ] && readlink "$BIN/aux" | grep -q 'Aux CLI.app'; then
  fail "$BIN/aux is Aux's own CLI on this Mac; this one is for other machines. Set AUX_BIN_DIR to install it elsewhere."
fi
[ ! -d "$BIN/aux" ] || fail "$BIN/aux is a directory"

mkdir -p "$DIR" "$BIN"
chmod 700 "$DIR"
stage=$(mktemp -d "$DIR/.install.XXXXXX")
launcher=''
trap 'rm -rf "$stage"; if [ -n "$launcher" ]; then rm -f "$launcher"; fi' EXIT
trap 'exit 1' HUP INT TERM

# The same ML-KEM-768 round trip aux.mjs tries before it pairs (`kemKeyPair`): a Node without it can't reach a current
# Mac, so it never gets the portable CLI. `pq_probe` adds an ML-DSA-65 key from a seed signing and verifying, as post-quantum
# Remote Control does (pq-remote.mjs `remotePqWorks`): on Linux a Node without it gets the CLI that carries its own Node, which
# has it; elsewhere it still gets aux.mjs, whose pairings stay on version 2 until Node has it. The version is only for the messages.
node_version=$(node -p 'process.versions.node' 2>/dev/null || echo none)
hybrid_probe='const c = require("node:crypto"); const k = c.generateKeyPairSync("ml-kem-768"); const {sharedKey, ciphertext} = c.encapsulate(k.publicKey);
if (ciphertext.length !== 1088 || !c.decapsulate(k.privateKey, ciphertext).equals(sharedKey) || k.publicKey.export({format: "der", type: "spki"}).length !== 1206) process.exit(1);'
pq_probe='const c = require("node:crypto"), d = c.createPrivateKey({key: Buffer.concat([Buffer.from("3034020100300b060960864801650304031204228020", "hex"), Buffer.alloc(32, 7)]), format: "der", type: "pkcs8"}), m = Buffer.from("aux");
if (c.createPublicKey(d).export({format: "der", type: "spki"}).length !== 1974 || !c.verify(null, m, c.createPublicKey(d), c.sign(null, m, d))) process.exit(1);'
hybrid=no; pq=no
if [ "$node_version" != none ] && node -e "$hybrid_probe" >/dev/null 2>&1; then
  hybrid=yes
  node -e "$pq_probe" >/dev/null 2>&1 && pq=yes
fi
if [ "$hybrid" = yes ] && { [ "$pq" = yes ] || [ "$(uname -s)" != Linux ]; }; then
  payload=aux.mjs
  launcher_prefix='node '
  if [ -n "${AUX_CLI_SOURCE:-}" ]; then
    cp "$AUX_CLI_SOURCE" "$stage/$payload"
  elif [ -f "$DIR/$payload" ] && self_update node "$DIR/$payload"; then
    cp -p "$DIR/$payload" "$stage/$payload"
  else
    fetch "$BASE/$payload" "$stage/$payload"
  fi
  version=$(node "$stage/$payload" --version) || fail "could not run the portable CLI with Node $node_version"
elif [ "$(uname -s)" = Linux ]; then
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) fail "unsupported CPU $(uname -m)" ;; esac
  payload=aux
  launcher_prefix=''
  if [ "$hybrid" = yes ]; then echo "Node $node_version has no ML-DSA-65 for post-quantum Remote Control, so this installs the Linux CLI, which carries its own Node."
  elif [ "$node_version" != none ]; then echo "Node $node_version can't make Aux's hybrid key exchange (it needs 24.7 or later), so this installs the Linux CLI, which carries its own Node."; fi
  if [ -f "$DIR/$payload" ] && self_update "$DIR/$payload"; then
    cp -p "$DIR/$payload" "$stage/$payload"
  else
    fetch "$BASE/aux-linux-$arch" "$stage/$payload"
  fi
  chmod 755 "$stage/$payload"
  version=$("$stage/$payload" --version) || fail "could not run the Linux $arch CLI on this system"
elif [ "$node_version" = none ]; then
  fail "Node 24.7 or later is required, and none was found"
else
  fail "Node 24.7 or later is required: Node $node_version can't make Aux's hybrid key exchange, which your Mac requires"
fi
case "$version" in *[![:space:]]*) ;; *) fail "the portable CLI returned no version" ;; esac
[ ! -d "$DIR/$payload" ] || fail "$DIR/$payload is a directory"

launcher=$(mktemp "$BIN/.aux.XXXXXX")
target=$(printf '%s' "$DIR/$payload" | sed 's/[\`"$\\]/\\&/g')
printf '#!/bin/sh\nexec %s"%s" "$@"\n' "$launcher_prefix" "$target" > "$launcher"
chmod 755 "$launcher"
# Each rename is local to its destination. The old launcher keeps working until the new one is ready.
mv -f "$stage/$payload" "$DIR/$payload"
mv -f "$launcher" "$BIN/aux"
echo "Installed aux $version at $BIN/aux"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "Add $BIN to PATH, for example: export PATH=\"$BIN:\$PATH\"" ;; esac
echo "Next: aux login --email <the email your Mac signs in to Aux with>, and confirm its code on the Mac in Aux > Settings > Account: that signs this machine in and pairs it with the Mac"
