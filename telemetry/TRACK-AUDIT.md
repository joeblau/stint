# Full Track Location Audit (2025, 2026 & Bundled Circuits)

Generated: `2026-12-12T19:42:44Z` across **40 bundled circuits** (23 active 2026 calendar circuits, 3 additional 2025 circuits: Imola, Sakhir, Jeddah, and 14 historic circuits).

## Root Causes Identified & Fixed

1. **Sparse/outdated `bacinger` centerlines (`apple/Stint/Resources/<id>.geojson`)**: Original outlines had 80–170 vertices (segments up to 860 m), outdated layouts (Melbourne pre-2022 T9–10 chicane, Barcelona pre-2023 final chicane), reversed traversal on Singapore, and 10–17 m street-corridor offsets on Las Vegas Blvd and Singapore.
2. **Miami-only surface overlay policy (`CircuitEdgeOverlay.swift`)**: Previously only `miami` loaded a measured `.surface.geojson` polygon; all other 39 circuits fell back to a uniform 12 m stroke with flat elevation. Generalized to `CircuitSurfacePolicy` with geographic fallback resolution (`CircuitEdgeDocument.resolveCircuitID`) so all 40 circuits—including imported OpenF1 replays—render measured road polygons, edges, imagery-supported kerbs, and realistic MapKit elevation. Figure-8 crossing circuits (Suzuka) use overlapping simple road polygons so MapKit `eoFill` never punches a hole at the overpass.
3. **Missing ICP & ellipsoidal scaling in `OpenF1MapTransform` (`OpenF1Replay.swift`)**: Previously used a single 256-sample uniform arc-length correspondence with spherical `111,320 m/deg` scaling and no spatial glitch rejection—leaving 43.8% of racing-speed samples in Monza >6 m off centerline (up to 14.5 m). Upgraded to WGS-84 ellipsoidal tangent-plane projection, 15-iteration trimmed point-to-polyline ICP, spatial teleport-glitch lap rejection (catching observed glitches in Budapest 2026 and Shanghai 2026), and best-of-5 clean lap selection.
4. **Fresh dark-asphalt and cloud failure modes in imagery extraction**: Upgraded to adaptive local-asphalt + white-line/paint-apron edge cues with circular Viterbi DP tracking (fixing Interlagos, Lusail, and Yas Marina dark resurfaced asphalt) and cloud-free Esri Clarity imagery for Silverstone.

## Accuracy & Provenance Notes

- **Coordinate precision**: All 40 centerlines (`*.geojson`) and surface overlays (`*.surface.geojson`) are stored in WGS-84 (`EPSG:4326`) at 8 decimal places (~1.1 mm coordinate quantization).
- **Physical accuracy bounds**: Source satellite/aerial imagery is z18–z19 (~0.21–0.60 m/px; 0.27 m/px county orthophoto for Miami). Coordinates remain honestly marked `verified: false` (imagery- and telemetry-derived, not ground-surveyed).
- **Preserved Miami asset**: `apple/Stint/Resources/miami.surface.geojson` retains its county-imagery extraction, FIA 2026 timing lines, and 25 onboard-reviewed kerbs (verified 100.0% OpenF1 containment).
- **Demolished/under-construction venues**: `jacarepagua` (demolished 2012) retains its historical outline with a documented 13 m nominal surface; `madrid` (Madring, mid-construction in Esri imagery) retains the built layout verified to 99.0% containment against real 2026 Madring GP OpenF1 telemetry (`sk=11369`).

## Complete 40-Circuit Audit Results

