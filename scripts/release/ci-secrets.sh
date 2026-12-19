#!/bin/sh
# Stage or remove the release secrets for one workflow job on a self-hosted Mac. See docs/releasing.md.
#   ci-secrets.sh stage DIR   import the signing identity into a new keychain in DIR, write each secret
#                             the job was given to a file in DIR and print the matching environment lines
#   ci-secrets.sh remove DIR  delete that keychain, restore the keychain search list and remove DIR
# Secrets come from the environment the workflow passes; nothing is echoed. Only those present are staged.
set -eu
umask 077
action=$1
dir=$2
keychain="$dir/aux-release.keychain-db"

case "$action" in
stage)
  mkdir -p "$dir"
  if [ -n "${AUX_DEVELOPER_ID_P12:-}" ]; then
    security list-keychains -d user > "$dir/search-list"
    password=$(openssl rand -hex 32)
    printf '%s' "$AUX_DEVELOPER_ID_P12" | base64 -D > "$dir/identity.p12"
    security create-keychain -p "$password" "$keychain"
    security set-keychain-settings -lut 21600 "$keychain"
    security unlock-keychain -p "$password" "$keychain"
    security import "$dir/identity.p12" -k "$keychain" -f pkcs12 -P "$AUX_DEVELOPER_ID_P12_PASSWORD" \
      -T /usr/bin/codesign >/dev/null
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
    rm -f "$dir/identity.p12"
    # codesign finds the identity's certificate chain only through the search list.
    eval "set -- $(sed 's/^ *//' "$dir/search-list" | tr '\n' ' ')"
    security list-keychains -d user -s "$keychain" "$@"
    echo "AUX_SIGN_KEYCHAIN=$keychain"
  fi
  write() { # NAME VALUE FILE [base64]
    [ -n "$2" ] || return 0
    if [ "${4:-}" = base64 ]; then printf '%s' "$2" | base64 -D > "$dir/$3"; else printf '%s\n' "$2" > "$dir/$3"; fi
    echo "$1=$dir/$3"
  }
  write AUX_DAEMON_PROFILE "${AUX_DAEMON_PROFILE_BASE64:-}" daemon.provisionprofile base64
  write AUX_PQ_BROKER_PROFILE "${AUX_PQ_BROKER_PROFILE_BASE64:-}" pq-broker.provisionprofile base64
  write AUX_NOTARY_KEY_PATH "${AUX_NOTARY_KEY:-}" notary-key.p8
  write AUX_SPARKLE_ED_KEY_FILE "${AUX_SPARKLE_ED_KEY:-}" sparkle-ed-key
  write AUX_PQ_RELEASE_KEY_FILE "${AUX_PQ_RELEASE_KEY:-}" pq-release-key.pem
  ;;
remove)
  if [ -f "$dir/search-list" ]; then
    eval "set -- $(sed 's/^ *//' "$dir/search-list" | tr '\n' ' ')"
    security list-keychains -d user -s "$@"
  fi
  [ ! -f "$keychain" ] || security delete-keychain "$keychain"
  rm -rf "$dir"
  ;;
*)
  echo "usage: ci-secrets.sh stage|remove DIR" >&2
  exit 2
  ;;
esac
