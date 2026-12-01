#!/usr/bin/env bash
# Print a version; with a tag argument, fail unless the tag matches it.
#   scripts/check-version.sh [v<version>]            the app (Cargo.toml)
#   scripts/check-version.sh --ext [ext-v<version>]  the extension (extension/version.txt)
# The app and the extension are released separately, each with its own tag.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
if [[ ${1:-} == --ext ]]; then
  shift
  version=$(tr -d '[:space:]' < "$root/extension/version.txt")
  prefix=ext-v
  what=extension/version.txt
else
  version=$(sed -n 's/^version = "\(.*\)"/\1/p' "$root/Cargo.toml" | head -1)
  prefix=v
  what=Cargo.toml
fi
if [[ -n ${1:-} && ${1#"$prefix"} != "$version" ]]; then
  echo "::error::tag $1 does not match $what version $version (expected $prefix$version)" >&2
  exit 1
fi
echo "$version"
