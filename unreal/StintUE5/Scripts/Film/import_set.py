"""Import the Spa meshes in a season build or the isolated film stage.

Every imported StaticMesh (Ardennes set and Dressing) gets 32-bit UVs (LOD0 build
setting use_full_precision_u_vs), asserted again after save; FILM_UV32 logs the count.
"""

from pathlib import Path
import unreal as ue
from stint_nanite import preserve_surface_lod, publish_layers, scene_description, set_race_mesh_precision, verify_surfaces

project = Path(ue.Paths.convert_relative_path_to_full(ue.Paths.project_dir()))
work = project.parents[1]
if work.name != "raidillon":
    work = work / "build/raidillon/live"
assert (work / "Ardennes.glb").is_file() and (work / "Dressing.glb").is_file()
dest = "/Game/Stint/Effects"
editor = ue.get_editor_subsystem(ue.StaticMeshEditorSubsystem)
UV32 = next((n for n in dir(ue.MeshBuildSettings()) if n.startswith("use_full_precision")), "use_full_precision_u_vs")


def ingest(name):
    job = ue.AssetImportTask()
    job.filename = str(work / name)
    job.destination_path = dest
    job.automated = True
    job.replace_existing = True
    job.save = True
    ue.AssetToolsHelpers.get_asset_tools().import_asset_tasks([job])


def full_precision_uvs(mesh):
    settings = editor.get_lod_build_settings(mesh, 0)
    if not settings.get_editor_property(UV32):
        settings.set_editor_property(UV32, True)
        editor.set_lod_build_settings(mesh, 0, settings)


ingest("Ardennes.glb")
ingest("Dressing.glb")
assert ue.EditorAssetLibrary.does_asset_exist(dest + "/Dressing/StaticMeshes/Dressing")
saved = []
names = [mesh["name"] for mesh in scene_description(work / "Ardennes.glb")["meshes"]]
paths = [dest + "/Ardennes/StaticMeshes/" + name for name in names]
paths.append(dest + "/Dressing/StaticMeshes/Dressing")
for path in paths:
    mesh = ue.EditorAssetLibrary.load_asset(path)
    assert isinstance(mesh, ue.StaticMesh), path
    if set_race_mesh_precision(mesh):
        ue.log("STINT_NANITE "+path)
    preserve_surface_lod(mesh, editor)
    full_precision_uvs(mesh)
    if mesh.get_name().startswith("Detail_"):
        source = ue.EditorAssetLibrary.load_asset(dest + "/VenueDetail/StaticMeshes/" + mesh.get_name())
        assert source.get_num_sections(0) == mesh.get_num_sections(0)
        for i in range(source.get_num_sections(0)):
            mesh.set_material(i, source.get_material(i))
    assert ue.EditorAssetLibrary.save_loaded_asset(mesh, False)
    saved.append(path)
verify_surfaces(editor, ue.EditorAssetLibrary, dest + "/Ardennes/StaticMeshes", work / "Ardennes.glb", ue.log)
count = len(saved)
ue.SystemLibrary.collect_garbage()
flagged = sum(
    bool(editor.get_lod_build_settings(ue.EditorAssetLibrary.load_asset(path), 0).get_editor_property(UV32))
    for path in saved
)
ue.log("FILM_UV32 Ardennes %d/%d %s=True" % (flagged, len(saved), UV32))
assert flagged == len(saved), (flagged, len(saved))
if work.name == "live":
    publish_layers(project / "Content/SpaSurvey", "Spafrancorchamps", names, ue.EditorAssetLibrary)
(work / "imported.txt").write_text(str(count))
