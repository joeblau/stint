#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"
mkdir -p build/miami
python3 unreal/Tools/fetch-venue.py
if [[ ! -s telemetry/geometry/imagery/miami-county/mosaic.png ]]; then
  uv run --with Pillow telemetry/scripts/imagery/fetch-miami-county.py
fi
sips -s format jpeg -s formatOptions 82 telemetry/geometry/imagery/miami-county/mosaic.png --out build/miami/county.jpg
cp build/miami/sources/qwantani_afternoon_puresky/sky.hdr unreal/Assets/miami/MiamiSky.hdr
# Only the data records are needed in this standalone atlas exporter.
sed -n '/^struct Driver: /,/^}/p' apple/Stint/Models/RaceData.swift > build/miami/Driver.swift
sed -n '1,/^\/\/\/ Original/p' apple/Stint/Map/CarGeometry.swift | sed '/^\/\/\//d' > build/miami/PlatformColor.swift
swiftc build/miami/{Driver,PlatformColor}.swift apple/Stint/Map/CarLivery.swift apple/Stint/Models/Grid2026.swift unreal/Tools/Venue/main.swift -o build/miami/paint
(cd build/miami && ./paint)
uv run unreal/Tools/bake-venue.py
uv run unreal/Tools/bake-cockpit.py