| Circuit | Tier | Centerline Source | Length (m) | FIA (m) | Max Shift vs Old (m) | Imagery Measured | Width Range (m) | Kerbs | OpenF1 RMS (old→new m) | Inside Road | ≤1.5 m |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: | ---: |
| `austin` | 2026 | `osm-relation(346pts)` | 5497 | 5513 | 3.5 | 83.6% | 9.2–21.0 | 40 | 3.30 → 3.24 | 98.5% | 99.5% |
| `baku` | 2026 | `bacinger-smoothed` | 5959 | 6003 | 2.7 | 31.1% | 8.0–16.0 | 0 | 3.62 → 3.47 | 93.5% | 96.5% |
| `barcelona` | 2026 | `osm-relation(224pts)` | 4674 | 4657 | 9.0 | 67.6% | 8.5–15.3 | 29 | 2.53 → 2.40 | 97.6% | 100.0% |
| `budapest` | 2026 | `osm-relation(428pts)` | 4378 | 4381 | 9.7 | 73.3% | 8.5–21.0 | 11 | 2.68 → 2.78 | 97.8% | 99.0% |
| `interlagos` | 2026 | `bacinger-smoothed` | 4294 | 4309 | 2.6 | 53.4% | 9.0–21.0 | 0 | 3.37 → 3.55 | 96.2% | 100.0% |
| `lasvegas` | 2026 | `bacinger-smoothed+openf1-corridor` | 6159 | 6201 | 17.2 | 19.1% | 10.0–15.0 | 0 | 5.44 → 0.52 | 100.0% | 100.0% |
| `lusail` | 2026 | `bacinger-smoothed` | 5426 | 5419 | 3.9 | 77.7% | 9.0–20.8 | 25 | 2.05 → 2.46 | 99.4% | 100.0% |
| `madrid` | 2026 | `bacinger-smoothed` | 5445 | 5470 | 0.0 | 0.0% | 10.8–12.4 | 0 | 2.49 → 2.49 | 99.0% | 99.5% |
| `melbourne` | 2026 | `osm-relation(308pts)` | 5304 | 5278 | 26.7 | 68.5% | 9.3–16.0 | 0 | 5.16 → 2.87 | 98.5% | 99.4% |
| `mexicocity` | 2026 | `bacinger-smoothed` | 4303 | 4304 | 2.3 | 52.0% | 8.5–16.8 | 1 | 3.13 → 3.08 | 95.2% | 99.7% |
| `miami` | 2026 | `bacinger+county-surface-verified` | 5430 | 5412 | 0.0 | county | county | 26 | 3.03 | 100.0% | 100.0% |
| `monaco` | 2026 | `bacinger-smoothed` | 3330 | 3337 | 1.2 | 34.9% | 8.0–13.3 | 0 | 2.68 → 2.63 | 92.2% | 96.9% |
| `montreal` | 2026 | `osm-relation(233pts)` | 4369 | 4361 | 5.1 | 44.5% | 10.0–14.6 | 6 | 2.56 → 2.52 | 98.6% | 100.0% |
| `monza` | 2026 | `osm-relation(293pts)` | 5797 | 5793 | 3.7 | 68.5% | 8.6–15.7 | 0 | 2.70 → 2.57 | 94.8% | 97.5% |
| `sepang` | 2026 | `bacinger-smoothed` | 5544 | 5543 | 3.8 | 43.0% | 9.0–18.4 | 0 | — | — | — |
| `shanghai` | 2026 | `osm-relation(256pts)` | 5456 | 5451 | 5.0 | 94.0% | 11.6–18.4 | 12 | 1.21 → 0.84 | 100.0% | 100.0% |
| `silverstone` | 2026 | `osm-relation(506pts)` | 5891 | 5891 | 4.1 | 91.6% | 9.5–18.4 | 44 | 3.79 → 4.01 | 93.5% | 98.1% |
| `singapore` | 2026 | `bacinger-smoothed+openf1-corridor` | 4848 | 4940 | 13.9 | 23.1% | 9.3–16.0 | 0 | 4.58 → 0.73 | 100.0% | 100.0% |
| `spafrancorchamps` | 2026 | `osm-relation(329pts)` | 7007 | 7004 | 7.7 | 68.7% | 8.5–19.0 | 4 | 2.57 → 2.70 | 97.2% | 98.8% |
| `spielberg` | 2026 | `bacinger-smoothed` | 4312 | 4318 | 2.6 | 87.5% | 8.8–18.2 | 25 | 2.58 → 2.79 | 97.6% | 100.0% |
| `suzuka` | 2026 | `osm-relation(268pts)` | 5805 | 5807 | 4.6 | 40.7% | 8.5–20.4 | 12 | 2.03 → 1.86 | 100.0% | 100.0% |
| `yasmarina` | 2026 | `bacinger-smoothed` | 5281 | 5281 | 2.5 | 82.3% | 9.1–18.3 | 0 | 3.45 → 3.30 | 100.0% | 100.0% |
| `zandvoort` | 2026 | `osm-relation(597pts)` | 4259 | 4259 | 3.6 | 92.7% | 8.5–19.0 | 0 | 2.78 → 2.67 | 100.0% | 100.0% |
| `imola` | 2025 | `bacinger-smoothed` | 4903 | 4909 | 2.3 | 78.3% | 8.5–15.5 | 2 | 2.45 → 2.34 | 99.7% | 100.0% |
| `jeddah` | 2025 | `osm-raceway(310pts)` | 6171 | 6174 | 4.4 | 34.8% | 10.0–16.0 | 8 | 3.57 → 3.17 | 97.5% | 99.7% |
| `sakhir` | 2025 | `bacinger-smoothed` | 5410 | 5412 | 3.7 | 51.8% | 9.7–21.0 | 0 | 3.66 → 3.63 | 94.5% | 97.4% |
| `buenosaires` | historic | `bacinger-smoothed` | 4298 | 4259 | 2.9 | 65.8% | 8.5–17.6 | 1 | — | — | — |
| `estoril` | historic | `osm-streets(432pts)` | 4164 | 4182 | 6.1 | 89.4% | 8.5–17.1 | 0 | — | — | — |
| `hockenheim` | historic | `osm-relation(267pts)` | 4574 | 4574 | 5.0 | 44.6% | 9.4–18.7 | 1 | — | — | — |
| `indianapolis` | historic | `bacinger-smoothed` | 4081 | 4192 | 2.8 | 70.4% | 10.3–18.7 | 0 | — | — | — |
| `istanbul` | historic | `osm-raceway(240pts)` | 5338 | 5338 | 10.6 | 88.5% | 11.2–21.0 | 1 | — | — | — |
| `jacarepagua` | historic | `bacinger-smoothed` | 4968 | 5031 | 0.0 | 0.0% | 13.0–13.0 | 0 | — | — | — |
| `kyalami` | historic | `osm-raceway(168pts)` | 4512 | 4522 | 4.6 | 93.9% | 9.3–19.6 | 13 | — | — | — |
| `lecastellet` | historic | `bacinger-smoothed` | 5825 | 5842 | 3.7 | 75.7% | 8.7–17.2 | 1 | — | — | — |
| `magnycours` | historic | `osm-relation(345pts)` | 4455 | 4411 | 3.4 | 71.4% | 8.5–16.7 | 1 | — | — | — |
| `mugello` | historic | `osm-relation(620pts)` | 5252 | 5245 | 3.2 | 87.3% | 8.5–16.1 | 37 | — | — | — |
| `nurburgring` | historic | `osm-streets(346pts)` | 5141 | 5148 | 2.7 | 80.1% | 8.5–17.5 | 1 | — | — | — |
| `portimao` | historic | `osm-relation(171pts)` | 4630 | 4653 | 4.3 | 95.2% | 11.5–19.1 | 44 | — | — | — |
| `sochi` | historic | `bacinger-smoothed` | 5848 | 5848 | 3.7 | 16.9% | 11.0–17.8 | 8 | — | — | — |
| `watkinsglen` | historic | `osm-relation(156pts)` | 5454 | 5430 | 5.0 | 87.4% | 9.2–20.9 | 13 | — | — | — |

## Visual QA & Reproducibility

- Full-circuit aerial overlays + 4 native-resolution corner crops for all 40 circuits: `telemetry/reports/track-audit-qa/<id>.png`
- Machine-readable summary: `telemetry/reports/track-audit-summary.json`
- Rebuild scripts: `telemetry/scripts/imagery/fetch-audit-sources.py`, `telemetry/scripts/imagery/audit-tracks.py`
- Verification test suite: `telemetry/tests/test_track_audit_surfaces.py` and `apple/StintTests/CircuitEdgeOverlayTests.swift`
