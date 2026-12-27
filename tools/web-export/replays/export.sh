#!/usr/bin/env bash
# Run from any directory. Only the exporter needs the macOS Swift toolchain.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
BIN="$ROOT/build/web-tools/stint-replays"
source "$HERE/native.sh"
stint_build_native "$ROOT" "$BIN" WebReplay "$HERE"/*.swift
exec "$BIN" "$ROOT" "$@"
