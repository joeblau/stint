#!/bin/bash
set -eu
cd "$(dirname "$0")/../../../../.."
src=$PWD/apple/Stint
work=$PWD/build/season-film
tool=$PWD/unreal/StintUE5/Scripts/Film/Season
mkdir -p "$work/packtool"
cd "$work/packtool"
for file in "$src"/Resources/*.geojson; do [ -e "$(basename "$file")" ] || ln -s "$file" .; done
swiftc -O -whole-module-optimization -parse-as-library -o opening \
 "$src"/Models/{OpenF1,OpenF1Replay,ReplayLibrary,RacePack,RaceData,ReplayMotion,ReplayRectifier,Season2026,Grid2026,DemoCircuit,DemoLap,CircuitSpline,RaceTiming,TelemetryEstimator}.swift \
 "$src"/Audio/PowerUnit.swift "$tool/Opening.swift"
cid=${1:-monaco}
data="$work/../../telemetry/reports/season-2026"
key=$(python3 "$tool/opening.py" "$cid")
./opening "$work" "$cid" "$key" "$data"
