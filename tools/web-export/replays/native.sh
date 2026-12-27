#!/usr/bin/env bash
# Common native models for the read-only exporter and optional local downloader.
# The caller supplies the repo root, output path, Swift module and main sources.
stint_build_native() (
  set -euo pipefail
  local root="$1" binary="$2" module="$3"
  shift 3
  local native="$root/apple/Stint"
  local -a sources
  sources=(
    "$native"/Models/{RaceData,DemoCircuit,DemoLap,Grid2026,CircuitSpline,Season2026,OpenF1,OpenF1Replay,RaceTiming,ReplayMotion,ReplayRectifier,RacePack,ReplayLibrary,RacingLine,RaceFormation,RaceTrajectoryOptimizer}.swift
    "$native"/Audio/PowerUnit.swift
    "$native"/Miami/{MiamiReplay,CircuitFilm}.swift
    "$@"
  )
  if ! command -v swiftc >/dev/null || [[ "$(uname -s)" != Darwin ]]; then
    printf '%s\n' 'Building native replay data requires Swift on macOS. Use the precomputed fixture for portable tests.' >&2
    exit 1
  fi
  mkdir -p "$(dirname "$binary")"
  local source temporary
  for source in "${sources[@]}" "${BASH_SOURCE[0]}" "$0"; do
    if [[ ! -x "$binary" || "$source" -nt "$binary" ]]; then
      printf 'Building native %s tool…\n' "$module" >&2
      # A concurrent build must never execute a partial binary.
      temporary="$(mktemp "$binary.build.XXXXXX")"
      trap 'rm -f "$temporary"' EXIT
      swiftc -parse-as-library -O -whole-module-optimization -num-threads 6 \
        -module-name "$module" "${sources[@]}" -o "$temporary"
      mv -f "$temporary" "$binary"
      break
    fi
  done
)
