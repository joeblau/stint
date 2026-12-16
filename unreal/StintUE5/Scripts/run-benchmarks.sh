#!/usr/bin/env bash
# Repeatable end-to-end Stint benchmark suite:
#   1. 33-lap real telemetry motion smoothness benchmark (120 Hz, all 23 circuits)
#   2. 23-circuit geospatial reconstruction & automated geometry validation summary
#   3. Live UE 5.9 Shipping zero-copy IOSurface FPS, frame pacing (p50/p95/p99), RSS memory & screenshots
#   4. Telemetry Bun unit tests & Apple Swift/XCTest unit test suite
set -euo pipefail
cd "$(dirname "$0")/../../.."
ROOT="$PWD"
OUT_DIR="${1:-$ROOT/build/benchmarks/season-2026}"
mkdir -p "$OUT_DIR"

echo "================================================================"
echo " [1/4] 33-Lap Telemetry Motion Benchmark (120 Hz)"
echo "================================================================"
swiftc -O -D BENCHMARK_MOTION \
  "$ROOT/apple/Stint/Models/ReplayMotion.swift" \
  "$ROOT/apple/Scripts/benchmark-motion.swift" \
  -o "$OUT_DIR/benchmark-motion"
"$OUT_DIR/benchmark-motion" "$OUT_DIR/motion-after.csv"

echo "================================================================"
echo " [2/4] 23-Circuit Geospatial Accuracy & Validation Audit"
echo "================================================================"
python3 - "$ROOT" "$OUT_DIR/geometry-summary.json" <<'PY'
import json, sys
from pathlib import Path
root = Path(sys.argv[1])
out_path = Path(sys.argv[2])
vals = []
for p in sorted((root / "unreal/Assets").glob("*/*-validation.json")):
    vals.append(json.loads(p.read_text()))
passed = sum(1 for v in vals if v.get("passed"))
print(f"Circuits validated: {passed}/{len(vals)} PASS")
for v in sorted(vals, key=lambda x: x["circuitID"]):
    obs = sum(v.get("roadPrismObstructions", {}).values())
    esc_blk = sum(e.get("blockingTriangles", 0) for e in v.get("escapeOpenings", []))
    print(f"  {v['circuitID']:18s} len={v['lapLengthMeters']:6.1f}m (FIA {v['fiaLengthMeters']:6.1f}m, {v['lengthDeltaPercent']:+5.2f}%) "
          f"elev={v['elevationRangeMeters']['span']:6.2f}m bank={v['maxBankingDegrees']:5.2f}deg "
          f"obs={obs} esc_blk={esc_blk} pass={v['passed']}")
out_path.write_text(json.dumps(vals, indent=2))
assert passed == 23, f"Expected 23 passing circuits, got {passed}"
PY

echo "================================================================"
echo " [3/4] UE 5.9 Shipping Live Renderer Benchmark (IOSurface STV2)"
echo "================================================================"
BENCH_CIRCUITS="${BENCH_CIRCUITS:-monaco miami suzuka spafrancorchamps zandvoort austin baku singapore lasvegas yasmarina}"
uv run "$ROOT/unreal/StintUE5/Scripts/benchmark_renderer.py" $BENCH_CIRCUITS --duration 5.0 --out "$OUT_DIR/ue5"

echo "================================================================"
echo " [4/4] Automated Unit Tests (Telemetry + Swift/XCTest)"
echo "================================================================"
(cd "$ROOT/telemetry" && bun test)
(cd "$ROOT/apple" && xcodebuild -quiet -project Stint.xcodeproj -scheme Stint \
  -destination "platform=macOS,arch=$(uname -m)" -derivedDataPath build \
  ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO -only-testing:StintTests test)

echo "================================================================"
echo " Benchmark suite complete -> $OUT_DIR"
echo "================================================================"
