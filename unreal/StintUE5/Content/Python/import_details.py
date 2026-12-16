"""Import shared spectator geometry, signs, sky, the shared CC0 surface library and the per-circuit rubber data.

W3-MAT additions (all additive, all failure-tolerant):
  * unreal/Assets/_shared/textures/T_*  -> /Game/Stint/Effects/Surfaces/T_*  (compression / sRGB from manifest.json;
    re-imported only when manifest.json changes)
  * unreal/Assets/_shared/textures/rubber/<Stem>Rubber.png -> /Game/Stint/Effects/<Stem>Rubber (the asset StintLook binds
    to "Wear"): uncompressed linear RGBA8, nearest, no mips. Stale bakes (the drawn road's Road.bin changed: SpaSurvey /
    FilmRoads / venue, as bake-rubber.py road_for) are re-baked first with unreal/Tools/bake-rubber.py; the old
    <Stem>Rubber.jpg is only used when no data texture can be made.
  * STINT_MAT_ONLY=1 skips the VenueDetail/Ground/sky/board imports (material iteration runs).
"""
from pathlib import Path
import hashlib
import json
import os
import shutil
import subprocess
import unreal as ue

project = Path(ue.Paths.convert_relative_path_to_full(ue.Paths.project_dir()))
root = project.parents[1]
art = root / 'build/cinema/art'
dest = '/Game/Stint/Effects'
SURFACES = dest + '/Surfaces'
SHARED = root / 'unreal/Assets/_shared/textures'
MAT_ONLY = os.environ.get('STINT_MAT_ONLY') == '1'
tasks = []


def queue(path, destination=dest, name=None):
    assert path.is_file(), path
    task = ue.AssetImportTask()
    task.filename = str(path)
    task.destination_path = destination
    if name:
        task.destination_name = name
    task.replace_existing = True
    task.automated = True
    task.save = True
    tasks.append(task)
    return task


if not MAT_ONLY:
    queue(art/'VenueDetail.glb')
    queue(art/'Grandstand.glb')
    queue(art/'Ground.glb')
    queue(art/'SpaOrtho.jpg')
    for name, key in [('Turf','grass_ground'),('Soil','sparse_grass'),('Stones','gravel_floor_02')]:
        for channel, suffix in [('Diffuse',''), ('nor_dx','_N')]:
            path = art / (name + suffix + '.jpg')
            shutil.copyfile(root/'build/miami/sources'/key/(channel+'.jpg'), path)
            queue(path)
    queue(art/'CircuitBoards.png')
    queue(root/'build/miami/sources/kloofendal_48d_partly_cloudy_puresky/CloudField.hdr')
    queue(root/'unreal/Tools/Venue/Textures/Riviera.png')
profiles = json.loads((art/'profiles.json').read_text())


# ----------------------------------------------------------------------------------------------------------
# Per-circuit rubber / racing-line data (bake-rubber.py). One RGBA8 4096x16 texture per circuit.
# ----------------------------------------------------------------------------------------------------------
def _rubber_source(stem):
    cid = stem.lower()
    png = SHARED / 'rubber' / f'{stem}Rubber.png'
    meta = png.with_suffix('.json')
    # the road mesh the app draws (bake-rubber.py road_for): Spa survey, else the film road, else the venue road
    content = project / 'Content'
    road = next((p for p in ((content / 'SpaSurvey' / f'{stem}Road.bin') if cid == 'spafrancorchamps' else None,
                             content / 'FilmRoads' / f'{stem}Road.bin', root / f'unreal/Assets/{cid}/{stem}Road.bin')
                 if p is not None and p.is_file()), root / f'unreal/Assets/{cid}/{stem}Road.bin')
    stale = not png.is_file() or not meta.is_file()
    if not stale and road.is_file():
        try:
            stale = json.loads(meta.read_text()).get('roadSHA256') != hashlib.sha256(road.read_bytes()).hexdigest()
        except Exception:
            stale = True
    if stale and road.is_file():
        try:
            uv = shutil.which('uv') or next((str(c) for c in (Path.home() / '.local/bin/uv', Path('/opt/homebrew/bin/uv'),
                                                              Path.home() / '.cargo/bin/uv') if c.is_file()), 'uv')
            subprocess.run([uv, 'run', str(root / 'unreal/Tools/bake-rubber.py'), cid], cwd=str(root), check=True,
                           timeout=600, capture_output=True)
            ue.log(f'[Stint] Re-baked rubber data for {stem}')
        except Exception as exc:
            ue.log_warning(f'[Stint] bake-rubber.py {cid} failed ({exc}); using the existing rubber texture')
    if png.is_file():
        return png, True
    return root / f'unreal/Assets/{cid}/{stem}Rubber.jpg', False


rubber_tasks = []
for track in profiles:
    stem = track['stem']
    src, is_data = _rubber_source(stem)
    if src.is_file():
        rubber_tasks.append((queue(src, dest, f'{stem}Rubber'), is_data))


# ----------------------------------------------------------------------------------------------------------
# Shared CC0 surface library (textures.py --shared). Imported once per manifest change.
# ----------------------------------------------------------------------------------------------------------
shared_tasks = []
manifest_path = SHARED / 'manifest.json'
stamp = art / 'shared_textures.stamp'
manifest = {}
if manifest_path.is_file():
    try:
        manifest = json.loads(manifest_path.read_text())
    except Exception as exc:
        ue.log_warning(f'[Stint] Unreadable shared texture manifest: {exc}')
