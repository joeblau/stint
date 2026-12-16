"""
Stint UE 5.9 (Apple Silicon Metal) — Generalized 2026 Season Circuit Importer with HISM Instancing.

Imports any circuit (or comma-separated list via STINT_CIRCUITS="monaco,miami" or "all")
from unreal/Assets/<id>/, shares the single articulated 22-car fleet (/Game/Stint/Fleet/Articulated),
batches all vegetation/lamps/floodlights into UHierarchicalInstancedStaticMeshComponents (HISM)
for 60-120 FPS performance, configures non-realtime SkyLight + atmospheric scattering, and saves
/Game/Maps/L_<Stem>GP. HISM placements come from Content/FilmRoads/<Stem>Instances.json (film-conformed by
Scripts/Film/Season/bake.py) when it matches the Assets build, else from unreal/Assets/<id>/<Stem>Instances.json.

Run headless from Terminal:
    STINT_CIRCUITS="monaco,miami" STINT_REIMPORT_FLEET=1 \
      UnrealEditor-Cmd StintUE5.uproject -unattended -nosplash -NoSound -RenderOffscreen \
      -ExecutePythonScript="Content/Python/import_venue.py"
"""
from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
from typing import Any

import unreal  # type: ignore
from stint_nanite import is_race_surface, requires_exact_lod, preserve_surface_lod, set_race_mesh_precision, verify_surfaces

FLEET_PATH = "/Game/Stint/Fleet/Articulated"

# Thin ribbon layers where Nanite simplification causes edge Z-fighting -> keep non-Nanite!
NON_NANITE_TOKENS = (
    "Track_Asphalt",
    "Track_WhiteLines",
    "Track_StartGrid",
    "Track_PitLane",
    "Track_Kerbs",
    "Track_Drainage",
    "Track_Aprons",
    "Track_TurquoiseAprons",
    "Track_StreetAprons",
    "Track_EscapeRoads",
    "Track_Barriers",
    "Track_CatchFences",
    "Track_Sponsors",
    "Track_Tecpro",
    "Monaco_LandmarkQuay",
    "Terrain_Ground",
    "Spectators",
    "Sponsors",
    "Tecpro",
    "Island",
    "Shrub",
    "Palm",
    "Lamp",
    "Floodlight",
    "Water",
)


def assets_root() -> Path:
    return Path(__file__).resolve().parents[3] / "Assets"


def circuit_stem(cid: str) -> str:
    return cid[0].upper() + cid[1:]


def film_roads_root() -> Path:
    return Path(__file__).resolve().parents[1] / "FilmRoads"


def instances_source(cid: str) -> Path:
    """HISM placements: the film-conformed FilmRoads/<Stem>Instances.json (Film/Season/bake.py) when it
    matches the current Assets build, else the raw unreal/Assets/<cid>/<Stem>Instances.json.

    The cinema set re-heights roads, terrain and sets; its instance file carries the same shift and seats
    each instance on the film ground. STINT_BASE_INSTANCES=1 forces the Assets file.
    """
    stem = circuit_stem(cid)
    base = assets_root() / cid / f"{stem}Instances.json"
    film = film_roads_root() / f"{stem}Instances.json"
    if os.getenv("STINT_BASE_INSTANCES", "0") == "1" or not film.is_file():
        return base
    try:
        info = json.loads((film_roads_root() / f"{cid}-track-manifest.json").read_text(encoding="utf-8"))["filmRoad"]
        expected = (info.get("hism") or {}).get("sourceSHA256")
    except Exception:
        expected = None
    if base.is_file() and expected and hashlib.sha256(base.read_bytes()).hexdigest() != expected:
        unreal.log_warning(f"[Stint] {film.name} was baked from an older {base.name}; using the Assets placements "
                           f"(re-run Film/Season/bake.py {cid})")
        return base
    return film


def _safe_set(obj: Any, prop: str, val: Any) -> bool:
    try:
        obj.set_editor_property(prop, val)
        return True
    except Exception:
        return False


def _should_enable_nanite(mesh_name: str) -> bool:
    return not requires_exact_lod(mesh_name) and not any(tok in mesh_name for tok in NON_NANITE_TOKENS)


def _import_glb(glb_path: Path, dest_path: str) -> bool:
    unreal.EditorAssetLibrary.make_directory(dest_path)
    task = unreal.AssetImportTask()
    task.filename = str(glb_path)
    task.destination_path = dest_path
    task.replace_existing = True
    task.automated = True
    task.save = True
    unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
    return bool(task.get_objects())


