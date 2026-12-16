"""
Stint UE 5.9 (Apple Silicon Metal) — Offline Miami International Autodrome Importer & Scene Builder.

Run automatically on first launch of StintUE5.uproject (via init_unreal.py), or manually inside
Unreal Editor's Python Console / Output Log:
    import import_miami; import_miami.import_and_build_miami_level(force_reimport=True)

Or headless from Terminal:
    UnrealEditor-Cmd StintUE5.uproject -ExecutePythonScript="Content/Python/import_miami.py"
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
from typing import Any

CIRCUIT_ID = "miami"
MAP_ASSET_PATH = "/Game/Maps/L_MiamiGP"
TRACK_CONTENT_PATH = "/Game/Stint/Miami"
FLEET_PATH = "/Game/Stint/Fleet/Articulated"

NON_NANITE_LAYERS = {
    "Track_CatchFences",
    "Spectators",
    "PerimeterTrees",
    "Track_Asphalt",
    "Track_WhiteLines",
    "Track_TurquoiseAprons",
    "Track_Kerbs",
    "Track_Barriers",
    "MiamiSponsors",
    "Tecpro",
    "BrakeBoards",
}
LANDMARK_LAYERS = {
    "Miami_HardRockStadium",
    "Miami_StadiumRoof",
    "Miami_MarinaWater",
    "Miami_MarinaYachts",
}
ENVIRONMENT_LAYERS = {"Terrain_Ground"}


def resolve_assets_dir() -> Path:
    """Resolves unreal/Assets/miami relative to this script (works in Editor & CLI)."""
    script_dir = Path(__file__).resolve().parent
    # Content/Python -> StintUE5 -> unreal -> Assets/miami
    return script_dir.parents[2] / "Assets" / CIRCUIT_ID


def load_manifest(assets_dir: Path | None = None) -> dict[str, Any]:
    base = assets_dir or resolve_assets_dir()
    manifest_path = base / f"{CIRCUIT_ID}-track-manifest.json"
    if not manifest_path.is_file():
        raise FileNotFoundError(
            f"Missing {manifest_path}. Run `bun run --cwd telemetry bake:ue5 {CIRCUIT_ID}` first."
        )
    return json.loads(manifest_path.read_text(encoding="utf-8"))


def compute_look_at_euler_deg(
    src_cm: list[float] | tuple[float, float, float],
    dst_cm: list[float] | tuple[float, float, float],
) -> tuple[float, float, float]:
    """
    Computes Unreal Engine (Roll, Pitch, Yaw) in degrees so an actor at src_cm looks at dst_cm.
    UE5 left-handed Z-up: +X forward, +Y right, +Z up; positive yaw rotates +X toward +Y.
    """
    dx = float(dst_cm[0]) - float(src_cm[0])
    dy = float(dst_cm[1]) - float(src_cm[1])
    dz = float(dst_cm[2]) - float(src_cm[2])
    horiz = math.hypot(dx, dy)
    yaw = math.degrees(math.atan2(dy, dx))
    pitch = math.degrees(math.atan2(dz, max(1e-4, horiz)))
    return (0.0, pitch, yaw)


def folder_for_layer(layer_name: str) -> str:
    if layer_name in LANDMARK_LAYERS:
        return "Landmarks"
    if layer_name in ENVIRONMENT_LAYERS:
        return "Environment"
    return "Track"


def should_enable_nanite(layer_name: str) -> bool:
    return all(token not in layer_name for token in NON_NANITE_LAYERS)


def _safe_set_prop(obj: Any, prop: str, value: Any) -> bool:
    try:
        obj.set_editor_property(prop, value)
        return True
    except Exception:
        return False


def _import_glb_via_interchange(glb_path: Path, destination_path: str) -> bool:
    import unreal  # type: ignore

    unreal.EditorAssetLibrary.make_directory(destination_path)
    # AssetImportTask selects the registered glTF Interchange pipeline for the
    # installed engine. The two files contain identity nodes, one per named mesh.
    task = unreal.AssetImportTask()
    task.filename = str(glb_path)
    task.destination_path = destination_path
    task.replace_existing = True
    task.automated = True
    task.save = True
    unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
    return bool(task.get_objects())


def _configure_nanite_on_static_meshes(destination_path: str) -> list[Any]:
    import unreal  # type: ignore

    asset_paths = unreal.EditorAssetLibrary.list_assets(destination_path, recursive=True, include_folder=False)
    static_meshes = []
    for path in asset_paths:
        asset = unreal.EditorAssetLibrary.load_asset(path)
        if isinstance(asset, unreal.StaticMesh):
            mesh_name = asset.get_name()
            enable_nanite = destination_path == TRACK_CONTENT_PATH and should_enable_nanite(mesh_name)
            try:
                nanite_settings = asset.get_editor_property("nanite_settings")
                if nanite_settings is not None:
                    nanite_settings.set_editor_property("enabled", enable_nanite)
                    asset.set_editor_property("nanite_settings", nanite_settings)
                    unreal.EditorAssetLibrary.save_loaded_asset(asset)
            except Exception as exc:
                unreal.log_warning(f"[Stint] Skipped Nanite setting on {mesh_name}: {exc}")
            static_meshes.append(asset)
    return static_meshes


def _spawn_miami_lighting(actor_subsys: Any) -> None:
    import unreal  # type: ignore

    # Sunny late-afternoon South Florida sunlight (Miami GP ~15:30 EDT)
    sun = actor_subsys.spawn_actor_from_class(
        unreal.DirectionalLight,
        unreal.Vector(0.0, 0.0, 2000.0),
        unreal.Rotator(0.0, -42.0, -55.0),
    )
    if sun:
        sun.set_actor_label("Miami_SunLight")
        sun.set_folder_path("Lighting")
        comp = sun.get_component_by_class(unreal.DirectionalLightComponent)
        if comp:
            comp.set_mobility(unreal.ComponentMobility.MOVABLE)
            comp.set_intensity(10.0)
            _safe_set_prop(comp, "atmosphere_sun_light", True)
            _safe_set_prop(comp, "use_temperature", True)
            _safe_set_prop(comp, "temperature", 5750.0)

    sky_atmo = actor_subsys.spawn_actor_from_class(unreal.SkyAtmosphere, unreal.Vector(0, 0, 0))
    if sky_atmo:
        sky_atmo.set_actor_label("Miami_SkyAtmosphere")
        sky_atmo.set_folder_path("Lighting")

    sky_light = actor_subsys.spawn_actor_from_class(unreal.SkyLight, unreal.Vector(0, 0, 1500.0))
    if sky_light:
        sky_light.set_actor_label("Miami_SkyLight")
        sky_light.set_folder_path("Lighting")
        comp = sky_light.get_component_by_class(unreal.SkyLightComponent)
        if comp:
            comp.set_mobility(unreal.ComponentMobility.MOVABLE)
            _safe_set_prop(comp, "real_time_capture", True)

    try:
        clouds = actor_subsys.spawn_actor_from_class(unreal.VolumetricCloud, unreal.Vector(0, 0, 0))
        if clouds:
            clouds.set_actor_label("Miami_VolumetricClouds")
            clouds.set_folder_path("Lighting")
    except Exception:
        pass

    fog = actor_subsys.spawn_actor_from_class(unreal.ExponentialHeightFog, unreal.Vector(0, 0, 0))
    if fog:
        fog.set_actor_label("Miami_CoastalFog")
        fog.set_folder_path("Lighting")
        comp = fog.get_component_by_class(unreal.ExponentialHeightFogComponent)
        if comp:
            _safe_set_prop(comp, "fog_density", 0.004)
            _safe_set_prop(comp, "start_distance", 12000.0)

    ppv = actor_subsys.spawn_actor_from_class(unreal.PostProcessVolume, unreal.Vector(0, 0, 0))
    if ppv:
        ppv.set_actor_label("Miami_PostProcess_Lumen")
        ppv.set_folder_path("Lighting")
        _safe_set_prop(ppv, "unbound", True)


def _spawn_broadcast_cameras(actor_subsys: Any, manifest: dict[str, Any]) -> int:
    import unreal  # type: ignore

    spawned = 0
    for cam in manifest.get("broadcastCameras", []):
        pos = cam["ue5PositionCm"]
        tgt = cam["ue5TargetCm"]
        roll, pitch, yaw = compute_look_at_euler_deg(pos, tgt)
        actor = actor_subsys.spawn_actor_from_class(
            unreal.CineCameraActor,
            unreal.Vector(float(pos[0]), float(pos[1]), float(pos[2])),
            unreal.Rotator(roll, pitch, yaw),
        )
        if not actor:
            continue
        actor.set_actor_label(f"{cam['id']} — {cam['name']}")
        actor.set_folder_path("BroadcastCameras")
        cine_comp = actor.get_cine_camera_component()
        if cine_comp:
            fov = float(cam.get("fovDegrees", 34.0))
            # Convert horizontal FOV to focal length for 36 mm full-frame sensor
            focal_mm = 18.0 / max(0.05, math.tan(math.radians(fov * 0.5)))
            _safe_set_prop(cine_comp, "current_focal_length", focal_mm)
        spawned += 1
    return spawned


def import_and_build_miami_level(force_reimport: bool = False) -> None:
    """Imports MiamiVenue.glb and builds + saves /Game/Maps/L_MiamiGP with lighting & cameras."""
    import unreal  # type: ignore

    assets_dir = resolve_assets_dir()
    manifest = load_manifest(assets_dir)
    instances = json.loads((assets_dir / "MiamiInstances.json").read_text())

    def meshes(stem, path):
        file = assets_dir / (stem + ".glb")
        if not file.is_file():
            raise FileNotFoundError(file)
        generated = f"{path}/{stem}"
        if force_reimport or not unreal.EditorAssetLibrary.does_directory_exist(generated):
            # Interchange preserves existing material graphs on reimport,
            # even when a glTF texture reference changes. Rebuild only the
            # generated venue subfolder, never studio actors or the shared fleet.
            if (force_reimport and path == TRACK_CONTENT_PATH
                    and unreal.EditorAssetLibrary.does_directory_exist(generated)):
                if not unreal.EditorAssetLibrary.delete_directory(generated):
                    raise RuntimeError(f"Could not refresh generated material bindings for {stem}")
            if not _import_glb_via_interchange(file, path):
                raise RuntimeError(f"Interchange failed to load {file}")
        return _configure_nanite_on_static_meshes(path)

    environment = meshes("MiamiVenue", TRACK_CONTENT_PATH)
    fleet = meshes("MiamiFleet", FLEET_PATH)
    def find(name):
        return next(m for m in environment if m.get_name().endswith(name))

    # Calibrate against two 10 m reference cubes, including engines whose glTF
    # importer maps -Z to +X. This also detects incorrect import units.
    east = find("BasisEast").get_bounds().origin
    south = find("BasisSouth").get_bounds().origin
    if abs(math.hypot(east.x, east.y)-1000) > 1 or abs(math.hypot(south.x, south.y)-1000) > 1:
        raise RuntimeError("Unexpected glTF scale or mesh pivot. Import in meters with the scene origin preserved.")
    if east.x*south.y-east.y*south.x < 0:
        raise RuntimeError("Unexpected handedness of the imported track")
    basis = -math.degrees(math.atan2(east.y,east.x))
    wheels = {name: next(m for m in fleet if m.get_name().endswith("Wheel_" + name))
              for name in ("Front", "Rear", "Rolling", "Racing")}
    chassis = [m for m in fleet if "Car_" in m.get_name()]
    if len(chassis) != 22 or len(environment) < 28:
        raise RuntimeError("Import each glTF mesh separately. Expected all 22 chassis and environment layers.")

    level_subsys = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    actor_subsys = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)

    unreal.EditorAssetLibrary.make_directory("/Game/Maps")
    if unreal.EditorAssetLibrary.does_asset_exist(MAP_ASSET_PATH):
        # Replace only actors created by this importer. Preserve any studio edits.
        if not level_subsys.load_level(MAP_ASSET_PATH):
            raise RuntimeError("Could not load the Miami level")
        for actor in actor_subsys.get_all_level_actors():
            if "StintGenerated" in [str(tag) for tag in actor.tags]:
                actor_subsys.destroy_actor(actor)
    elif not level_subsys.new_level(MAP_ASSET_PATH):
        raise RuntimeError("Could not create the Miami level")
    existing = set(actor_subsys.get_all_level_actors())

    _spawn_miami_lighting(actor_subsys)

    spawned_meshes = 0
    def spawn(mesh, x=0, y=0, z=0, yaw=0, size=1):
        actor = actor_subsys.spawn_actor_from_object(
            mesh, unreal.Vector(x*100,z*100,y*100), unreal.Rotator(0,0,basis+math.degrees(yaw)))
        if not actor:
            raise RuntimeError("Could not spawn " + mesh.get_name())
        actor.set_actor_scale3d(unreal.Vector(size,size,size))
        return actor

    for mesh in environment:
        name = mesh.get_name()
        if name.endswith(("BasisEast","BasisSouth")):
            continue
        key = next((k for k in instances if name.endswith(k)), None)
        for transform in instances.get(key, [[0,0,0,0,1]]):
            actor = spawn(mesh, *transform)
            actor.set_folder_path("Scenery" if key else folder_for_layer(name))
            spawned_meshes += 1

    # Runtime wheel components share these meshes and speed-filtered materials.
    for name, mesh in wheels.items():
        bounds = mesh.get_bounds()
        if abs(bounds.box_extent.z - 35.9) > .1 or math.hypot(bounds.origin.x, bounds.origin.y, bounds.origin.z) > .1:
            raise ValueError("Unexpected wheel radius or pivot for " + name)
        actor = spawn(mesh, y=-100)
        actor.set_actor_hidden_in_game(True)
        actor.set_actor_enable_collision(False)
        actor.set_editor_property("tags", ["Slick_" + name])
        actor.set_folder_path("Grid")

    for mesh in chassis:
        code = mesh.get_name().split("Car_")[-1]
        if len(code) != 3 or not code.isalpha():
            raise ValueError("Unexpected driver mesh " + mesh.get_name())
        actor = spawn(mesh, y=-100)
        actor.get_component_by_class(unreal.StaticMeshComponent).set_mobility(unreal.ComponentMobility.MOVABLE)
        actor.set_actor_hidden_in_game(True)
        actor.set_actor_enable_collision(False)
        actor.set_editor_property("tags", ["STINT_" + code])
        actor.set_folder_path("Grid")

    cam_count = _spawn_broadcast_cameras(actor_subsys, manifest)

    # Frame viewport over Start/Finish looking down the pit straight & Hard Rock Stadium
    try:
        cam0 = manifest["broadcastCameras"][0]
        pos = cam0["ue5PositionCm"]
        tgt = cam0["ue5TargetCm"]
        roll, pitch, yaw = compute_look_at_euler_deg(pos, tgt)
        level_subsys.set_level_viewport_camera_info(
            unreal.Vector(float(pos[0]), float(pos[1]), float(pos[2]) + 600.0),
            unreal.Rotator(roll, pitch - 5.0, yaw),
        )
    except Exception:
        pass

    for actor in actor_subsys.get_all_level_actors():
        if actor not in existing:
            actor.set_editor_property("tags", list(actor.tags) + ["StintGenerated"])
    if not level_subsys.save_current_level():
        raise RuntimeError("Could not save Miami level")
    unreal.EditorAssetLibrary.save_directory("/Game", only_if_is_dirty=True, recursive=True)
    unreal.log(
        f"[Stint] Built & saved {MAP_ASSET_PATH}: {spawned_meshes} mesh actors + {cam_count} broadcast cameras."
    )


if __name__ == "__main__":
    import_and_build_miami_level(force_reimport=True)
    if os.getenv("STINT_IMPORT_MARKER"):
        Path(os.environ["STINT_IMPORT_MARKER"]).write_text(MAP_ASSET_PATH + "\n")
