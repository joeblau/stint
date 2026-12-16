# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy"]
# ///
"""Exercise both gantry directions, separate lamp housings and Spa's custom quads."""
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np

from signal_lenses import export_signals, lenses


ROAD = np.array([[-5, z, 5, z, 0] for z in (-10., 0., 10.)])


def panel(z, height=.8):
    return np.array([[-.2, 5., z], [.2, 5., z], [.2, 5. + height, z], [-.2, 5. + height, z]])


def boxes(count):
    h = .8 if count == 5 else .4
    return np.tile(np.vstack([panel(z, h) for z in (0., .1, -.1, 0., 0.)]), (count, 1))


class SignalExportTests(unittest.TestCase):
    def test_faces_follow_the_approach_direction(self):
        for road, direction in ((ROAD, -1.), (ROAD[::-1], 1.)):
            records = lenses(boxes(5), road)
            self.assertEqual(records.shape, (10, 7))
            self.assertEqual(records.dtype, np.dtype("<f4"))
            np.testing.assert_allclose(records[:, 1], direction * 11.)
            np.testing.assert_allclose(records[:, 2], [520.] * 5 + [560.] * 5)
            np.testing.assert_allclose(records[:, 4], direction)
            np.testing.assert_allclose(records[:, 6], 17.)

    def test_separate_housings_and_spa_faces(self):
        for points, n in ((boxes(10), 10), (np.tile(panel(0., .4), (40, 1)), 40)):
            records = lenses(points, ROAD)
            self.assertEqual(len(records), n)
            np.testing.assert_allclose(records[:, 2], 520.)

    def test_invalid_geometry_fails_closed(self):
        for points, road in ((boxes(3), ROAD), (boxes(5), ROAD * 0), (boxes(5) * 0, ROAD),
                             (np.full((100, 3), np.nan), ROAD)):
            with self.assertRaises(ValueError):
                lenses(points, road)

    def test_packaged_records_must_match_final_geometry(self):
        mesh = [("Temporary_Track_StartLights", [(None, {"POSITION": boxes(5)})])]
        with TemporaryDirectory() as tmp, patch("signal_lenses.read_glb", return_value=mesh):
            folder = Path(tmp)
            path = folder / "TestSignals.bin"
            export_signals(folder / "scene.glb", folder, "Test", ROAD)
            self.assertEqual(path.stat().st_size, 10 * 7 * 4)
            export_signals(folder / "scene.glb", folder, "Test", ROAD, check=True)
            with self.assertRaisesRegex(ValueError, "Stale start lenses"):
                export_signals(folder / "scene.glb", folder, "Test", ROAD[::-1], check=True)


if __name__ == "__main__":
    unittest.main()
