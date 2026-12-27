#!/usr/bin/env bash
# Build and run the native downloader without installing Stint or opening its library.
set -euo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
TOOLS="$ROOT/build/web-tools/ingest"
BIN="$TOOLS/stint-ingest"
source "$ROOT/tools/web-export/replays/native.sh"
stint_build_native "$ROOT" "$BIN" WebIngest "$HERE"/*.swift

# The app's loader resolves GeoJSON and the calibrated road via Bundle.main.
# A command-line executable gets these resources from its own directory.
CONTENT="$ROOT/unreal/StintUE5/Content"
resources=("$CONTENT"/{FilmRoads,SpaSurvey}/{*-track-manifest.json,*Road.bin,*Bank.bin,*Pit.bin,*Line.bin,*Line.json})
for manifest in "$CONTENT"/{FilmRoads,SpaSurvey}/*-track-manifest.json; do
  name="${manifest##*/}"
  resources+=("$ROOT/apple/Stint/Resources/${name%-track-manifest.json}.geojson")
done
missing=()
for resource in "${resources[@]}"; do
  [[ "$TOOLS/${resource##*/}" -ef "$resource" ]] || missing+=("$resource")
done
if (( ${#missing[@]} )); then
  ln -s "${missing[@]}" "$TOOLS/"
fi
exec "$BIN" "$ROOT" "$@"
