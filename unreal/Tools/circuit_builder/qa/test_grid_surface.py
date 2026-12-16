# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=1.26", "scipy>=1.12", "shapely>=2.1"]
# ///
"""Deterministic road and grid tests. Run with uv run on this file."""

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from circuit_builder.grid_surface import BIAS_M, Surface, layout
from circuit_builder.qa.qa_geometry import Prim
from circuit_builder.qa.qa_grid import WHITE_LINES, paint_occlusion


def box(x, z, w, d):
    return np.array([[x - w, z - d], [x - w, z + d], [x + w, z + d], [x + w, z - d]])


def slab(x0, x1, lift):
    xz = np.array([[x0, -2], [x0, 2], [x1, 2], [x1, -2]])
    y = xz[:, 0] * 0.04 - xz[:, 1] * 0.09 + lift
    return np.c_[xz[:, 0], y, xz[:, 1]][[[0, 1, 2], [2, 3, 0]]]


class PaintTest(unittest.TestCase):
    def test_bank_grade_and_resurfacing(self):
        road = Surface([(slab(-3, 3, 0), False), (slab(0, 3, 0.012), True)])
        tri, coverage, height = road.paint(box(0, 0, 2, 1.5))
        self.assertGreater(len(tri), 2)
        self.assertAlmostEqual(coverage, 1.0, places=6)
        self.assertTrue(np.allclose(height, BIAS_M, atol=1.0e-6))
        centres = tri.mean(axis=1)
        # A fresh strip begins at x=0. No paint triangle may bridge the step.
        self.assertTrue(np.all(tri[:, :, 0].min(1) * tri[:, :, 0].max(1) >= 0))
        expected = centres[:, 0] * 0.04 - centres[:, 2] * 0.09 + 0.012 * (centres[:, 0] > 0) + BIAS_M
        self.assertTrue(np.allclose(centres[:, 1], expected, atol=1.0e-6))

    def test_missing_road(self):
        road = Surface([(slab(-3, 3, 0), False)])
        with self.assertRaisesRegex(ValueError, "no road support"):
            road.paint(box(40, 0, 1, 1))

    def test_pit_merge_masks_pole_but_white_border_can_meet_stripe(self):
        # Pole rail and transverse stripe both sit 5 mm above a flat road.
        query = np.array([[[-1, 0], [1, 0]], [[-1, 5], [1, 5]]])
        paint_y = np.full((2, 2), BIAS_M)
        short = np.array([True, False])

        def panel(z, height):
            vertices = np.array([[0, height, z - 2], [0, height, z + 2], [4, height, z]])
            return [Prim(vertices, np.array([[0, 1, 2]]), None, "")]

        pit = "Permanent_Track_PitLane"
        meshes = {pit: panel(0, 0.016), WHITE_LINES: panel(5, 0.018)}
        hidden, layers = paint_occlusion(meshes, query, paint_y, short)
        self.assertEqual(hidden.tolist(), [[False, True], [False, False]])
        self.assertEqual(layers, {pit: {"samples": 1, "maxMm": 11.0, "barIndices": [0]}})
        meshes[pit] = panel(0, 0.0)
        hidden, layers = paint_occlusion(meshes, query, paint_y, short)
        self.assertFalse(hidden.any())
        self.assertEqual(layers, {})


class LayoutTest(unittest.TestCase):
    def setUp(self):
        # Road zero is halfway down a 1 km northbound straight on a closed loop.
        mid = np.array([[0, 0], [0, -500], [100, -500], [100, 500], [0, 500]], float)
        self.road = np.c_[mid - [6, 0], mid + [6, 0]]
        self.paint = [box(0.0, 0.0, 6.0, 0.4)]
        for i in range(22):
            x, z = (-1 if i % 2 == 0 else 1) * 2.2, 27.0 + i * 8
            self.paint += [box(x, z - 2.1, 1.15, 0.11), box(x - 1.05, z, 0.08, 2.1), box(x + 1.05, z, 0.08, 2.1)]
        self.lights = np.array([[0.0, 7.0, 0.0]])

    def build(self, **kwargs):
        return layout(self.road, np.array(self.paint), self.lights, kwargs, {})

    def test_pre_origin_start_and_separate_control_preserve_grid(self):
        old, _ = self.build()
        result, paint = self.build(start_offset_m=-23, control_offset_m=122)
        self.assertEqual(len(paint), 68)
        self.assertEqual(result["gridS"], 2177.0)
        self.assertEqual(result["timingS"], 2055.0)
        self.assertEqual(result["gridSlots"][0]["offsetFromStartM"], -4.0)
        self.assertEqual(result["gridSlots"][0]["s"], old["gridSlots"][0]["s"])
        self.assertEqual(result["gantryS"], 0.0)

    def test_control_after_start_and_pole_mirror(self):
        result, paint = self.build(pole_side="right", control_offset_m=-130)
        self.assertEqual(result["timingS"], 130.0)
        self.assertEqual(result["gridSlots"][0]["lateralM"], 2.2)
        self.assertEqual(result["gridSlots"][1]["lateralM"], -2.2)
        self.assertTrue(np.allclose(np.mean(paint[1:3], (0, 1)), [2.2, 27]))
        self.assertEqual(result["gridSlots"][0]["side"], "right")

    def test_double_start(self):
        self.paint.extend([box(0.0, -149.65, 6.0, 0.15), box(0.0, -150.35, 6.0, 0.15)])
        result, paint = self.build()
        self.assertEqual(len(paint), 69)
        self.assertEqual(result["gridS"], 150.0)
        self.assertEqual(result["timingS"], 0.0)

    def test_pole_crossbar_clears_stripe_without_changing_pitch(self):
        for component in self.paint[1:]:
            component[:, 1] -= 27
        result, paint = self.build()
        self.assertGreaterEqual(result["polePaintGapM"], 1.0)
        self.assertGreater(paint[0, :, 1].min(), paint[-1, :, 1].max() + 1)
        spacing = np.diff([a["offsetFromStartM"] for a in result["gridSlots"]])
        self.assertTrue(np.allclose(spacing, -8))


if __name__ == "__main__":
    unittest.main()