def _load_and_configure_meshes(dest_path: str, configure_nanite: bool) -> list[Any]:
    paths = unreal.EditorAssetLibrary.list_assets(dest_path, recursive=True, include_folder=False)
    editor = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
    meshes = []
    for p in paths:
        asset = unreal.EditorAssetLibrary.load_asset(p)
        if isinstance(asset, unreal.StaticMesh):
            if configure_nanite and requires_exact_lod(asset.get_name()):
                set_race_mesh_precision(asset)
                preserve_surface_lod(asset, editor)
                settings = editor.get_lod_build_settings(asset, 0)
                field = next(name for name in dir(settings) if name.startswith("use_full_precision"))
                if not settings.get_editor_property(field):
                    settings.set_editor_property(field, True)
                    editor.set_lod_build_settings(asset, 0, settings)
                unreal.EditorAssetLibrary.save_loaded_asset(asset)
            elif configure_nanite:
                enable = _should_enable_nanite(asset.get_name())
                try:
                    ns = asset.get_editor_property("nanite_settings")
                    if ns is not None and ns.get_editor_property("enabled") != enable:
                        ns.set_editor_property("enabled", enable)
                        asset.set_editor_property("nanite_settings", ns)
                        unreal.EditorAssetLibrary.save_loaded_asset(asset)
                except Exception:
                    pass
            meshes.append(asset)
    return meshes


def _spawn_lighting(actor_subsys: Any, stem: str, manifest: dict[str, Any]) -> None:
    lighting = manifest.get("lighting") or {}
    is_night = bool(lighting.get("night", False))
    sun_pitch = float(lighting.get("sunPitchDeg", -38.0))
    sun_yaw = float(lighting.get("sunYawDeg", -50.0))

    sun = actor_subsys.spawn_actor_from_class(
        unreal.DirectionalLight,
        unreal.Vector(0.0, 0.0, 4000.0),
        unreal.Rotator(0.0, sun_pitch, sun_yaw),
    )
    if sun:
        sun.set_actor_label(f"{stem}_SunLight")
        sun.set_folder_path("Lighting")
        comp = sun.get_component_by_class(unreal.DirectionalLightComponent)
        if comp:
            comp.set_mobility(unreal.ComponentMobility.MOVABLE)
            comp.set_intensity(1.8 if is_night else 10.5)
            _safe_set(comp, "atmosphere_sun_light", True)
            _safe_set(comp, "use_temperature", True)
            _safe_set(comp, "temperature", 6800.0 if is_night else 5600.0)

    sky_atmo = actor_subsys.spawn_actor_from_class(unreal.SkyAtmosphere, unreal.Vector(0, 0, 0))
    if sky_atmo:
        sky_atmo.set_actor_label(f"{stem}_SkyAtmosphere")
        sky_atmo.set_folder_path("Lighting")

    # CRITICAL PERFORMANCE FIX: real_time_capture=False (StintLook recaptures once on lighting changes!)
    sky_light = actor_subsys.spawn_actor_from_class(unreal.SkyLight, unreal.Vector(0, 0, 3500.0))
    if sky_light:
        sky_light.set_actor_label(f"{stem}_SkyLight")
        sky_light.set_folder_path("Lighting")
        comp = sky_light.get_component_by_class(unreal.SkyLightComponent)
        if comp:
            comp.set_mobility(unreal.ComponentMobility.MOVABLE)
            _safe_set(comp, "real_time_capture", False)

    fog = actor_subsys.spawn_actor_from_class(unreal.ExponentialHeightFog, unreal.Vector(0, 0, 0))
    if fog:
        fog.set_actor_label(f"{stem}_AtmosphericFog")
        fog.set_folder_path("Lighting")
        comp = fog.get_component_by_class(unreal.ExponentialHeightFogComponent)
        if comp:
            _safe_set(comp, "fog_density", 0.015)
            _safe_set(comp, "start_distance", 1600.0)

    ppv = actor_subsys.spawn_actor_from_class(unreal.PostProcessVolume, unreal.Vector(0, 0, 0))
    if ppv:
        ppv.set_actor_label(f"{stem}_PostProcess_Lumen")
        ppv.set_folder_path("Lighting")
        _safe_set(ppv, "unbound", True)


