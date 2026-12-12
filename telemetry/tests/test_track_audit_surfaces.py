"""Topology and schema verification across all 40 bundled circuit centerlines and surface overlays."""
import json
import math
import unittest
from pathlib import Path

from shapely.geometry import shape
from shapely.validation import explain_validity

ROOT = Path(__file__).resolve().parents[2]
RESOURCES = ROOT / "apple" / "Stint" / "Resources"
SUMMARY = ROOT / "telemetry" / "reports" / "track-audit-summary.json"

REQUIRED_2025_2026 = {
    "melbourne", "shanghai", "suzuka", "sakhir", "jeddah", "miami", "imola",
    "monaco", "barcelona", "montreal", "spielberg", "silverstone",
    "spafrancorchamps", "budapest", "zandvoort", "monza", "madrid", "baku",
    "sepang", "singapore", "austin", "mexicocity", "interlagos", "lasvegas",
    "lusail", "yasmarina",
}


class BundledTrackSurfacesTest(unittest.TestCase):
    def test_all_40_circuits_have_valid_centerline_and_surface(self):
        centerlines = sorted(p for p in RESOURCES.glob("*.geojson") if ".surface." not in p.name)
        surfaces = sorted(RESOURCES.glob("*.surface.geojson"))
        c_ids = {p.stem for p in centerlines}
        s_ids = {p.name.removesuffix(".surface.geojson") for p in surfaces}

        self.assertEqual(len(c_ids), 40)
        self.assertEqual(c_ids, s_ids, "Every bundled circuit must have a matching .surface.geojson")
        self.assertTrue(REQUIRED_2025_2026.issubset(c_ids), f"Missing 2025/2026 circuits: {REQUIRED_2025_2026 - c_ids}")

        for cid in sorted(c_ids):
            # 1. Centerline checks
            c_doc = json.loads((RESOURCES / f"{cid}.geojson").read_text())
            self.assertEqual(c_doc["type"], "FeatureCollection")
            coords = c_doc["features"][0]["geometry"]["coordinates"]
            self.assertGreaterEqual(len(coords), 100, f"{cid}: centerline unexpectedly sparse")
            self.assertEqual(coords[0][:2], coords[-1][:2], f"{cid}: centerline must be closed")
            for lon, lat in (c[:2] for c in coords):
                self.assertTrue(math.isfinite(lon) and math.isfinite(lat))
                self.assertLessEqual(abs(lon), 180.0)
                self.assertLessEqual(abs(lat), 85.0)

            # 2. Surface overlay schema + Shapely topology checks
            s_doc = json.loads((RESOURCES / f"{cid}.surface.geojson").read_text())
            self.assertEqual(s_doc["type"], "FeatureCollection")
            road_count = 0
            edge_count = 0
            for feat in s_doc["features"]:
                props = feat["properties"]
                kind = props["kind"]
                geom = shape(feat["geometry"])
                self.assertTrue(geom.is_valid and not geom.is_empty, f"{cid} {kind}: {explain_validity(geom)}")
                if kind == "road_surface":
                    self.assertEqual(feat["geometry"]["type"], "Polygon")
                    self.assertNotIn("sector", props)
                    self.assertNotIn("color", props)
                    road_count += 1
                elif kind in ("road_edge", "sector_edge", "kerb"):
                    self.assertEqual(feat["geometry"]["type"], "LineString")
                    self.assertEqual(props["strokeUnits"], "screen-pixels")
                    self.assertTrue(0 < props["strokePixels"] <= 8)
                    self.assertIn(props["edgeSide"], ("inner", "outer"))
                    if kind == "kerb":
                        self.assertTrue(props["weak"])
                        self.assertLessEqual(props["confidence"], 0.3)
                    else:
                        edge_count += 1
            self.assertGreaterEqual(road_count, 1, f"{cid}: missing road_surface")
            self.assertGreaterEqual(edge_count, 2, f"{cid}: missing inner/outer road edges")

    def test_openf1_2025_2026_containment_summary(self):
        summary = json.loads(SUMMARY.read_text())
        self.assertEqual(summary["totalCircuits"], 40)
        by_id = {c["id"]: c for c in summary["circuits"]}
        checked = 0
        for cid in REQUIRED_2025_2026:
            entry = by_id[cid]
            f1 = entry.get("openf1")
            if not f1:
                continue
            checked += 1
            self.assertGreaterEqual(f1["insideRoadPct"], 90.0, f"{cid}: OpenF1 inside road too low ({f1['insideRoadPct']}%)")
            self.assertGreaterEqual(f1["inside1_5mPct"], 95.0, f"{cid}: OpenF1 within 1.5m too low ({f1['inside1_5mPct']}%)")
            if "directionMatches" in f1:
                self.assertTrue(f1["directionMatches"], f"{cid}: centerline traversal direction reversed vs OpenF1")
        self.assertEqual(checked, 25, "Expected all 25 2025/2026 F1 race circuits validated against OpenF1")


if __name__ == "__main__":
    unittest.main()
