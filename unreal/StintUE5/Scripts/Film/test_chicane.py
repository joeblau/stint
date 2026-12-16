# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy"]
# ///
"""Regression checks for the three pinched apexes in the raw surveys."""
from pathlib import Path
import unittest

import numpy as np

from Season.chicane import ChicaneGrade, GRADES


def fixture(cid):
    base = Path(__file__).resolve().parents[3] / 'Assets' / cid
    road = np.fromfile(base / (cid.capitalize()+'Road.bin'), '<f4').reshape(-1, 5).astype(float)
    bank = np.fromfile(base / (cid.capitalize()+'Bank.bin'), '<f4').reshape(-1, 3).astype(float)
    left = np.column_stack((road[:, 0], bank[:, 0], road[:, 1]))
    right = np.column_stack((road[:, 2], bank[:, 1], road[:, 3]))
    # The asphalt has four separate ribbons with duplicated seam vertices.
    samples = np.linspace(left, right, 5)
    samples[:, :, 1] += np.array([0., .018, .025, .018, 0.])[:, None]
    samples = np.concatenate((samples, samples[:, :1]), axis=1)
    ribbons = np.stack((samples[:-1], samples[1:]), axis=2)
    return ChicaneGrade(road, *GRADES[cid]), bank, ribbons


class ChicaneTests(unittest.TestCase):
    def test_graded_inside_edge_matches_survey_and_keeps_crown(self):
        for cid, side in [('miami', 1), ('spielberg', 1), ('austin', 0)]:
            with self.subTest(cid=cid):
                grade, bank, rows = fixture(cid)
                original = rows.copy()
                before = bank.copy()
                grade.update('Permanent_Track_Asphalt', rows.reshape(-1, 3), None)
                grade.bank(bank)
                np.testing.assert_array_equal(rows[..., ::2], original[..., ::2])
                np.testing.assert_array_equal(rows[1, :, 1], original[1, :, 1])
                np.testing.assert_array_equal(rows[:-1, :, 1], rows[1:, :, 0])
                np.testing.assert_array_equal(rows[:, 0], rows[:, -1])
                np.testing.assert_allclose(rows[0, :-1, 0, 1], bank[:, 0])
                np.testing.assert_allclose(rows[3, :-1, 1, 1], bank[:, 1])
                np.testing.assert_array_equal(bank[:, 1-side], before[:, 1-side])
                edge = rows[3*side, :-1, side]
                dist = np.linalg.norm(edge[:, ::2]-grade.origin, axis=1)
                np.testing.assert_array_equal(bank[dist >= grade.radius], before[dist >= grade.radius])
                inside = edge[dist < grade.core]
                self.assertGreater(len(inside), 2)
                ds = np.linalg.norm(np.diff(inside[:, ::2], axis=0), axis=1)
                self.assertTrue(np.all(np.abs(np.diff(inside[:, 1])) < .25*ds))

    def test_kerb_profiles_survive_both_quad_windings(self):
        for cid in ('miami', 'spielberg', 'austin'):
            grade, _, rows = fixture(cid)
            grade.update('Permanent_Track_Asphalt', rows.reshape(-1, 3), None)
            profile = [.015, .140, .030] if cid == 'austin' else [.015, .075]
            for winding in ([0, 1, 2, 3], [0, 3, 2, 1]):
                with self.subTest(cid=cid, winding=winding):
                    quads = []
                    for j, (a, b) in enumerate(zip(profile, profile[1:])):
                        x = .3*j
                        quad = np.array([[x, a, 0.], [x+.3, b, 0.],
                                         [x+.3, b, .1], [x, a, .1]])
                        quads.extend(quad[winding])
                    p = np.array(quads)
                    p[:, ::2] += grade.origin
                    expected = p[:, 1].copy()
                    grade.update(grade.raised_kerb or 'Permanent_Track_Kerbs_A', p, None)
                    plane = (p[:, ::2]-grade.origin) @ grade.grade[:2] + grade.grade[2]
                    np.testing.assert_allclose(p[:, 1]-plane, expected, atol=1.e-8)


if __name__ == '__main__':
    unittest.main()