def _spawn_hism_batch(
    actor_subsys: Any,
    mesh: Any,
    species_key: str,
    transforms: list[list[float]],
    basis_deg: float,
) -> int:
    """Spawn ONE AStintInstancedScenery actor with a UHierarchicalInstancedStaticMeshComponent for all instances."""
    if not transforms:
        return 0
    holder = actor_subsys.spawn_actor_from_class(
        unreal.StintInstancedScenery,
        unreal.Vector(0, 0, 0),
        unreal.Rotator(0, 0, 0),
    )
    if not holder:
        return 0
    holder.set_actor_label(f"HISM_{species_key}")
    holder.set_folder_path("Scenery_HISM")
    hism = holder.get_editor_property("instanced_mesh")
    if not hism:
        return 0
    hism.set_static_mesh(mesh)
    hism.set_mobility(unreal.ComponentMobility.STATIC)
    hism.set_collision_enabled(unreal.CollisionEnabled.NO_COLLISION)
    _safe_set(hism, "cast_shadow", species_key in ("Palm", "Island", "Floodlight"))
    cull_start = 95000 if species_key == "Floodlight" else 55000
    cull_end = 140000 if species_key == "Floodlight" else 88000
    try:
        hism.set_cull_distances(cull_start, cull_end)
    except Exception:
        _safe_set(hism, "instance_start_cull_distance", cull_start)
        _safe_set(hism, "instance_end_cull_distance", cull_end)

    for row in transforms:
        if len(row) != 5:
            continue
        x, y, z, yaw_rad, sc = row
        loc = unreal.Vector(float(x) * 100.0, float(z) * 100.0, float(y) * 100.0)
        rot = unreal.Rotator(0.0, 0.0, basis_deg + math.degrees(float(yaw_rad)))
        scale = unreal.Vector(float(sc), float(sc), float(sc))
        hism.add_instance(unreal.Transform(location=loc, rotation=rot, scale=scale), True)
    return len(transforms)


def import_circuit(cid: str, fleet_meshes: list[Any], force_reimport: bool = True) -> str:
    stem = circuit_stem(cid)
    cdir = assets_root() / cid
    venue_glb = cdir / f"{stem}Venue.glb"
    inst_file = instances_source(cid)
    manifest_file = cdir / f"{cid}-track-manifest.json"
    if not venue_glb.is_file() or not manifest_file.is_file():
        raise FileNotFoundError(f"Missing venue artifacts for {cid} in {cdir}")

    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    instances = json.loads(inst_file.read_text(encoding="utf-8")) if inst_file.is_file() else {}

    content_path = f"/Game/Stint/{stem}"
    map_path = f"/Game/Maps/L_{stem}GP"

    if force_reimport or not unreal.EditorAssetLibrary.does_directory_exist(content_path):
        sub = f"{content_path}/{stem}Venue"
        if force_reimport and unreal.EditorAssetLibrary.does_directory_exist(sub):
            unreal.EditorAssetLibrary.delete_directory(sub)
        if not _import_glb(venue_glb, content_path):
            raise RuntimeError(f"Interchange failed to import {venue_glb}")
    env_meshes = _load_and_configure_meshes(content_path, configure_nanite=True)
    verify_surfaces(
        unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem),
        unreal.EditorAssetLibrary, f"{content_path}/{stem}Venue/StaticMeshes", venue_glb, unreal.log,
    )

    # Calibrate glTF -> UE5 Interchange yaw rotation via BasisEast & BasisSouth cubes
    east_m = next((m for m in env_meshes if m.get_name().endswith("BasisEast")), None)
    south_m = next((m for m in env_meshes if m.get_name().endswith("BasisSouth")), None)
    basis = -90.0
    if east_m and south_m:
        east = east_m.get_bounds().origin
        south = south_m.get_bounds().origin
        if abs(math.hypot(east.x, east.y) - 1000.0) <= 5.0 and abs(math.hypot(south.x, south.y) - 1000.0) <= 5.0:
            basis = -math.degrees(math.atan2(east.y, east.x))

    wheels = {
        name: next(m for m in fleet_meshes if m.get_name().endswith("Wheel_" + name))
        for name in ("Front", "Rear", "Rolling", "Racing")
    }
    chassis = [m for m in fleet_meshes if "Car_" in m.get_name()]
    if len(chassis) != 22:
        raise RuntimeError(f"Expected 22 driver chassis in fleet, found {len(chassis)}")

    level_subsys = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    actor_subsys = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    unreal.EditorAssetLibrary.make_directory("/Game/Maps")
    if unreal.EditorAssetLibrary.does_asset_exist(map_path):
        level_subsys.load_level(map_path)
        for actor in actor_subsys.get_all_level_actors():
            if "StintGenerated" in [str(t) for t in actor.tags]:
                actor_subsys.destroy_actor(actor)
    else:
        level_subsys.new_level(map_path)
    existing = set(actor_subsys.get_all_level_actors())

    _spawn_lighting(actor_subsys, stem, manifest)

    def spawn_static(mesh, x=0.0, y=0.0, z=0.0, yaw=0.0, size=1.0):
        actor = actor_subsys.spawn_actor_from_object(
            mesh,
            unreal.Vector(x * 100.0, z * 100.0, y * 100.0),
            unreal.Rotator(0.0, 0.0, basis + math.degrees(yaw)),
        )
        actor.set_actor_scale3d(unreal.Vector(size, size, size))
        return actor

    static_actors = 0
    hism_total = 0
    for mesh in env_meshes:
        mname = mesh.get_name()
        if mname.endswith(("BasisEast", "BasisSouth")):
            continue
        # Match instanced scenery prototypes cleanly and batch into ONE HISM component per species!
        inst_key = next((k for k in instances if mname == k or mname.endswith("_" + k)), None)
        if inst_key is not None:
            hism_total += _spawn_hism_batch(actor_subsys, mesh, inst_key, instances[inst_key], basis)
        else:
            actor = spawn_static(mesh)
            if is_race_surface(mname):
                # Replay contact uses the baked surface. Auto-generated convex
                # hulls on a closed ribbon can span the entire infield.
                actor.set_actor_enable_collision(False)
            folder = "Temporary" if "Temporary_" in mname else ("Permanent" if "Permanent_" in mname else "Track")
            actor.set_folder_path(folder)
            static_actors += 1

    # Spawn shared articulated wheels & 22 driver chassis (exact tags expected by StintMode.cpp)
    for wname, wmesh in wheels.items():
        actor = spawn_static(wmesh, y=-100.0)
        actor.set_actor_hidden_in_game(True)
        actor.set_actor_enable_collision(False)
        actor.set_editor_property("tags", ["Slick_" + wname])
        actor.set_folder_path("Grid")

    for cmesh in chassis:
        code = cmesh.get_name().split("Car_")[-1]
        if len(code) != 3 or not code.isalpha():
            continue
        actor = spawn_static(cmesh, y=-100.0)
        actor.get_component_by_class(unreal.StaticMeshComponent).set_mobility(unreal.ComponentMobility.MOVABLE)
        actor.set_actor_hidden_in_game(True)
        actor.set_actor_enable_collision(False)
        actor.set_editor_property("tags", ["STINT_" + code])
        actor.set_folder_path("Grid")

    # Tag all generated actors for idempotent re-runs
    for actor in actor_subsys.get_all_level_actors():
        if actor not in existing:
            actor.set_editor_property("tags", list(actor.tags) + ["StintGenerated"])

    if not level_subsys.save_current_level():
        raise RuntimeError(f"Failed to save {map_path}")
    unreal.EditorAssetLibrary.save_directory("/Game/Maps", only_if_is_dirty=True, recursive=True)
    unreal.EditorAssetLibrary.save_directory(content_path, only_if_is_dirty=True, recursive=True)
    unreal.log(f"[Stint] Built {map_path}: {static_actors} venue meshes + {hism_total} HISM scenery instances "
               f"from {inst_file.parent.name}/{inst_file.name} (basis={basis:.1f} deg)")
    return map_path


