#!/bin/sh
# Exercise both branches of the actual installer with a file URL and empty homes.
set -eu
folder=${1:?artifact directory required}
arch=${2:?architecture required}
version=${3:?version required}
work=${4:?isolated scratch path required}
base=$(node -e "console.log(require('node:url').pathToFileURL(process.argv[1]).href)" "$folder")
mkdir -p "$work/no-node" "$work/esm-home" "$work/sea-home"
printf '%s\n' '#!/bin/sh' 'exit 127' > "$work/no-node/node"
chmod 755 "$work/no-node/node"
for mode in esm sea; do
  home="$work/$mode-home"
  path=$PATH
  payload=aux.mjs
  source=$payload
  if [ "$mode" = sea ]; then
    path="$work/no-node:$PATH"
    payload=aux
    source="aux-linux-$arch"
  fi
  env -i HOME="$home" PATH="$path" AUX_CLI_BASE_URL="$base" sh "$folder/install.sh" </dev/null
  cmp "$folder/$source" "$home/.aux/cli/$payload"
  launcher="$home/.local/bin/aux"
  [ "$(env -i HOME="$home" PATH="$path" "$launcher" --version)" = "$version" ]
  env -i HOME="$home" PATH="$path" "$launcher" --help > "$home/help"
  grep -q '^Usage: aux ' "$home/help"
done
