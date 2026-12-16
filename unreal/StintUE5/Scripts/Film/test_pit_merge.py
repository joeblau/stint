# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy", "shapely>=2.1"]
# ///
"""Regression checks for the live race set pit elevation pass."""
import unittest

import numpy as np

from pit_merge import PitMerge, clear_pit_overlap


def scene():
    # A straight section on a 1% incline and a 2% crossfall, with the return
    # leg far enough away for the test points to select the straight.
    x = np.arange(0., 610., 2.)
    left = np.column_stack((x, .01*x-.1, np.full_like(x, -5.)))
    right = left + [0., .2, 10.]
    asphalt = np.stack([left, right], axis=1)
    asphalt = np.vstack([asphalt, asphalt[::-1]+[0., 0., 200.], asphalt[:1]])
    s = np.arange(4., 604., 3.)
    lane = np.column_stack((s, .01*s, np.full_like(s, 9.), np.full_like(s, 23.)))
    pit = np.stack([lane[:, :3]-[0, -.015, 5.], lane[:, :3]+[0, .015, 5.]], axis=1)
    return lane, pit, asphalt


def apply(lane, pit, asphalt, cid="barcelona"):
    m = PitMerge(cid, len(asphalt)-1, lane)
    m.update("Permanent_Track_Asphalt", asphalt.reshape(-1, 3))
    m.update("Permanent_Track_PitLane", pit.reshape(-1, 3))
    return m