def main() -> None:
    reimport_fleet = os.getenv("STINT_REIMPORT_FLEET", "0") == "1"
    fleet_glb = assets_root() / "miami/MiamiFleet.glb"
    if reimport_fleet or not unreal.EditorAssetLibrary.does_directory_exist(FLEET_PATH):
        sub = f"{FLEET_PATH}/MiamiFleet"
        if reimport_fleet and unreal.EditorAssetLibrary.does_directory_exist(sub):
            unreal.EditorAssetLibrary.delete_directory(sub)
        if not _import_glb(fleet_glb, FLEET_PATH):
            raise RuntimeError(f"Failed to import {fleet_glb}")
    fleet_meshes = _load_and_configure_meshes(FLEET_PATH, configure_nanite=False)

    raw_list = os.getenv("STINT_CIRCUITS", "monaco,miami").strip()
    if raw_list.lower() == "all":
        circuits = sorted(
            p.name for p in assets_root().iterdir()
            if p.is_dir() and (p / f"{circuit_stem(p.name)}Venue.glb").is_file()
        )
    else:
        circuits = [c.strip().lower() for c in raw_list.split(",") if c.strip()]

    built = []
    for cid in circuits:
        built.append(import_circuit(cid, fleet_meshes, force_reimport=True))

    if os.getenv("STINT_IMPORT_MARKER"):
        Path(os.environ["STINT_IMPORT_MARKER"]).write_text("\n".join(built) + "\n")
    unreal.log(f"[Stint] Completed import of {len(built)} circuits: {built}")


if __name__ == "__main__":
    main()
