#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
src=$PWD/apple/Stint
tool=$PWD/unreal/StintUE5/Scripts/ContactQA
out=${CONTACT_OUT:-"$PWD/build/fix-audit/dynamics/session"}
mkdir -p "$out/host"
export CONTACT_OUT=$(cd "$out" && pwd)
for file in "$src"/Resources/*.geojson "$src"/Resources/VenueAcoustics.json "$PWD"/unreal/StintUE5/Content/{SpaSurvey,FilmRoads}/*; do
    target="$out/host/$(basename "$file")"
    if [ -f "$file" ] && [ ! -e "$target" ]; then ln -s "$file" "$target"; fi
done
# Keep the exact source snapshot with the QA results. Another worktree build
# can edit the live app while the full-session exporter is compiling.
snapshot="$out/host/sources"
mkdir -p "$snapshot"
cp "$src"/Models/{OpenF1,OpenF1Replay,ReplayLibrary,RacePack,RaceData,ReplayMotion,ReplayRectifier,Season2026,Grid2026,DemoCircuit,DemoLap,CircuitSpline,RaceTiming,TelemetryEstimator,RaceFormation,RacingLine}.swift \
    "$src"/Audio/PowerUnit.swift "$src"/Miami/{MiamiReplay,CircuitFilm,SkidSparks}.swift "$tool/Export.swift" "$snapshot/"
swiftc -O -whole-module-optimization -parse-as-library -o "$out/host/export" "$snapshot"/*.swift
if [[ $# -gt 0 ]]; then printf '%s\n' "$@"; else
    for file in "$PWD"/unreal/StintUE5/Content/{SpaSurvey,FilmRoads}/*-track-manifest.json; do
        basename "$file" -track-manifest.json
    done
fi | sort -u | xargs -P "${CONTACT_JOBS:-2}" -n 1 "$out/host/export"