class MergeTests(unittest.TestCase):
    def test_pit_diagonal_does_not_occlude_pole_paint(self):
        # A buried 5 mm rail in Monaco showed why sampling pit vertices alone
        # misses collisions. Here the only overlap lies inside the pit face.
        asphalt = np.array([[[0., 2., 0.], [1., 2., 0.], [0., 2., 1.]]])
        points = np.array([[-1., 2.016, -1.], [4., 2.016, -1.], [-1., 2.016, 4.]])
        triangles = np.array([[0, 1, 2]])
        original = points.copy()
        self.assertGreater(clear_pit_overlap(asphalt, points, triangles), 0.)
        np.testing.assert_array_equal(points[:, ::2], original[:, ::2])
        weights = np.array([[.6, .2, .2], [.4, .4, .2], [.4, .2, .4]])
        self.assertLessEqual((weights @ points[:, 1]).max(), 1.997001)
        self.assertEqual(clear_pit_overlap(asphalt, points, triangles), 0.)

    def test_separate_decks_and_distant_faces_are_unchanged(self):
        asphalt = np.array([[[0., 2., 0.], [1., 2., 0.], [0., 2., 1.]]])
        triangles = np.array([[0, 1, 2]])
        for shift in ([0., 6., 0.], [0., -6., 0.], [5., .015, 0.]):
            points = asphalt[0] + shift
            original = points.copy()
            self.assertEqual(clear_pit_overlap(asphalt, points, triangles), 0.)
            np.testing.assert_array_equal(points, original)

    def test_bank_and_survey_agree_at_exit(self):
        lane, pit, road = scene()
        pit[-14:, :, 1] -= .54
        lane[-14:, 1] -= .54
        before, width, ground = lane.copy(), pit.copy(), road.copy()
        m = apply(lane, pit, road)
        self.assertTrue(m.active)
        np.testing.assert_allclose(pit[-1, :, 1], .01*lane[-1, 0]+np.array([.08, .1])-.008)
        np.testing.assert_allclose(lane[-1, 1], pit[-1, :, 1].mean()-.015)
        np.testing.assert_array_equal(lane[:, [0, 2, 3]], before[:, [0, 2, 3]])
        np.testing.assert_array_equal(pit[:, :, ::2], width[:, :, ::2])
        np.testing.assert_array_equal(ground, road)

    def test_interior_pit_underpass_is_preserved(self):
        lane, pit, road = scene()
        pit[90:110, :, 1] -= 6.5
        lane[90:110, 1] -= 6.5
        pit[:10, :, 1] -= .45
        before, previous = lane.copy(), pit.copy()
        apply(lane, pit, road, "yasmarina")
        np.testing.assert_array_equal(lane[90:110], before[90:110])
        np.testing.assert_array_equal(pit[90:110], previous[90:110])

    def test_clipped_approach_is_smoothed_when_overlap_already_matches(self):
        for cid in ("madrid", "sepang", "lasvegas", "mexicocity"):
            lane, pit, road = scene()
            # An earlier clamp made only the final section agree with the
            # asphalt. The pit survey still follows the higher approach.
            lane[:, 1] += 1.
            pit[:-24, :, 1] += 1.
            lane[:-20, 2] += 3.
            pit[:-20, :, 2] += 3.
            m = apply(lane, pit, road, cid)
            self.assertTrue(m.active, cid)
            self.assertLess(np.max(np.abs(np.diff(pit[-35:, :, 1], axis=0))), .25, cid)
            self.assertAlmostEqual(lane[-1, 1], pit[-1, :, 1].mean()-.015)

    def test_parallel_shoulder_only_changes_the_measured_end(self):
        for cid, entry, gap in (("lusail", False, 1.1), ("yasmarina", True, 1.65),
                                ("zandvoort", False, 2.1)):
            lane, pit, road = scene()
            lane[:, 2] += gap + 1.
            pit[:, :, 2] += gap + 1.
            lane[:, 1] -= .7
            pit[:, :, 1] -= .7
            original = pit.copy()
            m = apply(lane, pit, road, cid)
            self.assertTrue(m.active, cid)
            target, other = (0, -1) if entry else (-1, 0)
            self.assertAlmostEqual(pit[target, 0, 1], .01*lane[target, 0]+.1-.008)
            np.testing.assert_array_equal(pit[other], original[other])
            np.testing.assert_array_equal(pit[len(lane)//2], original[len(lane)//2])

    def test_interlagos_isolated_edge_drop(self):
        lane, pit, road = scene()
        pit[:10, :, 1] -= .45
        lane[75:125, 2] += 10.
        pit[75:125, :, 2] += 10.
        pit[90:110, 0, 1] -= 2.35
        m = apply(lane, pit, road, "interlagos")
        np.testing.assert_allclose(pit[90:110, 0, 1], lane[90:110, 1] + .015)
        np.testing.assert_array_equal(np.flatnonzero(m.repaired_sections), np.arange(90, 110))

    def test_join_does_not_bridge_a_dip_in_the_asphalt(self):
        lane, pit, road = scene()
        # The asphalt has a low point at x=6 between pit samples x=4,7.
        # Matching just the four pit quad vertices would leave a raised lip.
        road[3, :, 1] -= .16
        pit[:10, :, 1] += .28
        lane[:10, 1] += .28
        m = apply(lane, pit, road, "austin")
        self.assertTrue(m.active)
        low = .06 + .08 - .16
        self.assertLess((pit[0, 0, 1] + 2*pit[1, 0, 1])/3, low + .01)
        np.testing.assert_allclose(lane[:5, 1], pit[:5, :, 1].mean(1)-.015)

    def test_baku_parallel_transfer_and_wall(self):
        lane, pit, road = scene()
        # Simulate an adjacent pit edge with a narrow separator and a bad
        # central survey reading under the middle of the pit wall.
        lane[:, 2] += 2.
        pit[:, :, 2] += 2.
        pit[55:75, :, 1] += 1.4
        lane[55:75, 1] += 1.4
        top = lane[66, :3]+[0., 1.15, -5.4]
        wall = np.stack([top, top-[0., 1.4, 0.]])
        before = wall.copy()
        m = apply(lane, pit, road, "baku")
        m.update("Permanent_Track_PitWall", wall)
        np.testing.assert_allclose(pit[66, :, 1], .01*lane[66, 0]+.1-.008)
        self.assertAlmostEqual(wall[0, 1], lane[66, 1]+1.15)
        np.testing.assert_array_equal(wall[:, ::2], before[:, ::2])


if __name__ == "__main__":
    unittest.main()
