#!/bin/sh
# Run on native Linux x64 or arm64. Produces unsigned CLI candidates only.
set -eu
umask 022
arch=${1:?usage: build-sea.sh x64|arm64}
fail() { printf 'build-sea.sh: %s\n' "$*" >&2; exit 1; }
case "$(uname -s):$(uname -m):$arch" in
  Linux:x86_64:x64|Linux:amd64:x64|Linux:aarch64:arm64|Linux:arm64:arm64) ;;
  *) fail "build on a Linux host matching the requested CPU" ;;
esac

# Both the SEA blob and its host executable must come from the same Node build.
# Update these archive hashes together from the signed Node release checksums.
runtime=24.22.2
case "$arch" in
  x64)   expected=48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75 ;;
  arm64) expected=eb187837a2230d4047161ac0be008584e16b46f726e9c9490ee35dc6b17d9ba8 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home" "$work/tools" "$work/candidate"
export HOME="$work/home"
tarball="node-v$runtime-linux-$arch.tar.xz"
curl --proto '=https' --proto-redir '=https' --retry 3 -fsSL \
  "https://nodejs.org/dist/v$runtime/$tarball" -o "$work/$tarball"
printf '%s  %s\n' "$expected" "$work/$tarball" | sha256sum -c -
tar -xJf "$work/$tarball" -C "$work"
node_root="$work/node-v$runtime-linux-$arch"
PATH="$node_root/bin:$PATH"
export PATH
[ "$(node -p 'process.arch')" = "$arch" ] || fail "unexpected runtime architecture"
[ "$(node -p 'process.versions.node')" = "$runtime" ] || fail "unexpected runtime version"
version=$(node "$here/build-tools/check-inputs.mjs" "${AUX_EXPECTED_VERSION:-}")
out="$root/out/remote-cli/$version"
candidate="$work/candidate"
name="aux-cli-$version-linux-$arch-unsigned.tar.gz"
[ ! -e "$out/$name" ] || fail "an archive already exists for this version and architecture"

cp "$here/build-tools/package.json" "$here/build-tools/package-lock.json" "$work/tools/"
(cd "$work/tools" && npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund)
tools="$work/tools/node_modules/.bin"
node "$here/build-tools/bundle.mjs" "$tools/esbuild" "$work"
(cd "$work" && node --experimental-sea-config sea.json)
binary="$candidate/aux-linux-$arch"
cp "$node_root/bin/node" "$binary"
"$tools/postject" "$binary" NODE_SEA_BLOB "$work/sea.blob" \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
chmod 755 "$binary"
cp "$work/aux.mjs" "$here/install.sh" "$root/LICENSE" "$root/NOTICE" "$candidate/"
cp "$node_root/LICENSE" "$candidate/NODE-LICENSE"
chmod 755 "$candidate/install.sh" "$candidate/aux.mjs"
[ "$(env -i HOME="$HOME" PATH="$PATH" "$binary" --version)" = "$version" ] || fail "wrong native CLI version"
[ "$(env -i HOME="$HOME" PATH="$PATH" node "$candidate/aux.mjs" --version)" = "$version" ] || fail "wrong portable CLI version"
status=0
env -i HOME="$HOME" PATH="$PATH" "$binary" pair </dev/null > "$work/pair.log" 2>&1 || status=$?
if [ "$status" -ne 64 ] || ! grep -q '^aux login needs --email ' "$work/pair.log"; then
  fail "unexpected noninteractive pair response"
fi

node "$here/build-tools/metadata.mjs" "$arch" "$candidate" "$work/sources.json" "$runtime" "$expected"
(
  cd "$candidate"
  for file in "aux-linux-$arch" aux.mjs install.sh; do
    sha256sum "$file" > "$file.sha256"
  done
  sha256sum ./* > SHA256SUMS
  sha256sum -c SHA256SUMS
)
sh "$here/build-tools/smoke.sh" "$candidate" "$arch" "$version" "$work/smoke"
mkdir -p "$out"
# Keep modes in a tar archive, including after upload and download by CI.
tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner \
  -C "$candidate" -cf "$work/candidate.tar" .
gzip -n -c "$work/candidate.tar" > "$out/$name"
(cd "$out" && sha256sum "$name" > "$name.sha256" && sha256sum -c "$name.sha256")
printf 'Unsigned candidate %s/%s\n' "$out" "$name"
