# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy", "scipy", "shapely>=2.1", "pyarrow", "rasterio"]
# ///
"""Run with uv run unreal/Tools/circuit_builder/qa/test_city.py."""
from pathlib import Path
from types import SimpleNamespace
import sys
import unittest

import numpy as np
from shapely.geometry import Polygon, box

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from circuit_builder import city


class TestCity(unittest.TestCase):
    def setUp(self):
        self.shell = Polygon(box(0, 0, 24, 24).exterior, [box(2, 2, 22, 22).exterior])
        grid = np.full((48, 48), 13.)
        self.survey = SimpleNamespace(nx=48, nz=48, cell_m=1., x_min=0., z_min=0.,
                                      dtm=np.full_like(grid, 5.), classified_roof=grid)

    def test_roof_sampling_avoids_courtyard_and_adjacent_tower(self):
        frame = SimpleNamespace(lonlat_to_xz=lambda x, z: (x*2, z*2))
        self.assertEqual(city.local_polygon(frame, self.shell).area, self.shell.area*4)
        self.survey.classified_roof[2:22, 2:22] = 102.
        self.survey.classified_roof[:, 24:] = 82.
        self.assertEqual(city.measured_roof(self.survey, self.shell), 13.)
        self.survey.classified_roof[:, :24] = np.nan
        self.assertIsNone(city.measured_roof(self.survey, self.shell))

    def test_infill_preserves_void_and_road(self):
        self.survey.classified_roof[:] = np.nan
        self.survey.classified_roof[3:21, 3:21] = 35.
        self.survey.classified_roof[4:19, 30:46] = 22.
        road = box(31, 0, 44, 48)
        self.assertFalse(list(city.missing_roofs(self.survey, [self.shell], road)))
        self.assertEqual(len(list(city.missing_roofs(self.survey, [self.shell], None))), 1)

    def test_shoreline_and_quay(self):
        self.survey.sample_dtm = lambda x, z: (np.full_like(x, 13.), None)
        self.assertFalse(city.on_dry_land(self.survey, self.shell, box(25,10,48,48)))
        self.assertTrue(city.on_dry_land(self.survey, self.shell, box(36,10,48,48)))
        self.survey.sample_dtm = lambda x, z: (np.full_like(x, 2.), None)
        self.assertFalse(city.on_dry_land(self.survey, self.shell, None))

    def test_tower_podium_and_open_ground_floor(self):
        site = box(0, 0, 30, 30)
        tower = box(12, 0, 30, 30)
        parts = city.volumes(site, [(site, 0, 8), (tower, 0, 65)], 0, 32)
        self.assertEqual(sorted((p.area,h) for p, _, h in parts), [(360.,8),(540.,65)])
        self.assertEqual(city.clearance({"min_floor":2}), 6.4)
        self.assertEqual(city.volumes(site, [], 4, 18), [(site,4,18)])
        self.assertFalse(city.usable_fragment(box(0, 0, 50, 1), 275))


if __name__ == "__main__":
    unittest.main()
