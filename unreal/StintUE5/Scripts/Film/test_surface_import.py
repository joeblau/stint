"""Run with python3 before launching the Unreal Editor import."""
from pathlib import Path
import sys
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "Content/Python"))
import stint_nanite as policy


def settings(**values):
    obj = Mock()
    obj.get_editor_property.side_effect = values.get
    obj.set_editor_property.side_effect = values.__setitem__
    return obj


def asset(name, count=100, nanite=True):
    mesh = settings(nanite_settings=settings(enabled=nanite))
    mesh.get_name.return_value = name
    mesh.get_num_triangles.return_value = count
    return mesh


class SurfaceImportTests(unittest.TestCase):
    def test_contact_meshes_and_paint_are_never_clustered(self):
        for key in ("Asphalt", "Asphalt_Resurfaced", "Kerbs_A", "Kerbs_C", "PitLane", "StartGrid", "WhiteLines"):
            for prefix in ("Permanent_Track_", "Track_"):
                mesh = asset(prefix + key)
                self.assertFalse(policy.set_race_mesh_precision(mesh))
                self.assertFalse(mesh.get_editor_property("nanite_settings").get_editor_property("enabled"))
                policy.set_race_mesh_precision(mesh)
                self.assertEqual(mesh.set_editor_property.call_count, 1)
        self.assertTrue(policy.set_race_mesh_precision(asset("Permanent_Grandstand")))

    def test_roof_caps_and_facades_use_the_same_fixed_detail(self):
        for name in ("Permanent_Buildings_BelleEpoque", "Permanent_Buildings_Tower", "Permanent_Roofs"):
            self.assertTrue(policy.requires_exact_lod(name))
            mesh = asset(name)
            self.assertFalse(policy.set_race_mesh_precision(mesh))
            self.assertFalse(mesh.get_editor_property("nanite_settings").get_editor_property("enabled"))

    def test_stale_reductions_are_reset(self):
        editor = Mock()
        editor.get_lod_count.return_value = 2
        lod = settings(percent_triangles=0.5, percent_vertices=0.8, max_deviation=0.1)
        editor.get_lod_reduction_settings.return_value = lod
        mesh = asset("Permanent_Track_PitLane")
        policy.preserve_surface_lod(mesh, editor)
        editor.remove_lods.assert_called_once_with(mesh)
        editor.set_lod_reduction_settings.assert_called_once_with(mesh, 0, lod)
        self.assertEqual(lod.get_editor_property("percent_triangles"), 1)
        self.assertEqual(lod.get_editor_property("percent_vertices"), 1)
        self.assertEqual(lod.get_editor_property("max_deviation"), 0)

    def test_import_gates_whole_road_and_pit(self):
        editor, library = Mock(), Mock()
        editor.get_lod_count.return_value = 1
        counts = {"Permanent_Track_" + k: 100 for k in ("StartGrid", "Asphalt", "PitLane")}
        meshes = {key: asset(key, nanite=False) for key in counts}
        library.load_asset.side_effect = lambda p: meshes[p.split("/")[-1]]
        with patch.object(policy, "surface_triangles", return_value=counts):
            args = editor, library, "set", Path("film.glb"), Mock()
            policy.verify_surfaces(*args)
            meshes["Permanent_Track_Asphalt"].get_num_triangles.return_value = 94
            with self.assertRaisesRegex(RuntimeError, "expected 100"):
                policy.verify_surfaces(*args)

    def test_only_current_replacements_are_published(self):
        library = Mock()
        library.does_asset_exist.return_value = True
        with TemporaryDirectory() as directory:
            folder = Path(directory)
            names = ["Permanent_Track_Asphalt", "Temporary_Spectators", "Land_Example", "Detail_Example"]
            policy.publish_layers(folder, "Example", names, library)
            self.assertEqual((folder / "ExampleLayers.txt").read_text().splitlines(), names[:2])
            library.does_asset_exist.return_value = False
            with self.assertRaisesRegex(RuntimeError, "Missing base actors"):
                policy.publish_layers(folder, "Example", names, library)


if __name__ == "__main__":
    unittest.main()
