#!/bin/sh
# install.sh zip|dmg <file>: installs Aux in /Applications of a fresh guest, from an update ZIP or as a person copies
# it out of the disk image, then prints its signature, Gatekeeper's verdict and its CDHash.
# Last line: INSTALL: PASS <build> <cdhash> or INSTALL: FAIL <why>.
set -u
. "$(dirname "$0")/lib.sh"
kind=$1 file=$2
[ "$(sysctl -n kern.hv_vmm_present)" = 1 ] || { echo "INSTALL: FAIL not a guest"; exit 0; }
sw_vers
[ ! -e "$app" ] || { echo "INSTALL: FAIL $app already exists: the base image must not have Aux installed"; exit 0; }
[ ! -e "$HOME/Library/Application Support/Aux" ] || { echo "INSTALL: FAIL an Aux home already exists"; exit 0; }
shasum -a 256 "$file"
case $kind in
  dmg)
    mnt=$(hdiutil attach -nobrowse -readonly "$file" | awk -F'\t' '/\/Volumes\//{print $NF}' | tail -1)
    [ -n "$mnt" ] || { echo "INSTALL: FAIL the DMG did not mount"; exit 0; }
    ditto "$mnt/Aux.app" "$app"
    hdiutil detach "$mnt" >/dev/null && echo "detached $mnt" ;;
  zip)
    unpacked=$(mktemp -d) && ditto -x -k "$file" "$unpacked" && ditto "$unpacked/Aux.app" "$app"
    rm -rf "$unpacked" ;;
  *) echo "INSTALL: FAIL unknown kind $kind"; exit 0 ;;
esac
[ -d "$app" ] || { echo "INSTALL: FAIL nothing was installed"; exit 0; }
# The copy came over the shared folder, not a download, so nothing is quarantined: no first-launch prompt, which
# nobody is there to answer.
xattr -cr "$app"
codesign --verify --deep --strict "$app" || { echo "INSTALL: FAIL codesign --verify --deep --strict"; exit 0; }
echo "codesign strict deep: ok"
# Recorded, not required: the build being accepted is packaged before it is notarized.
spctl -a -vv "$app" 2>&1
cdhash=$(codesign -dvvv "$app" 2>&1 | sed -n 's/^CDHash=//p')
echo "INSTALL: PASS $(build) $cdhash"
