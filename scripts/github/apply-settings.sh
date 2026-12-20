#!/bin/sh
# Apply the repository settings in .github/settings to a GitHub repository with gh.
#
#   sh scripts/github/apply-settings.sh --repo OWNER/NAME           # print what would change
#   sh scripts/github/apply-settings.sh --repo OWNER/NAME --apply   # change it
#
# Run it once as the repository admin after creating the repository, and again after editing .github/settings.
# Every step sets the whole setting, so a second run changes nothing. Without --apply it makes no request.
set -eu

repo='' apply=0
while [ $# -gt 0 ]; do
  case $1 in
    --repo) repo=${2:?--repo needs OWNER/NAME}; shift 2 ;;
    --apply) apply=1; shift ;;
    *) echo "usage: $0 --repo OWNER/NAME [--apply]" >&2; exit 2 ;;
  esac
done
case $repo in */*) ;; *) echo "usage: $0 --repo OWNER/NAME [--apply]" >&2; exit 2 ;; esac

settings=$(cd "$(dirname "$0")/../../.github/settings" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Print a request, and send it with --apply. A body is a file named after the call.
call() {
  method=$1 path=$2 body=${3:-}
  if [ "$apply" = 1 ]; then
    if [ -n "$body" ]; then gh api --method "$method" "$path" --input "$body" >/dev/null
    else gh api --method "$method" "$path" >/dev/null; fi
  fi
  echo "$method $path${body:+ < ${body#"$work"/}}"
  [ -z "$body" ] || [ "$apply" = 1 ] || sed 's/^/    /' "$body"
}

# About, features and merge settings: squash or rebase only, as the linear history rule on main requires.
cp "$settings/repository.json" "$work/repository.json"
call PATCH "repos/$repo" "$work/repository.json"
cp "$settings/topics.json" "$work/topics.json"
call PUT "repos/$repo/topics" "$work/topics.json"

# Rulesets are matched by name: an existing one is replaced, a missing one is created.
for file in "$settings"/ruleset-*.json; do
  name=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["name"])' "$file")
  id=''
  if [ "$apply" = 1 ]; then
    id=$(gh api "repos/$repo/rulesets" --paginate --jq ".[] | select(.name == \"$name\") | .id")
  fi
  cp "$file" "$work/$(basename "$file")"
  if [ -n "$id" ]; then call PUT "repos/$repo/rulesets/$id" "$work/$(basename "$file")"
  else call POST "repos/$repo/rulesets" "$work/$(basename "$file")"; fi
done

# The release environment, when this repository has one: its reviewers, then exactly its deployment branches.
environment="$settings/environment-release.json"
if [ -f "$environment" ]; then
  env_name=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["name"])' "$environment")
  ids=''
  for login in $(python3 -c 'import json,sys; print(" ".join(json.load(open(sys.argv[1]))["reviewers"]))' "$environment"); do
    if [ "$apply" = 1 ]; then ids="$ids $(gh api "users/$login" --jq .id)"; else ids="$ids <id-of-$login>"; fi
  done
  python3 - "$environment" "$work/environment.json" $ids <<'PY'
import json, sys
spec, out, ids = json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3:]
body = {'wait_timer': 0, 'prevent_self_review': spec['prevent_self_review'],
        'reviewers': [{'type': 'User', 'id': int(i) if i.isdigit() else i} for i in ids],
        'deployment_branch_policy': {'protected_branches': False, 'custom_branch_policies': True}}
open(out, 'w').write(json.dumps(body, indent=2) + '\n')
PY
  call PUT "repos/$repo/environments/$env_name" "$work/environment.json"
  existing=''
  if [ "$apply" = 1 ]; then
    existing=$(gh api "repos/$repo/environments/$env_name/deployment-branch-policies" \
      --jq '.branch_policies[] | "\(.id) \(.name) \(.type // "branch")"')
  fi
  wanted=$(python3 -c 'import json,sys; print(" ".join(json.load(open(sys.argv[1]))["branches"]))' "$environment")
  echo "$existing" | while read -r id name type; do
    [ -n "$id" ] || continue
    case " $wanted " in *" $name "*) [ "$type" = branch ] && continue ;; esac
    call DELETE "repos/$repo/environments/$env_name/deployment-branch-policies/$id"
  done
  for branch in $wanted; do
    if ! echo "$existing" | grep -qx "[0-9]* $branch branch"; then
      printf '{"name": "%s", "type": "branch"}\n' "$branch" > "$work/branch-$branch.json"
      call POST "repos/$repo/environments/$env_name/deployment-branch-policies" "$work/branch-$branch.json"
    fi
  done
fi

# Actions: a read-only default token that can't approve pull requests, and approval before a new contributor's
# fork runs any workflow.
python3 - "$settings/actions.json" "$work" <<'PY'
import json, sys
spec = json.load(open(sys.argv[1]))
for key in ('workflow', 'fork_pr_contributor_approval'):
    open(f'{sys.argv[2]}/{key}.json', 'w').write(json.dumps(spec[key], indent=2) + '\n')
PY
call PUT "repos/$repo/actions/permissions/workflow" "$work/workflow.json"
call PUT "repos/$repo/actions/permissions/fork-pr-contributor-approval" "$work/fork_pr_contributor_approval.json"

[ "$apply" = 1 ] && echo "Applied the settings to $repo." || echo "Dry run: nothing was changed. Run again with --apply."
