# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "scipy>=1.14", "shapely>=2.0"]
# ///
"""Check the city landmarks and Port Hercule on the generated Monaco meshes with uv run."""
from pathlib import Path
import sys
import unittest

import numpy as np
from scipy.spatial import cKDTree

TOOLS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(TOOLS))
from circuit_builder.qa.qa_geometry import TriSampler, merged, read_glb


class MonacoLandmarkTests(unittest.TestCase):
    def check_quay(self, path, ground):
        lanes = "Permanent_Track_EscapeLanes"
        roofs = "Permanent_Roofs"
        meshes = read_glb(path, want=lambda name: name in (lanes, ground, roofs))

        def height(name, *points):
            x, z = np.array(points).T
            return TriSampler(*merged(meshes[name])).sample(x, z)

        # The chicane and the upper street are close in plan but separated
        # by a full apartment block in elevation. Do not flatten both.
        street = [(299., -259.), (302., -248.), (313., -260.)]
        bypass = height(lanes, *street)
        self.assertTrue(np.all((bypass > 3.) & (bypass < 4.)), bypass)
        self.assertTrue(np.all(height(ground, *street) < 4.))
        self.assertGreater(height(ground, (302., -291.))[0], 25.)
        # A stale footprint over the paved service area used to get a roof.
        self.assertTrue(np.isnan(height(roofs, (302., -248.))[0]))

    def test_base_quay(self):
        self.check_quay(TOOLS.parent / "Assets/monaco/MonacoVenue.glb", "Permanent_Terrain_Ground")

    def test_film_quay(self):
        film = TOOLS.parents[1] / "build/season-film/sets/FilmMonaco.glb"
        if not film.exists():
            self.skipTest("Run the Monaco season bake to check the film mesh")
        self.check_quay(film, "Land_Monaco")

    def check_portal(self, path, road):
        tunnel = "Permanent_Monaco_Tunnel"
        kerbs = ("Permanent_Track_Kerbs_A", "Permanent_Track_Kerbs_B")
        geometry = read_glb(path, want=lambda name: name in (tunnel, *kerbs))
        vertices, triangles = merged(geometry[tunnel])

        # The upper street needs both its own pavement and a retaining face
        # at driver height. Sample vertically, then horizontally from Louis II.
        x = np.array([526., 514., 504., 494., 487.])
        z = np.array([-328., -322., -317., -313., -310.])
        deck = TriSampler(vertices, triangles).sample(x, z)
        np.testing.assert_allclose(deck, [18., 18.9, 19.6, 20.2, 20.6], atol=.25)
        wall = TriSampler(vertices[:, [0, 2, 1]], triangles).sample(x, np.full_like(x, 10.5))
        np.testing.assert_allclose(wall, [-325.2, -319.3, -314.6, -310.1, -307.2], atol=.25)

        # The two surveys meet on a straight. A kink here used to bend the
        # white lines by up to 17 degrees and put kerbs on both sides.
        def on_straight(east, south):
            return (east > 516.) & (east < 533.) & (abs(south + 325.65 + .477*(east - 549.)) < 8.)

        for name in kerbs:
            points = merged(geometry[name])[0]
            self.assertFalse(on_straight(points[:, 0], points[:, 2]).any(), name)
        edges = np.fromfile(road, dtype="<f4").reshape(-1, 5)
        left, right = edges[:, :2], edges[:, 2:4]
        inside = on_straight(*((left + right) * .5).T)[1:-1]
        self.assertGreaterEqual(inside.sum(), 6)
        for edge in (left, right):
            dx, dz = np.diff(edge, axis=0).T
            turn = np.diff(np.unwrap(np.arctan2(dz, dx)))
            self.assertLess(np.max(np.abs(np.degrees(turn[inside]))), 4.)

    def test_base_portal(self):
        base = TOOLS.parent / "Assets/monaco"
        self.check_portal(base / "MonacoVenue.glb", base / "MonacoRoad.bin")

    def test_film_portal(self):
        film = TOOLS.parents[1] / "build/season-film/sets/FilmMonaco.glb"
        if not film.exists():
            self.skipTest("Run the Monaco season bake to check the film mesh")
        self.check_portal(film, TOOLS.parent / "StintUE5/Content/FilmRoads/MonacoRoad.bin")

    def check_hall(self, path):
        # The lowest sloping copper faces start at the mansard eave.
        # The fountain uses the same material on its flat basin.
        # The film transform can shift disconnected parts independently.
        walls = "Permanent_Monaco_Landmarks"
        copper = "Permanent_Monaco_LandmarkRoofs"
        geometry = read_glb(path, want=lambda name: name in (walls, copper))
        roof, triangles = merged(geometry[copper])
        facade = merged(geometry[walls])[0]
        basin = TriSampler(roof, triangles).sample(np.array([502.26]), np.array([-500.11]))
        self.assertTrue(42. < basin[0] < 44., f"Casino Square fountain missing in {path}")
        sloped = np.ptp(roof[triangles, 1], axis=1) > .1
        self.assertTrue(sloped.any(), f"Casino roof missing in {path}")
        height = roof[triangles[sloped], 1].min()
        eaves = np.unique(roof[abs(roof[:, 1] - height) < 0.1][:, [0, 2]], axis=0)
        self.assertGreaterEqual(len(eaves), 3)
        self.assertGreater(np.ptp(eaves, axis=0).max(), 25., "Expected the full hall eave")
        # Allow for the 0.6 m simplification in the facade extruder.
        for band in (abs(facade[:, 1] - height) < 0.1, facade[:, 1] < height - 10):
            distances, _ = cKDTree(facade[band][:, [0, 2]]).query(eaves)
            self.assertLessEqual(float(distances.max()), 0.61, f"Unsupported casino eave in {path}")

    def check_street_landmarks(self, path):
        stone = "Permanent_Monaco_LandmarkQuayStone"
        pavement = "Permanent_Monaco_LandmarkQuayRails"
        road = "Permanent_Track_Asphalt"
        geometry = read_glb(path, want=lambda name: name in (stone, pavement, road))
        # OSM way 93137606 crosses the ravine behind T1. Use three
        # IGN deck samples plus the circuit's 1.10 m datum adjustment.
        deck = TriSampler(*merged(geometry[pavement])).sample(
            np.array([46.23, 7.39, -17.45]), np.array([-288.48, -272.56, -259.66]))
        np.testing.assert_allclose(deck, [23.97, 24.23, 24.45], atol=.06)
        # The low-resolution terrain is recessed below the Fairmont bend.
        # The stone lip and planting must remain above the local road grade.
        centre = np.array([670.2, -603.4])
        asphalt, _ = merged(geometry[road])
        nearby = np.linalg.norm(asphalt[:, [0, 2]] - centre, axis=1) < 6.5
        self.assertTrue(nearby.any())
        lip, plants = TriSampler(*merged(geometry[stone])).sample(
            np.array([671.90, 670.2]), np.array([-603.4, -603.4]))
        self.assertAlmostEqual(lip - asphalt[nearby, 1].mean(), .78, delta=.15)
        self.assertGreater(plants - lip, .75)

    def test_base_street_landmarks(self):
        self.check_street_landmarks(TOOLS.parent / "Assets/monaco/MonacoVenue.glb")

    def test_film_street_landmarks(self):
        film = TOOLS.parents[1] / "build/season-film/sets/FilmMonaco.glb"
        if not film.exists():
            self.skipTest("Run the Monaco season bake to check the film mesh")
        self.check_street_landmarks(film)

    def test_base_hall(self):
        self.check_hall(TOOLS.parent / "Assets/monaco/MonacoVenue.glb")

    def test_film_hall(self):
        film = TOOLS.parents[1] / "build/season-film/sets/FilmMonaco.glb"
        if not film.exists():
            self.skipTest("Run the Monaco season bake to check the film mesh")
        self.check_hall(film)


if __name__ == "__main__":
    unittest.main()
