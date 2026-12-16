# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "scipy>=1.14", "shapely>=2.0"]
# ///
"""Regression checks for covered pit lanes. Run with uv run on this file."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from circuit_builder.qa.qa_geometry import Projector, evaluate, pit_metrics
from circuit_builder.underpass import supported_height


class PitUnderpassTests(unittest.TestCase):
    def test_only_roof_below_verge_is_a_support(self):
        # A sloped slab crosses only the first two samples. A vertical wall
        # and a slice above the verge must never substitute for the slab.
        slab = np.array([[0., 4., 0.], [4., 6., 0.], [0., 4., 4.]])
        vertices = np.vstack([slab, slab + [0, 10, 0]])
        triangles = np.array([[0, 1, 2], [3, 4, 5], [1, 0, 3]])
        edge = np.array([[1., 7., 1.], [2., 7., 1.], [3., 7., 3.]])
        terrain = np.array([-1., 5.5, -2.])
        heights = supported_height(edge, terrain, (vertices, triangles))
        np.testing.assert_allclose(heights, [4.5, 5.5, -2.])
        np.testing.assert_array_equal(terrain, [-1., 5.5, -2.])

    def test_clearance_measured_only_under_crossing(self):
        road = np.array([[-10., 6., 0.], [0., 6., 0.], [10., 6., 0.]])
        pit = np.array([[0., 6., -10.], [0., 0., 0.], [0., 6., 10.]])
        span = {"from_ll": [0, -10], "to_ll": [0, 10]}
        ctx = SimpleNamespace(pit=pit, proj=Projector(road, closed=False), manifest={},
                              frame=SimpleNamespace(lonlat_to_xz=lambda x, z: (x, z)),
                              doc={"pit": {"tunnels": [span]}},
                              road=SimpleNamespace(L=road-[0, 0, 4], R=road+[0, 0, 4], n=3))
        metrics = pit_metrics(ctx)
        self.assertEqual(metrics["pit_tunnel_separation_m"], 6.)
        self.assertFalse(any(i["check"] == "pit_tunnel" for i in evaluate(metrics, "example", ctx.doc)))
        pit[1, 1] = 5.376
        metrics = pit_metrics(ctx)
        self.assertEqual(metrics["pit_tunnel_separation_m"], 0.624)
        self.assertTrue(any(i["check"] == "pit_tunnel" for i in evaluate(metrics, "example", ctx.doc)))
        ctx.doc = {}
        self.assertNotIn("pit_tunnel_separation_m", pit_metrics(ctx))


if __name__ == "__main__":
    unittest.main()
