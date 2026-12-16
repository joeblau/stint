# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy", "scipy", "shapely>=2.1"]
# ///
"""Check Port Hercule layout against actual road and sea surfaces, offline."""
from collections import Counter
from pathlib import Path
import sys
import unittest

import numpy as np
import shapely as sh

TOOLS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(TOOLS))
from circuit_builder.qa.qa_geometry import merged, read_glb
from circuit_builder.venues.monaco_harbour import FAIRWAY, berths, furniture

ASSETS = TOOLS.parent / "Assets/monaco"


class TestHarbour(unittest.TestCase):
    def test_regenerated_layout(self):
        meshes = read_glb(ASSETS / "MonacoVenue.glb", want=lambda name: name == "Permanent_Water")
        v,t = merged(meshes["Permanent_Water"])
        water = sh.union_all(sh.polygons(v[t][:,:,[0,2]]))
        road = np.fromfile(ASSETS / "MonacoRoad.bin", "<f4").reshape(-1,5)
        left, right = road[:,:2], road[:,2:4]
        across = right-left
        margin = across * (2.4 / np.linalg.norm(across,axis=1))[:,None]
        left, right = left-margin, right+margin
        corners = np.stack([left, np.roll(left,-1,axis=0), np.roll(right,-1,axis=0), right],axis=1)
        track = sh.union_all(sh.convex_hull(sh.multipoints(corners)))
        layout = list(berths(water,track))
        count = Counter(name for name, *_ in layout)
        self.assertGreaterEqual(count['Etats-Unis'],12)
        self.assertGreaterEqual(count['Piscine'],8)
        self.assertGreaterEqual(count['Grandstand K'] + count['Grandstand K south'],5)
        self.assertGreaterEqual(count['Lounge'],5)
        self.assertGreaterEqual(count['Tender'],4)
        footprints = [record[-1] for record in layout]
        fleet = sh.union_all(footprints)
        self.assertAlmostEqual(fleet.area,sum(p.area for p in footprints),places=3)
        self.assertTrue(water.covers(fleet))
        self.assertFalse(track.intersects(fleet))
        self.assertFalse(FAIRWAY.intersects(fleet))
        self.assertFalse(any(obj.intersects(fleet) for obj in furniture()))
        # A temporary blocked berth must cause the whole vessel to be omitted.
        blocked = footprints[0].representative_point().buffer(.5)
        reduced = list(berths(water,track.union(blocked)))
        self.assertFalse(any(hull.intersects(blocked) for *_,hull in reduced))


if __name__ == "__main__":
    unittest.main()
