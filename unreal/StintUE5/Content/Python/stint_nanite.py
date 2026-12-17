"""Keep the rendered race surface in sync with the replay contact triangles."""
import json
import struct


# Nanite can simplify a long ribbon across a bend while the paint, wheels and
# contact solver follow every station. Nanite fallback precision only controls
# the fallback mesh. Keep a single unsimplified LOD on the entire road stack.
SOLIDS = ("Temporary_Track_Barriers_",
          "Permanent_Track_PitWall", "Permanent_Grandstand", "Temporary_Grandstand")
SURFACES = ("Track_Asphalt", "Track_Kerbs", "Track_PitLane", "Track_StartGrid",
            "Track_WhiteLines", "Track_Markings", "Track_Drainage", "Track_Aprons",
            "Track_TurquoiseAprons", "Track_StreetAprons", "Track_EscapeLanes", "Runoff_")


def is_race_surface(name):
    return name.removeprefix("Permanent_").startswith(SURFACES)


def requires_exact_lod(name):
    # The walls and roof caps are disconnected meshes. Separate reductions
    # can delete entire walls while retaining the corresponding roofs.
    return is_race_surface(name) or name.startswith(("Permanent_Buildings_", "Permanent_Roofs"))


def set_race_mesh_precision(mesh):
    name = mesh.get_name()
    enabled = name.startswith(SOLIDS) and not requires_exact_lod(name)
    settings = mesh.get_editor_property("nanite_settings")
    wanted = {"enabled": enabled}
    if enabled:
        # Shared 1.25 mm grid for adjacent, independently imported metre-scale
        # strips. Keep the full fallback for ray intersections and non-Nanite GPUs.
        wanted.update(position_precision=3, keep_percent_triangles=1.0,
                      trim_relative_error=0.0, fallback_relative_error=0.0,
                      fallback_percent_triangles=1.0)
    # Reassigning the struct invalidates the render data on unchanged sets.
    changes = {k: v for k, v in wanted.items() if settings.get_editor_property(k) != v}
    if changes:
        for key, value in changes.items():
            settings.set_editor_property(key, value)
        mesh.set_editor_property("nanite_settings", settings)
        saved = mesh.get_editor_property("nanite_settings")
        assert all(saved.get_editor_property(k) == v for k, v in wanted.items()), name
    return enabled


def preserve_surface_lod(mesh, editor):
    """Clear persisted LOD reductions on reimport, including older venue assets."""
    if not requires_exact_lod(mesh.get_name()):
        return
    if editor.get_lod_count(mesh) > 1:
        editor.remove_lods(mesh)
    settings = editor.get_lod_reduction_settings(mesh, 0)
    fields = ("percent_triangles", "percent_vertices", "max_deviation")
    targets = (1.0, 1.0, 0.0)
    if any(settings.get_editor_property(k) != v for k, v in zip(fields, targets)):
        for key, value in zip(fields, targets):
            settings.set_editor_property(key, value)
        editor.set_lod_reduction_settings(mesh, 0, settings)


def scene_description(path):
    """Read the glTF metadata without loading its geometry into editor Python."""
    with path.open("rb") as source:
        magic, version, _, size, chunk = struct.unpack("<4sIII4s", source.read(20))
        if (magic, version, chunk) != (b"glTF", 2, b"JSON"):
            raise ValueError(f"Invalid glTF scene {path}")
        return json.loads(source.read(size))


def publish_layers(folder, stem, names, library):
    """The live renderer replaces named actors from the base map."""
    prefix = f"/Game/Stint/{stem}/{stem}Venue/StaticMeshes/"
    replacements = sorted(n for n in names if n.startswith(("Permanent_", "Temporary_")))
    missing = [n for n in replacements if not library.does_asset_exist(prefix + n)]
    if missing:
        raise RuntimeError(f"Reimport {stem} base venue before the film set. Missing base actors for {missing}")
    (folder / (stem + "Layers.txt")).write_text("\n".join(replacements) + "\n", encoding="utf-8")


def surface_triangles(path):
    scene = scene_description(path)
    expected = {}
    for entry in scene["meshes"]:
        if is_race_surface(entry["name"]):
            expected[entry["name"]] = sum(
                scene["accessors"][prim["indices"]]["count"] // 3 for prim in entry["primitives"]
            )
    return expected


def verify_surfaces(editor, library, folder, path, log):
    """Catch stale Interchange replacement meshes and unintended reductions before cooking."""
    expected = surface_triangles(path)
    required = {"Permanent_Track_Asphalt", "Permanent_Track_StartGrid", "Permanent_Track_PitLane"}
    if not required.issubset(expected):
        raise RuntimeError(f"{path} lacks race surfaces {required.difference(expected)}")
    for name, source_count in expected.items():
        mesh = library.load_asset(folder + "/" + name)
        if not mesh or mesh.get_editor_property("nanite_settings").get_editor_property("enabled"):
            raise RuntimeError(f"{folder}/{name} missing or Nanite enabled")
        if editor.get_lod_count(mesh) != 1:
            raise RuntimeError(f"Unexpected additional LOD on {folder}/{name}")
        imported = mesh.get_num_triangles(0)
        log(f"STINT_SURFACE {path.stem} {name} lod0={imported} glb={source_count}")
        # Kerb ends and drainage strips occasionally contain zero-area triangles
        # that Interchange discards. Main asphalt and pit strips are continuous.
        if not imported or (name.startswith(("Permanent_Track_Asphalt", "Permanent_Track_PitLane"))
                            and imported != source_count):
            raise RuntimeError(f"{folder}/{name} expected {source_count} triangles, got {imported}")