if manifest:
    digest = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
    have_all = all(ue.EditorAssetLibrary.does_asset_exist(f'{SURFACES}/{stem}') for stem in manifest.get('files', {}))
    if not (have_all and stamp.is_file() and stamp.read_text().strip() == digest):
        for stem, info in manifest.get('files', {}).items():
            f = SHARED / info.get('file', stem)
            if not f.is_file():
                hits = sorted(SHARED.glob(stem + '.*'))
                f = hits[0] if hits else f
            if f.is_file():
                shared_tasks.append((queue(f, SURFACES, stem), info))
else:
    digest = ''

ue.AssetToolsHelpers.get_asset_tools().import_asset_tasks(tasks)
for task in tasks:
    if not task.get_objects():
        raise RuntimeError('No assets for '+task.filename)

if not MAT_ONLY:
    # These are already low-poly quads and tubes. Nanite's fallback simplifies
    # a whole circuit at once, dropping boat windows, rigging and seat rails.
    for key in ("Turf", "Soil", "Stones"):
        tex = ue.EditorAssetLibrary.load_asset(f"{dest}/{key}_N")
        tex.set_editor_property("compression_settings", ue.TextureCompressionSettings.TC_NORMALMAP)
        tex.set_editor_property("srgb",False)
        ue.EditorAssetLibrary.save_loaded_asset(tex,False)
    paths = [dest+"/VenueDetail/StaticMeshes/Detail_"+t["stem"] for t in profiles]
    paths += [dest+"/Ground/StaticMeshes/Land_"+t["stem"] for t in profiles]
    paths += [dest+"/Ground/StaticMeshes/Shoulder_"+t["stem"] for t in profiles]
    paths += [dest+"/Ground/StaticMeshes/"+k for k in ("Tuft","Post","SpruceFar","SpruceNear","FirNear","FirFar","BroadleafNear","BroadleafFar")]
    for path in paths:
        mesh = ue.EditorAssetLibrary.load_asset(path)
        if not isinstance(mesh, ue.StaticMesh):
            raise RuntimeError("Missing detail mesh " + path)
        config = mesh.get_editor_property("nanite_settings")
        if config.get_editor_property("enabled"):
            config.set_editor_property("enabled", False)
            mesh.set_editor_property("nanite_settings", config)
            if not ue.EditorAssetLibrary.save_loaded_asset(mesh, False):
                raise RuntimeError("Failed to save " + path)


def _set(tex, key, value):
    try:
        tex.set_editor_property(key, value)
    except Exception as exc:
        ue.log_warning(f'[Stint] {tex.get_name()}.{key}: {exc}')


TCS = ue.TextureCompressionSettings
for task, is_data in rubber_tasks:
    for tex in task.get_objects():
        if not isinstance(tex, ue.Texture2D):
            continue
        # Lap data, not an image: exact texel values, no filtering across the 4096-texel rows, no mips.
        _set(tex, 'compression_settings', TCS.TC_VECTOR_DISPLACEMENTMAP)
        _set(tex, 'srgb', False)
        _set(tex, 'filter', ue.TextureFilter.TF_NEAREST)
        _set(tex, 'mip_gen_settings', ue.TextureMipGenSettings.TMGS_NO_MIPMAPS)
        _set(tex, 'address_x', ue.TextureAddress.TA_WRAP)
        _set(tex, 'address_y', ue.TextureAddress.TA_CLAMP)
        _set(tex, 'never_stream', True)
        _set(tex, 'lod_group', ue.TextureGroup.TEXTUREGROUP_COLOR_LOOKUP_TABLE)
        ue.EditorAssetLibrary.save_loaded_asset(tex, False)
        if not is_data:
            ue.log_warning(f'[Stint] {tex.get_name()}: legacy JPG wear mask imported (no rubber data texture)')

COMP = {'TC_NORMALMAP': TCS.TC_NORMALMAP, 'TC_MASKS': TCS.TC_MASKS, 'TC_DEFAULT': TCS.TC_DEFAULT,
        'TC_GRAYSCALE': TCS.TC_GRAYSCALE, 'TC_VECTOR_DISPLACEMENTMAP': TCS.TC_VECTOR_DISPLACEMENTMAP}
ok = 0
for task, info in shared_tasks:
    for tex in task.get_objects():
        if not isinstance(tex, ue.Texture2D):
            continue
        comp = info.get('compression', 'TC_DEFAULT')
        _set(tex, 'compression_settings', COMP.get(comp, TCS.TC_DEFAULT))
        _set(tex, 'srgb', bool(info.get('srgb', comp == 'TC_DEFAULT')))
        if comp == 'TC_NORMALMAP':
            # every shared normal map is DirectX (+Y = +V); never flip (bump-tested in textures.py --check)
            _set(tex, 'flip_green_channel', False)
        _set(tex, 'lod_group', ue.TextureGroup.TEXTUREGROUP_WORLD_NORMAL_MAP if comp == 'TC_NORMALMAP'
             else ue.TextureGroup.TEXTUREGROUP_WORLD)
        if ue.EditorAssetLibrary.save_loaded_asset(tex, False):
            ok += 1
if shared_tasks and ok >= len(shared_tasks):
    stamp.write_text(digest)
ue.log(f'[Stint] Imported detail layers ({len(rubber_tasks)} rubber data textures, {ok} shared surface textures)')
(art/'imported.txt').write_text('Ready')
