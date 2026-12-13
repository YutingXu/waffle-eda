#!/bin/sh
# Format JavaScript with the pinned Prettier (.prettierrc.json; .prettierignore says what is in scope).
#
# Usage: scripts/format.sh --check | --write [PATH ...]
#   PATHs default to the formatted paths listed in scripts/format-paths.txt. --check fails when a
#   tracked file there is not formatted. Only tracked .js, .cjs and .mjs files are passed to Prettier.
# Finds Node and Prettier like scripts/typecheck.sh finds tsc: node_modules or scripts/ci/node_modules
# in the checkout, else ~/.cache/atrium-ci/ci-node-<lockfile hash>, installed there from
# scripts/ci/package-lock.json (npm ci, integrity-checked) on first use.
# Env: ATRIUM_CI_CACHE (default ~/.cache/atrium-ci).
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
case ${1:-} in --check|--write) mode=$1; shift ;; *) echo "usage: scripts/format.sh --check | --write [PATH ...]" >&2; exit 2 ;; esac
[ $# -gt 0 ] || set -- $(sed -e 's/#.*//' scripts/format-paths.txt)
[ $# -gt 0 ] || { echo "format: no formatted paths yet (scripts/format-paths.txt)"; exit 0; }
cache=${ATRIUM_CI_CACHE:-$HOME/.cache/atrium-ci}

if command -v node >/dev/null 2>&1; then node=$(command -v node)
else
  ver=$(sed -n 's/^NODE_VERSION=//p' scripts/ci/install-node.sh)
  node=$cache/node-$ver/bin/node
  [ -x "$node" ] || PREFIX=$cache/node-$ver sh scripts/ci/install-node.sh >&2
fi
prettier=
for d in node_modules scripts/ci/node_modules; do
  [ -f "$d/prettier/bin/prettier.cjs" ] && { prettier=$d/prettier/bin/prettier.cjs; break; }
done
if [ -z "$prettier" ]; then
  if command -v sha256sum >/dev/null 2>&1; then hash=$(sha256sum scripts/ci/package-lock.json | cut -c1-12)
  else hash=$(shasum -a 256 scripts/ci/package-lock.json | cut -c1-12); fi
  dir=$cache/ci-node-$hash
  if [ ! -f "$dir/node_modules/prettier/bin/prettier.cjs" ]; then
    echo "format: installing the pinned Prettier (scripts/ci/package-lock.json) into $dir" >&2
    rm -rf "$dir.tmp" && mkdir -p "$dir.tmp"
    cp scripts/ci/package.json scripts/ci/package-lock.json "$dir.tmp/"
    npm=$(dirname "$node")/npm
    [ -x "$npm" ] || npm=npm
    (cd "$dir.tmp" && PATH=$(dirname "$node"):$PATH "$npm" ci --ignore-scripts --no-audit --no-fund >&2) || { rm -rf "$dir.tmp"; exit 1; }
    rm -rf "$dir" && mv "$dir.tmp" "$dir"
  fi
  prettier=$dir/node_modules/prettier/bin/prettier.cjs
fi
git -c core.quotePath=false ls-files -- "$@" | sed -n '/\.[cm]\{0,1\}js$/p' | tr '\n' '\0' |
  xargs -0 -r "$node" "$prettier" "$mode" --log-level warn --
