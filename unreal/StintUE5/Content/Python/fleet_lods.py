"""Keep full geometry on close cars and lower distant wheel and body cost for large packs."""
import unreal as ue


def build_fleet_lods():
    folder = "/Game/Stint/Fleet/Articulated/MiamiFleet/StaticMeshes"
    assets = ue.EditorAssetLibrary
    editor = ue.get_editor_subsystem(ue.StaticMeshEditorSubsystem)
    count = 0
    for path in sorted(assets.list_assets(folder, recursive=False, include_folder=False)):
        name = path.rsplit("/", 1)[-1].split(".")[0]
        if not (name.startswith("Car_") or name in ("Wheel_Front", "Wheel_Rear")):
            continue
        mesh = assets.load_asset(path)
        # These meshes move independently on every frame. Use the explicit
        # levels on Metal too. Otherwise reductions only affect the Nanite
        # fallback, whose first level already loses thin suspension members.
        nanite = mesh.get_editor_property("nanite_settings")
        if nanite.get_editor_property("enabled"):
            nanite.set_editor_property("enabled", False)
            mesh.set_editor_property("nanite_settings", nanite)
        # Use projected bounds so a telephoto view retains fine details. The
        # wheel's smaller bounding radius needs correspondingly smaller cutoffs.
        scale = 0.175 if name.startswith("Wheel_") else 1.0
        levels = [(1.0, 1.0), (0.4, 0.4 * scale), (0.12, 0.20 * scale), (0.045, 0.09 * scale)]
        settings = []
        for fraction, size in levels:
            lod = ue.StaticMeshReductionSettings()
            lod.set_editor_property("percent_triangles", fraction)
            lod.set_editor_property("screen_size", size)
            settings.append(lod)
        options = ue.StaticMeshReductionOptions()
        options.set_editor_property("auto_compute_lod_screen_size", False)
        options.set_editor_property("reduction_settings", settings)
        if editor.set_lods_with_notification(mesh, options, True) != len(levels):
            raise RuntimeError("Could not generate replay LODs for " + name)
        if not assets.save_loaded_asset(mesh, False):
            raise RuntimeError("Failed to save LODs for " + name)
        count += 1
        triangles = [mesh.get_num_triangles(i) for i in range(len(levels))]
        if not all(a > b > 0 for a, b in zip(triangles, triangles[1:])):
            raise RuntimeError(f"Invalid triangle counts on {name} {triangles}")
        ue.log(f"[Stint] {name} mesh triangles {triangles}")
    if count != 24:
        raise RuntimeError(f"Expected 22 car bodies and two rolling wheel meshes, got {count} meshes")
    ue.log("[Stint] Built replay fleet LODs")


build_fleet_lods()
