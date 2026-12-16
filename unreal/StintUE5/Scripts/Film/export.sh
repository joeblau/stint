#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
p="$PWD/apple/Stint"
d="$PWD/build/raidillon"
r="$PWD"
sed '/^@MainActor/,$d' "$p/Miami/UnrealRenderer.swift" > "$d/Bridge.swift"
echo '#endif' >> "$d/Bridge.swift"
sed -n '/^struct WeatherSample:/,/^    var symbol:/{ /^    var symbol:/!p; }' "$p/Models/RacePack.swift" >> "$d/Bridge.swift"
echo '}' >> "$d/Bridge.swift"
sed '/^extension DemoCircuit {/,/^struct CircuitRoute {/ { /^struct CircuitRoute {/!d; }' "$p/Models/RaceData.swift" > "$d/RaceData.swift"
sed '/^enum TelemetryEstimator/,$d' "$p/Models/TelemetryEstimator.swift" > "$d/Telemetry.swift"
cd "$d"
test -s SpafrancorchampsRoad.bin
for file in "$r"/unreal/Assets/spafrancorchamps/{*Pit.bin,*manifest.json} "$p/Resources/VenueAcoustics.json" "$p"/Resources/Audio/*.wav;do ln -sf "$file" .;done
swiftc -O -whole-module-optimization -suppress-warnings -o exporter "$p"/Models/{ReplayMotion,RaceTiming,RaceFormation,RacingLine,Grid2026}.swift "$p"/Miami/{MiamiReplay,CircuitFilm,RaceAmbience,SkidSparks}.swift "$p"/Audio/{PowerUnit,EngineSynthesizer,EngineSamples}.swift Bridge.swift RaceData.swift Telemetry.swift "$r/unreal/StintUE5/Scripts/Film/main.swift"
./exporter
