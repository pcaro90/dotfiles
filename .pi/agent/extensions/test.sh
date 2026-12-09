#!/usr/bin/env bash
# Type-check and test every extension against the Pi that is installed, not a pinned copy.
#
# Pi's own dependencies are linked as extensions/node_modules for the run and removed after it.
# TypeScript and the Node/Bun types come from environment's dev dependencies
# (cd environment && bun install --ignore-scripts --frozen-lockfile).
#
#   ./test.sh                      everything
#   PI_PACKAGE_DIR=/path ./test.sh   a different @earendil-works/pi-coding-agent directory
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

if [[ -z ${PI_PACKAGE_DIR:-} ]]; then
	bin=$(command -v pi) || { echo "pi is not on PATH; set PI_PACKAGE_DIR" >&2; exit 1; }
	# A pnpm shim names its target in a comment; an npm install links the CLI itself.
	target=$(sed -n 's/^# cmd-shim-target=//p' "$bin")
	PI_PACKAGE_DIR=$(readlink -f "${target:-$(readlink -f "$bin")}")
	PI_PACKAGE_DIR=${PI_PACKAGE_DIR%/dist/*}
fi
pkg=$(readlink -f "$PI_PACKAGE_DIR")
[[ -f $pkg/package.json ]] || { echo "Not a Pi package directory: $pkg" >&2; exit 1; }
tsc=$here/environment/node_modules/.bin/tsc
[[ -x $tsc ]] || { echo "Missing $tsc: run bun install in environment/ first" >&2; exit 1; }

link=$here/node_modules
[[ -e $link || -L $link ]] && { echo "$link already exists; remove it first" >&2; exit 1; }
ln -s "$(dirname "$(dirname "$pkg")")" "$link"
trap 'rm -f "$link"' EXIT
echo "Pi $(node -p "require(process.argv[1]).version" "$pkg/package.json") at $pkg"

cd "$here"
echo "== typecheck"; "$tsc" -p tsconfig.json
echo "== extension tests"; bun test ./tests/
echo "== compact-tools"; PI_PACKAGE_DIR=$pkg node compact-tools/tests/run.mjs
echo "== environment"; (cd environment && "$tsc" --noEmit -p . && bun test tests)
