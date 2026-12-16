# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy"]
# ///
"""Check the contact file contract independently of the C++ wheel fixtures."""
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np

import contact_surface as surface


def mesh(layer, height, faces=((0, 1, 2),)):
    points = np.array([[1, height, 0], [1, height, 3], [2, height, 0], [1, height + 1, 0]], "<f4")
    return "Permanent_Track_" + layer, [(np.array(faces), {"POSITION": points})]


class ContactExportTests(unittest.TestCase):
    def test_layers_and_winding(self):
        layers = [
            mesh("Asphalt", 10),
            mesh("StartGrid", 10.005),
            mesh("Asphalt_Resurfaced", 10.02),
            mesh("PitLane", 4),
            mesh("Kerbs_Red", 10.1, ((0, 1, 2), (0, 2, 1), (0, 1, 3), (0, 0, 0))),
        ]
        with TemporaryDirectory() as tmp, patch.object(surface, "read_glb", return_value=layers):
            folder = Path(tmp)
            src = folder / "FilmExample.glb"
            surface.export_contact(src, folder, "Example")
            data = (folder / "ExampleContact.bin").read_bytes()
            self.assertEqual(struct.unpack_from("<4sIII", data), (b"STRD", 1, 4, 0))
            self.assertEqual(len(data), 16 + 4 * 40)
            for i, y in enumerate((10, 10.02, 4, 10.1)):
                record = struct.unpack_from("<9fI", data, 16 + 40 * i)
                self.assertEqual(record[-1], i)
                self.assertAlmostEqual(record[1], y, places=5)
            surface.export_contact(src, folder, "Example", check=True)
            layers[0] = mesh("Asphalt", 10.01)
            with self.assertRaisesRegex(ValueError, "Stale contact surface"):
                surface.export_contact(src, folder, "Example", check=True)
            self.assertEqual(data, (folder / "ExampleContact.bin").read_bytes())

    def test_bad_or_missing_support_is_not_exported(self):
        for invalid in ([mesh("Asphalt", 0)], [mesh("PitLane", 0)],
                        [mesh("Asphalt", np.nan), mesh("PitLane", 0)]):
            with patch.object(surface, "read_glb", return_value=invalid), self.assertRaises(ValueError):
                surface.triangles(Path("FilmExample.glb"), "Example")


if __name__ == "__main__":
    unittest.main()
