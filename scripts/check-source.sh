#!/usr/bin/env bash
# Reconstruct each source tree from a verified upstream tag and one clean diff.
# Use an empty destination. No user data, keys or running services are needed.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
case "$#" in
  0) dest=$(mktemp -d "${TMPDIR:-/tmp}/synthos-check.XXXXXXXX"); remove=1 ;;
  1) mkdir -- "$1"; dest=$(cd "$1" && pwd -P); remove=0 ;;
  *) echo "Usage: bash scripts/check-source.sh [new-output-directory]" >&2; exit 2 ;;
esac
cleanup() {
  if [ "$remove" = 1 ]; then rm -rf -- "$dest"; fi
}
trap cleanup EXIT
for name in open-webui sub2api; do
  folder="$root/patches/$name"
  repo=$(sed -n 's/^repo=//p' "$folder/UPSTREAM")
  ref=$(sed -n 's/^ref=//p' "$folder/UPSTREAM")
  pin=$(sed -n 's/^commit=//p' "$folder/UPSTREAM")
  [[ "$repo" == https://github.com/* && "$pin" =~ ^[0-9a-f]{40}$ && "$ref" =~ ^v[0-9.]+$ ]] || exit 1
  case "$name" in
    open-webui) mirror=${OPENWEBUI_LOCAL_REPO:-} ;;
    sub2api) mirror=${SUB2API_LOCAL_REPO:-} ;;
  esac
  if [ -z "$mirror" ]; then
    mirror="$dest/$name.git"
    git clone --quiet --bare --depth 1 --single-branch --branch "$ref" "$repo" "$mirror"
  fi
  head=$(git -C "$mirror" rev-parse --verify "refs/tags/$ref^{commit}")
  [ "$head" = "$pin" ] || { echo "Unexpected upstream commit for $name" >&2; exit 1; }
  mkdir "$dest/$name"
  git -C "$mirror" archive "$head" | tar -xf - -C "$dest/$name"
  (
    cd "$dest/$name"
    # Avoid picking up a Git repository containing the requested output directory.
    export GIT_CEILING_DIRECTORIES="$dest"
    for file in "$folder"/[0-9][0-9]-*.patch; do
      git apply --check --whitespace=nowarn "$file"
      git apply --whitespace=nowarn "$file"
    done
    if [ "$name" = open-webui ]; then
      patch --dry-run --batch --fuzz=0 -p1 -i "$root/open-webui/ingress/synthos-web-catalog.patch" --forward >/dev/null
    fi
  )
  if [ "$mirror" = "$dest/$name.git" ]; then rm -rf -- "$mirror"; fi
  echo "$name $ref OK"
done
if [ "$remove" = 0 ]; then echo "Source trees in $dest"; fi
