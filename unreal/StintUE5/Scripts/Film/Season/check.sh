#!/bin/bash
set -eu
cd "$(dirname "$0")/../../../../.."
src=$PWD/apple/Stint
work=$PWD/build/season-film
tool=$PWD/unreal/StintUE5/Scripts/Film/Season
mkdir -p "$work/packtool"
cd "$work/packtool"
for file in "$src"/Resources/*.geojson; do [ -e "$(basename "$file")" ] || ln -s "$file" .; done
for file in "$src"/Resources/Audio/*.wav "$src"/Resources/VenueAcoustics.json "$tool"/../../../Content/{SpaSurvey,FilmRoads}/*;do
  [ -e "$(basename "$file")" ] || ln -s "$file" .
done
swiftc -O -whole-module-optimization -parse-as-library -o qa \
 "$src"/Models/{OpenF1,OpenF1Replay,ReplayLibrary,RacePack,RaceData,ReplayMotion,ReplayRectifier,Season2026,Grid2026,DemoCircuit,DemoLap,CircuitSpline,RaceTiming,TelemetryEstimator}.swift \
 "$src"/Audio/{PowerUnit,EngineSamples,EngineSynthesizer}.swift "$src"/Miami/{MiamiReplay,CircuitFilm,RaceAmbience,SkidSparks}.swift "$src"/Models/{RaceFormation,RacingLine}.swift "$tool/FilmAudio.swift" "$tool/CheckPlans.swift"
./qa "$@"
