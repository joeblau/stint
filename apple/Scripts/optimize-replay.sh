#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BIN="$ROOT/apple/build/optimize-replay"
mkdir -p "$(dirname "$BIN")"

SOURCES=(
  "$ROOT/apple/Stint/Models/RaceData.swift"
  "$ROOT/apple/Stint/Models/DemoCircuit.swift"
  "$ROOT/apple/Stint/Models/DemoLap.swift"
  "$ROOT/apple/Stint/Models/Grid2026.swift"
  "$ROOT/apple/Stint/Audio/PowerUnit.swift"
  "$ROOT/apple/Stint/Models/CircuitSpline.swift"
  "$ROOT/apple/Stint/Models/Season2026.swift"
  "$ROOT/apple/Stint/Models/OpenF1.swift"
  "$ROOT/apple/Stint/Models/OpenF1Replay.swift"
  "$ROOT/apple/Stint/Models/RaceTiming.swift"
  "$ROOT/apple/Stint/Models/ReplayMotion.swift"
  "$ROOT/apple/Stint/Models/ReplayRectifier.swift"
  "$ROOT/apple/Stint/Models/RacePack.swift"
  "$ROOT/apple/Stint/Models/ReplayLibrary.swift"
  "$ROOT/apple/Stint/Models/RacingLine.swift"
  "$ROOT/apple/Stint/Models/RaceFormation.swift"
  "$ROOT/apple/Stint/Miami/MiamiReplay.swift"
  "$ROOT/apple/Stint/Miami/CircuitFilm.swift"
  "$ROOT/apple/Stint/Models/RaceTrajectoryOptimizer.swift"
  "$ROOT/apple/Scripts/optimize-replay.swift"
)

NEEDS_BUILD=0
if [[ ! -x "$BIN" ]]; then
  NEEDS_BUILD=1
else
  for src in "${SOURCES[@]}"; do
    if [[ "$src" -nt "$BIN" ]]; then
      NEEDS_BUILD=1
      break
    fi
  done
fi

if [[ "$NEEDS_BUILD" -eq 1 ]]; then
  echo "Building optimize-replay helper…" >&2
  swiftc -O -whole-module-optimization -num-threads "$(sysctl -n hw.ncpu)" -parse-as-library "${SOURCES[@]}" -o "$BIN"
fi

exec "$BIN" "$@"
