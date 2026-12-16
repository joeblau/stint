#!/bin/bash
# Make a separate, copy-on-write Spa stage so importing and cooking the
# offline set cannot mutate a development map or the installed app.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
game="$PWD/unreal/StintUE5"
work="$PWD/build/raidillon"
stage="$work/project/StintUE5"
mkdir -p "$stage"
if [[ ! -f "$stage/StintUE5.uproject" ]]; then
    for file in Config Build Binaries Content StintUE5.uproject; do
        cp -cR "$game/$file" "$stage/"
    done
fi
mkdir -p "$stage/Source"
cp -R "$game/Source/" "$stage/Source/"
