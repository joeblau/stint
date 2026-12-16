#!/usr/bin/env bash
# Local development build only. A distributed app must sign nested code before signing the host.
set -euo pipefail
HELPER="$(cd "$(dirname "$0")/.." && pwd)/build/Unreal/StintUE5.app"
if [[ -d "$HELPER" ]]; then
    test -f "$1/Contents/Info.plist"
    mkdir -p "$1/Contents/Helpers"
    ditto "$HELPER" "$1/Contents/Helpers/StintUE5.app"
fi
