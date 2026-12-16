# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5","fast-simplification==0.2.0","scipy==1.18.1","pillow>=11","shapely==2.2.0"]
# ///
"""Bake a shared Y-up, metre-scale, photorealistic offline Circuit de Monaco venue GLB.

Includes:
  - Real z18 aerial ortho ground, roof & quayside mosaic (zero runtime network/API keys)
  - 3-style photographic PBR Monte-Carlo building facades (Belle Epoque, Riviera, Modern Tower)
  - Galvanized triple-rail steel Armco guardrails (diffuse + normal + ARM)
  - 3D red/white FIA Tecpro energy-absorbing corner impact barriers
  - Authentic Monaco yellow/red & red/white painted street curbs
  - Real Monaco race-weekend sponsor boards (TAG Heuer, Rolex, Pirelli, Aramco, ACM, MSC) & 150/100/50m brake markers
  - Port Hercule multi-deck superyachts & sailing yachts with teak decks, masts, spreaders, radar arches & wire rigging

RETIRED. This legacy baker is superseded by the generic circuit builder:

    uv run unreal/Tools/circuit_builder/build_circuit.py monaco

It used to overwrite unreal/Assets/monaco (MonacoVenue.glb, MonacoRoad.bin, MonacoPit.bin,
MonacoInstances.json) with a hand-tuned venue that predates the per-circuit overrides, the
tunnel/terrain fixes and the trademark-free signage. Without flags it now exits 1 and writes
nothing. For archaeology only, ``--legacy-write-to DIR`` bakes the old venue into DIR (which
must lie outside unreal/Assets); it still reads its inputs from unreal/Assets/monaco and
caches textures under build/monaco.
"""
import sys
from pathlib import Path


def _legacy_output_dir() -> Path:
    """Parse --legacy-write-to before anything is imported or written; exit unless it is given."""
    root = Path(__file__).resolve().parents[2]
    argv = sys.argv[1:]
    if any(a in ('-h', '--help') for a in argv):
        print(__doc__)
        print('usage: bake-monaco-venue.py --legacy-write-to DIR')
        sys.exit(0)
    target = None
    for i, a in enumerate(argv):
        if a == '--legacy-write-to' and i + 1 < len(argv):
            target = argv[i + 1]
        elif a.startswith('--legacy-write-to='):
            target = a.split('=', 1)[1]
    if not target:
        print('bake-monaco-venue.py is retired: it would overwrite unreal/Assets/monaco with the legacy venue.\n'
              'Build Monaco with the circuit builder instead:\n'
              '    uv run unreal/Tools/circuit_builder/build_circuit.py monaco\n'
              '(only for comparison: bake-monaco-venue.py --legacy-write-to DIR, with DIR outside unreal/Assets)',
              file=sys.stderr)
        sys.exit(1)
    out = Path(target).expanduser()
    out = (out if out.is_absolute() else Path.cwd() / out).resolve()
    assets = (root / 'unreal/Assets').resolve()
    if out == assets or assets in out.parents:
        print(f'--legacy-write-to must lie outside {assets} (got {out}).', file=sys.stderr)
        sys.exit(2)
    out.mkdir(parents=True, exist_ok=True)
    return out


OUT = _legacy_output_dir()

from collections import defaultdict
import json
import math
import struct

from miami_glb import GLB
import shapely as geo
from riviera import Riviera
import fast_simplification
import numpy as np
from scipy.interpolate import PchipInterpolator
from scipy.ndimage import gaussian_filter1d
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

ROOT = Path(__file__).resolve().parents[2]
VENUE = ROOT / 'unreal/Assets/monaco'
MIAMI_TMP = ROOT / 'build/miami'
SRC = MIAMI_TMP / 'sources'
TMP = ROOT / 'build/monaco'
TMP.mkdir(parents=True, exist_ok=True)
rng = np.random.default_rng(377)

# Ensure all offline procedural PBR textures exist before baking
if not (TMP / 'monaco_facade_belleepoque_diffuse.jpg').is_file() or not (TMP / 'monaco_armco_diffuse.jpg').is_file():
    import bake_realism_textures
    bake_realism_textures.main()

ORTHO_JPG = TMP / 'monaco_ortho.jpg'
ORTHO_META_PATH = ROOT / 'telemetry/geometry/imagery/monaco/ortho_full.json'
if not ORTHO_JPG.is_file() and (ROOT / 'telemetry/geometry/imagery/monaco/ortho_full.jpg').is_file():
    ORTHO_JPG.write_bytes((ROOT / 'telemetry/geometry/imagery/monaco/ortho_full.jpg').read_bytes())
assert ORTHO_JPG.is_file() and ORTHO_META_PATH.is_file(), (
    "Missing Monaco aerial ortho mosaic. Run `uv run unreal/Tools/fetch-monaco-ortho.py` first."
)
ortho_meta = json.loads(ORTHO_META_PATH.read_text(encoding='utf-8'))


def unpack(doc, binary, index):
    a = doc['accessors'][index]
    v = doc['bufferViews'][a['bufferView']]
    n = {'VEC3': 3, 'VEC2': 2, 'VEC4': 4, 'SCALAR': 1}[a['type']]
    dt = {5123: '<u2', 5125: '<u4', 5126: '<f4'}[a['componentType']]
    return np.frombuffer(binary, dt, a['count'] * n, v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(-1, n).copy()


world = GLB()
track = (VENUE / 'monaco-track.glb').read_bytes()
length = struct.unpack_from('<I', track, 12)[0]
doc = json.loads(track[20:20 + length])
binary = track[28 + length:]
manifest = json.loads((VENUE / 'monaco-track-manifest.json').read_text())

# Exact Web-Mercator pixel projection matching ortho_full.jpg / monaco_ortho.jpg
origin = manifest['origin']
town = Riviera(origin, ROOT / 'telemetry/geometry/imagery/_osm/monaco_osm.json')
world_px = 256 * (2 ** int(ortho_meta['z']))
ortho_ox = (origin['longitude'] + 180.0) / 360.0 * world_px - ortho_meta['originPx'][0]
ortho_oz = (1.0 - math.asinh(math.tan(math.radians(origin['latitude']))) / math.pi) / 2.0 * world_px - ortho_meta['originPx'][1]
ortho_pitch = float(ortho_meta['nativeMetersPerPixel'])
ortho_w, ortho_h = float(ortho_meta['size'][0]), float(ortho_meta['size'][1])


def project_ortho_uv(pts: np.ndarray) -> np.ndarray:
    u = (ortho_ox + pts[:, 0] / ortho_pitch) / ortho_w
    v = (ortho_oz + pts[:, 2] / ortho_pitch) / ortho_h
    return np.clip(np.column_stack([u, v]), 0.001, 0.999).astype(np.float32)


road = None
rows = None
spatial = None
pit = None
pit_tree = None
tunnel_tree = None
barrier_edges = None

# Pre-scan tunnel positions so we don't place lamps, sponsor boards, Tecpro, or gantries inside Tunnel Louis II
for mesh in doc['meshes']:
    if mesh['name'] == 'Monaco_Tunnel':
        prim = mesh['primitives'][0]
        tp = unpack(doc, binary, prim['attributes']['POSITION'])
        tunnel_tree = cKDTree(tp[:, [0, 2]])
        break

# Register our 3 seamless PBR Monte-Carlo building facade materials
for style_key, mat_name in (
    ('belleepoque', 'Facade_BelleEpoque'),
    ('riviera', 'Facade_Riviera'),
    ('tower', 'Facade_Tower'),
):
    world.mat(
        mat_name,
        diffuse=TMP / f'monaco_facade_{style_key}_diffuse.jpg',
        normal=TMP / f'monaco_facade_{style_key}_normal.jpg',
        arm=TMP / f'monaco_facade_{style_key}_arm.jpg',
        rough=1,
        metal=1,
    )

# Shared Monaco aerial ortho material for ground terrain, building roofs & harbor piers
world.mat('MonacoOrthoGround', diffuse=ORTHO_JPG, normal=SRC / 'asphalt_track/nor_gl.jpg', rough=0.88)
world.mat('MonacoOrthoRoofs', diffuse=ORTHO_JPG, normal=SRC / 'precast_concrete_wall/nor_gl.jpg', rough=0.80)

for mesh in doc['meshes']:
    name = mesh['name']
    # Replace placeholder 3-box yachts with our custom detailed Port Hercule rigged superyachts & sailboats below
    if name in ('Monaco_Superyachts', 'Monaco_Buildings', 'Monaco_Roofs'):
        continue
    prim = mesh['primitives'][0]
    attr = {k: unpack(doc, binary, v) for k, v in prim['attributes'].items()}
    p, uv = attr['POSITION'], attr['TEXCOORD_0']
    rgba = attr.get('COLOR_0')
    indices = unpack(doc, binary, prim['indices'])

    if name == 'Track_Asphalt':
        rows = p.reshape(-1, 5, 3)[:-1]
        road = rows[:, 2]
        spatial = cKDTree(road[:, [0, 2]])
        station = np.column_stack([rows[:, 0, 0], rows[:, 0, 2], rows[:, 4, 0], rows[:, 4, 2], road[:, 1]])
        (OUT / 'MonacoRoad.bin').write_bytes(station.astype('<f4').tobytes())
        # Monaco Pit Lane along right (harbor) side of Boulevard Albert 1er
        profile = np.array([
            [-115, 4.0], [-98, 9.2], [-80, 11.4], [-50, 11.8],
            [0, 12.0], [50, 11.8], [74, 10.6], [88, 7.5], [96, 4.2],
        ])
        along = np.arange(int(profile[0, 0]), int(profile[-1, 0]) + 1, dtype=int)
        idx = along % len(road)
        delta = rows[idx, 4] - rows[idx, 0]
        right_u = delta / np.maximum(1e-5, np.linalg.norm(delta, axis=1))[:, None]
        pit = road[idx] + right_u * PchipInterpolator(*profile.T)(along)[:, None]
        pit = gaussian_filter1d(pit, 2, axis=0, mode='nearest')
        pit[:, 1] -= .085
        pit_tree = cKDTree(pit[:, [0, 2]])
        np.column_stack([pit, idx]).astype('<f4').tofile(OUT / 'MonacoPit.bin')

        asphalt = SRC / 'clean_asphalt'
        world.mat(name, diffuse=asphalt / 'Diffuse.jpg', normal=asphalt / 'nor_gl.jpg', arm=asphalt / 'arm.jpg', rough=1)
        uv *= [2.4, 1.6]
        strip = np.tile([.78, .56, .74, .56, .78], len(rows) + 1)
        rgba = np.column_stack([strip, strip, strip, np.ones(len(strip))])
    elif name == 'Track_CatchFences':
        world.mat(name, diffuse=MIAMI_TMP / 'net.png', mask=True)
        uv *= [2, 3]
    elif name == 'Track_Barriers':
        # Circuit-authentic Monaco galvanized triple-rail steel Armco guardrails!
        world.mat(
            name,
            diffuse=TMP / 'monaco_armco_diffuse.jpg',
            normal=TMP / 'monaco_armco_normal.jpg',
            arm=TMP / 'monaco_armco_arm.jpg',
            rough=1,
            metal=1,
        )
        # Map U along track distance (1 tile = 4 posts = ~6.15 m => 1.54 m post spacing) & V right-side-up (1=bottom, 0=top)
        uv = np.column_stack([uv[:, 1] * 0.65, 1.0 - uv[:, 0]]).astype(np.float32)
    elif name == 'Track_StreetAprons':
        world.mat(name, (.30, .31, .33), normal=SRC / 'asphalt_track/nor_gl.jpg', rough=.82)
        uv *= [1.4, 2.8]
    elif name == 'Track_Kerbs':
        world.mat(name, normal=SRC / 'precast_concrete_wall/nor_gl.jpg')
        if rgba is not None:
            # Crisp FIA crimson-red on red stripes, vivid Monaco amber-yellow on yellow stripes, clean white on white!
            is_red = (rgba[:, 0] > 0.6) & (rgba[:, 1] < 0.35)
            is_yellow = (rgba[:, 0] > 0.7) & (rgba[:, 1] > 0.5) & (rgba[:, 2] < 0.25)
            rgba[is_red, :3] = [0.92, 0.08, 0.025]
            rgba[is_yellow, :3] = [1.0, 0.68, 0.012]
    elif name == 'Terrain_Ground':
        town.ground(world, p, spatial)
        uv = project_ortho_uv(p)
        world.mesh(name, [world.primitive(p, town.normals, uv, indices, 'MonacoOrthoGround')])
        continue
    elif name == 'Monaco_HarborPiers':
        # Real aerial photography of Port Hercule stone quaysides & marina pontoons
        uv = project_ortho_uv(p)
        world.mesh(name, [world.primitive(p, attr['NORMAL'], uv, indices, 'MonacoOrthoRoofs')])
        continue
    elif name == 'Monaco_Tunnel':
        concrete = SRC / 'precast_concrete_wall'
        world.mat(name, diffuse=concrete / 'Diffuse.jpg', normal=concrete / 'nor_gl.jpg', rough=.84)
    elif name == 'Monaco_TunnelLights':
        world.mat(name, (1.0, .93, .78), rough=.18)
        world.doc['materials'][-1]['emissiveFactor'] = [1.0, .91, .72]
    elif name == 'Monaco_HarborWater':
        # Deep Mediterranean sapphire water reflecting the Riviera sky & yachts
        world.mat(name, (.008, .17, .34), normal=SRC / 'asphalt_track/nor_gl.jpg', rough=.09, metal=.38)
        # The Mediterranean extends well past the local orthophoto.
        p[:,[0,2]] *= 24
        uv = p[:,[0,2]]/10
    elif name == 'Monaco_SwimmingPool':
        world.mat(name, (.02, .68, .82), rough=.10, metal=.22)
    else:
        base_col = doc['materials'][prim['material']]['pbrMetallicRoughness']['baseColorFactor'][:3]
        world.mat(name, base_col)

    if name in ('Track_CatchFences', 'Track_Barriers') and pit_tree is not None:
        faces = indices.reshape(-1, 3)
        distance = pit_tree.query(p[faces].mean(axis=1)[:, [0, 2]])[0]
        indices = faces[distance > 3.5]

    world.mesh(name, [world.primitive(p, attr['NORMAL'], uv, indices, name, rgba)])

assert road is not None and rows is not None and pit is not None and pit_tree is not None and spatial is not None

# Build Monaco PitLane mesh using exact same centerline as MonacoPit.bin
direction = np.gradient(pit, axis=0)
pit_right = np.column_stack([-direction[:, 2], np.zeros(len(pit)), direction[:, 0]])
pit_right /= np.maximum(1e-5, np.linalg.norm(pit_right, axis=1))[:, None]
pit_dist = np.cumsum(np.linalg.norm(direction, axis=1))


def pit_strip(a, b, h, material):
    pts = np.stack([pit + a * pit_right, pit + b * pit_right], axis=1).reshape(-1, 3)
    pts[:, 1] += h
    puv = np.column_stack([np.tile([0, 1], len(pit)), pit_dist.repeat(2) / 5])
    tri = np.arange(len(pit) - 1)[:, None] * 2 + np.array([0, 2, 1, 1, 2, 3])
    return world.primitive(pts, np.tile([0, 1, 0], (len(pts), 1)), puv, tri, material)


world.mesh('PitLane', [
    pit_strip(-3.2, 4.4, 0, 'Track_Asphalt'),
    pit_strip(2.1, 2.25, .008, 'Track_WhiteLines'),
    pit_strip(-2.15, -2.0, .008, 'Track_WhiteLines'),
])

# Batched Monaco trackside grandstands, pit garages, overhead gantries, Tecpro, sponsor boards & rigged superyachts
batches = defaultdict(list)
for key, color in dict(
    Canopy=(.94, .94, .96),
    Steel=(.44, .47, .52),
    Chrome=(.76, .79, .82),
    Shade=(.08, .095, .12),
    Glass=(.035, .09, .14),
    MonacoRed=(.84, .07, .09),
    NavyHull=(.05, .11, .22),
    TeakDeck=(.48, .31, .16),
    Concrete=(.54, .54, .55),
    SailCanvas=(.95, .93, .88),
).items():
    is_metal = key in ('Steel', 'Chrome', 'Glass')
    world.mat(
        key,
        color,
        metal=.82 if key == 'Chrome' else (.55 if is_metal else 0),
        rough=.12 if key in ('Glass', 'Chrome') else (.42 if key == 'Steel' else .72),
    )

world.mat('MonacoSign', diffuse=TMP / 'monaco_sign.png', rough=0.42)
world.mat('MonacoSponsors', diffuse=TMP / 'monaco_sponsors.png', rough=0.45)
world.mat('BrakeBoards', diffuse=TMP / 'brake_boards.png', rough=0.42)
world.mat(
    'Tecpro',
    diffuse=TMP / 'tecpro_diffuse.jpg',
    normal=TMP / 'tecpro_normal.jpg',
    arm=TMP / 'tecpro_arm.jpg',
    rough=1,
    metal=1,
)

Y = np.array([0., 1., 0.])


def quad(key, a, b, c, d, repeat=1):
    batches[key].append(([a, b, c, d], [[0, 1], [repeat, 1], [repeat, 0], [0, 0]]))


def uv_quad(key, a, b, c, d, u0, u1, v0, v1):
    batches[key].append(([a, b, c, d], [[u0, v1], [u1, v1], [u1, v0], [u0, v0]]))


def axis(yaw):
    return np.array([math.cos(yaw), 0, math.sin(yaw)]), np.array([-math.sin(yaw), 0, math.cos(yaw)])


def beam(key, a, b, width, depth=None):
    delta = b - a
    length_v = np.linalg.norm(delta)
    if length_v < 1e-5:
        return
    d = delta / length_v
    side = np.cross(d, Y if abs(d[1]) < .99 else [1, 0, 0])
    side /= np.linalg.norm(side)
    prism(key, (a + b) / 2, delta / 2, np.cross(side, d) * (depth or width) / 2, side * width / 2)


def prism(key, center, x, y, z):
    for u, v, w in ((x, y, z), (y, z, x), (z, x, y)):
        for s in (-1, 1):
            a = center + s * w
            quad(key, a - s * u - v, a + s * u - v, a + s * u + v, a - s * u + v)


def box(key, center, size, yaw=0):
    x, z = axis(yaw)
    prism(key, np.array(center), x * size[0] / 2, Y * size[1] / 2, z * size[2] / 2)


def frame(i):
    c = road[i % len(road)].astype(float)
    delta = road[(i + 2) % len(road)] - road[(i - 2) % len(road)]
    return c, math.atan2(delta[2], delta[0])


def half_width(i):
    return float(np.linalg.norm(rows[i % len(road), 4] - rows[i % len(road), 0]) * 0.5)


def is_in_tunnel(pt, pad=18.0):
    return tunnel_tree is not None and tunnel_tree.query(pt[[0, 2]])[0] < pad


def is_clear(center, along, away, half, front, back):
    def clearance(points):
        delta = points - center
        u, v = delta @ along, delta @ away
        return np.hypot(np.maximum(0, np.abs(u) - half), np.maximum(0, np.maximum(front - v, v - back)))
    road_gap = clearance(road) - np.linalg.norm(rows[:, 4] - rows[:, 0], axis=1) * .5
    if road_gap.min() < 2.0 or clearance(pit).min() < 3.5:
        return False
    if is_in_tunnel(center, 22.0):
        return False
    return True


from race_detail import RaceDetail

detail = RaceDetail(world, box, beam, quad, uv_quad, axis)


stand_polygons = []


def try_stand(i, side, width, setback, pits=False):
    center, yaw = frame(i)
    f, r = axis(yaw)
    r *= side
    o = center + r * setback
    if not is_clear(o, f, r, width / 2 + .5, -1, 12 if pits else 11):
        return False
    stand_polygons.append(geo.Polygon([(o+f*x*width/2+r*z)[[0,2]] for x,z in
                                       [(-1,-1),(1,-1),(1,12),(-1,12)]]))
    if pits:
        detail.pit(o, f, r, width, yaw, 2)
        # Monaco Pit Garages + upper hospitality terraces facing Boulevard Albert 1er
        box('Concrete', o + r * 6 + Y * 4.5, (width, 10, 12), yaw)
        for k in range(2):
            box('Glass', o + r * (k * .3) + Y * (1.8 + 3.6 * k), (width, 2.9, 1.0), yaw)
            box('Canopy', o + r * 5 + Y * (3.4 + 3.6 * k), (width + .8, .35, 13), yaw)
        for j in np.arange(-width / 2, width / 2, 6):
            box('Steel', o + f * j + Y * 4.5, (.22, 9.5, 1.2), yaw)
            box('MonacoRed', o + f * (j + 3) + Y * 3.05 - r * .65, (5.6, .42, .22), yaw)
            box('Shade', o + f * (j + 3) + Y * 1.25 - r * .58, (5.1, 2.7, .16), yaw)
        return True
    for j in range(10):
        box('Shade', o + r * (.88 * j) + Y * (.52 * j + .8), (width, .55, .95), yaw)
    # The Monaco circuit passes above the quays. Connect each stepped
    # bleacher to a plinth that reaches the lowest terrain under its footprint.
    foot = np.array([o + f*x + r*z for x in np.linspace(-width/2, width/2, 7)
                     for z in (0, 4, 8.7)])
    grade = town.ground_pts[town.ground_tree.query(foot[:,[0,2]])[1],1].min()
    drop = max(1.5, o[1] - grade + 1.25)
    box('Concrete', o + r*4.15 - Y*(drop*.5), (width+.2, drop+.66, 9.7), yaw)
    box('Steel', o + r*4.15 + Y*.4, (width+.28, .19, 9.74), yaw)
    for x in np.linspace(-width/2+.2, width/2-.2, round(width/4)+1):
        a = o + f*x
        beam('Steel', a+Y*.56, a+r*8.28+Y*5.45, .22)
        beam('Steel', a+r*8.2, a+r*8.2+Y*8.51, .22)
        beam('Steel', a+r*4.1, a+r*4.1+Y*3.02, .17)
        beam('Steel', a+r*4.1+Y*.4, a+r*8.2+Y*5.32, .15)
        beam('Steel', a+r*4.1+Y*2.83, a+r*8.2+Y*.4, .15)
    for side_edge in [-1,1]:
        a = o + f*side_edge*(width/2+.05) + r*.1 + Y*.48
        b = a + r*8.48
        quad('Shade', a, b, b+Y*4.68, a+Y*.06)
        beam('Steel', a, b+Y*4.78, .15)
        beam('Steel', b, b+Y*7.94, .21)
        beam('Steel', b+Y*7.94, a+Y*7.94-r*1.34, .21)
        beam('Steel', b+Y*6, a+Y*7.94, .14)
    # A lined service gallery below Beau Rivage faces the harbour.
    if i == 360:
        for y in np.arange(2.1, drop-1, 3.3):
            p = o+r*9.06-Y*y
            box('Glass', p, (width-.4, 2.13, .23), yaw)
            box('Canopy', p-Y*1.16, (width,.22,.48), yaw)
        for x in np.linspace(-width/2, width/2, 10):
            box('Canopy', o+f*x+r*9.22-Y*(drop*.5), (.34,drop,.41),yaw)
    sections = max(1, round(width / 14))
    for k in range(sections):
        left = width * (k / sections - .5) + .5
        right = width * ((k + 1) / sections - .5) - .5
        for j in range(10):
            a = o + r * (.88 * j - .1) + Y * (.52 * j + 1.05)
            detail.spectators(a, f, r, left, right)
        for edge in (left, right):
            p = o + f*edge
            beam('Steel', p + Y*2, p + r*8 + Y*6.9, .055)
        p = o + f*left
        beam('Steel', p + r*8.7 - Y, p + r*8.7 + Y*8.6, .23)
        beam('Steel', p + r*8.7 + Y*7.1, p + r*4 + Y*8.5, .16)
        beam('Steel', p - r*1.4 + Y*8.4, p + r*9 + Y*8.4, .18)
    box('Canopy', o + r * 4.5 + Y * 8.6, (width + .8, .25, 12), yaw)
    box('MonacoRed', o - r * 1.6 + Y * 8.85, (width + .8, .55, .16), yaw)
    return True


# 1. Monaco Pit Garages along Boulevard Albert 1er + grandstands around harbor & corners
placed_stands = 0
for j in (-52, -16, 20, 56):
    if try_stand(j, 1, 32, 18.5, pits=True):
        placed_stands += 1
for j, side, w, dist in [
    (-35, -1, 44, 10.5), (18, -1, 44, 10.5), (140, -1, 36, 11.5),
    (360, 1, 36, 11.5), (1030, 1, 42, 12.0), (1140, 1, 42, 12.0),
    (1202, 1, 31, 10.5), (1241, 1, 42, 10.5), (1268, 1, 40, 10.5),
    (1308, 1, 38, 10.5), (1336, 1, 44, 10.5), (1364, 1, 40, 10.5),
    (1417, 1, 37, 10.5), (1555, -1, 38, 11.5), (1390, 1, 36, 12.0), (1505, -1, 32, 11.5),
]:
    if try_stand(j, side, w, dist, pits=False):
        placed_stands += 1

# 2. Overhead MONACO GRAND PRIX · AUTOMOBILE CLUB DE MONACO gantries on open-air straights
for j in (45, 220, 440, 1010, 1210, 1460):
    c, yaw = frame(j)
    f, r = axis(yaw)
    if is_in_tunnel(c, 25.0):
        continue
    half_span = half_width(j) + 2.4
    if not (is_clear(c + r * half_span, f, r, .35, -.35, .35) and is_clear(c - r * half_span, f, r, .35, -.35, .35)):
        continue
    for s in (-1, 1):
        box('Steel', c + s * r * half_span + Y * 3.8, (.65, 8.8, .65), yaw)
    box('Shade', c + Y * 6.8, (2.6, 1.9, half_span * 2 + 1.2), yaw)
    for s in (-1, 1):
        a = c + f * s * 1.34 + Y * 5.85
        quad('MonacoSign', a + s * r * (half_span - .5), a - s * r * (half_span - .5),
             a - s * r * (half_span - .5) + Y * 1.9, a + s * r * (half_span - .5) + Y * 1.9)

# 3. 3D Red & White FIA Tecpro Energy-Absorbing Impact Barriers at Monaco's key impact walls!
# Placed tightly against the inner face of the outer Armco barrier (strictly outside the asphalt white lines).
tecpro_zones = [
    # (start_station, end_station, side: -1=left, +1=right)
    (116, 154, -1),   # Sainte Devote T1 outer impact wall
    (398, 452, -1),   # Massenet / Casino Square outside
    (544, 578, -1),   # Mirabeau Haute outer wall
    (636, 672, 1),    # Fairmont Hairpin outside wall
    (756, 790, -1),   # Portier exit wall before Tunnel
    (966, 1024, 1),   # Nouvelle Chicane braking & escape wall
    (982, 1020, -1),  # Nouvelle Chicane inner chicane barrier
    (1136, 1176, 1),  # Tabac outer corner wall
    (1248, 1312, -1), # Swimming Pool Chicane left wall
    (1262, 1318, 1),  # Swimming Pool Chicane harbor wall
    (1456, 1506, -1), # La Rascasse outer wall
    (1556, 1592, -1), # Anthony Noghes outer wall
]
tecpro_set = set()
tecpro_count = 0
for s0, s1, side in tecpro_zones:
    for i in range(s0, s1):
        si = i % len(road)
        sj = (i + 1) % len(road)
        c0, yaw0 = frame(si)
        c1, yaw1 = frame(sj)
        if is_in_tunnel(c0, 14.0) or is_in_tunnel(c1, 14.0):
            continue
        _, r0 = axis(yaw0)
        _, r1 = axis(yaw1)
        # Position between road white line (+0.35 m) and Armco wall (+1.18 m), depth 0.65 m, height 1.06 m
        off0 = half_width(si) + 0.52
        off1 = half_width(sj) + 0.52
        p0 = c0 + r0 * side * off0
        p1 = c1 + r1 * side * off1
        if pit_tree.query(p0[[0, 2]])[0] < 4.0 or pit_tree.query(p1[[0, 2]])[0] < 4.0:
            continue
        # Ensure we never overlap opposite track loop at tight hairpins
        if spatial.query((p0 + r0 * side * 0.30)[[0, 2]])[0] < half_width(si) + 0.35:
            continue
        tecpro_set.add((si, side))
        # Build 3D chunky Tecpro block segment (front face, top cap, back face)
        depth_v0 = r0 * side * 0.62
        depth_v1 = r1 * side * 0.62
        u0 = (i - s0) * 0.5
        u1 = (i + 1 - s0) * 0.5
        f0_b, f1_b = p0 - Y * 0.04, p1 - Y * 0.04
        f0_t, f1_t = p0 + Y * 1.04, p1 + Y * 1.04
        b0_t, b1_t = f0_t + depth_v0, f1_t + depth_v1
        if side > 0:
            uv_quad('Tecpro', f0_b, f1_b, f1_t, f0_t, u0, u1, 0.0, 1.0)
        else:
            uv_quad('Tecpro', f1_b, f0_b, f0_t, f1_t, u0, u1, 0.0, 1.0)
        uv_quad('Tecpro', f0_t, f1_t, b1_t, b0_t, u0, u1, 0.0, 0.14)
        tecpro_count += 1

# 4. Real Monaco Race-Weekend Trackside Sponsor Boards mounted flush on Armco barriers!
# 4 bands in monaco_sponsors.png: 0=TAG Heuer, 1=Rolex Monte-Carlo, 2=Pirelli/Aramco, 3=Monaco GP ACM/MSC Cruises
sponsor_count = 0
for side in (-1, 1):
    for i in range(len(road)):
        if (i, side) in tecpro_set:
            continue
        # Alternate sponsor board runs (28 m mounted, 14 m raw galvanized Armco exposed!) so BOTH Armco steel AND sponsors shine!
        block_id = i // 14
        if (block_id + (1 if side > 0 else 0)) % 3 == 2:
            continue
        si = i
        sj = (i + 1) % len(road)
        c0, yaw0 = frame(si)
        c1, yaw1 = frame(sj)
        if is_in_tunnel(c0, 16.0) or is_in_tunnel(c1, 16.0):
            continue
        _, r0 = axis(yaw0)
        _, r1 = axis(yaw1)
        # Flush in front of Armco barrier (barrier is at half_width + 1.25 m)
        p0 = c0 + r0 * side * (half_width(si) + 1.14)
        p1 = c1 + r1 * side * (half_width(sj) + 1.14)
        if pit_tree.query(p0[[0, 2]])[0] < 4.2 or pit_tree.query(p1[[0, 2]])[0] < 4.2:
            continue
        if spatial.query(p0[[0, 2]])[0] < half_width(si) + 0.75:
            continue
        band = (block_id + (2 if side > 0 else 0)) % 4
        v0 = band * 0.25 + 0.004
        v1 = (band + 1) * 0.25 - 0.004
        # 1 full texture width = 8 stations (~16 m), reading cleanly left-to-right when viewed from the track!
        # Facing the LEFT wall (-r), left-to-right runs forward (a -> b).
        # Facing the RIGHT wall (+r), left-to-right runs backward (b -> a).
        a_b, b_b = p0 + Y * 0.04, p1 + Y * 0.04
        a_t, b_t = p0 + Y * 1.06, p1 + Y * 1.06
        if side < 0:
            u0 = (i % 8) / 8.0
            uv_quad('MonacoSponsors', a_b, b_b, b_t, a_t, u0, u0 + 1.0 / 8.0, v0, v1)
        else:
            u0 = (7 - (i % 8)) / 8.0
            uv_quad('MonacoSponsors', b_b, a_b, a_t, b_t, u0, u0 + 1.0 / 8.0, v0, v1)
        sponsor_count += 1

# 5. FIA 150 / 100 / 50 m Braking Marker Boards mounted on steel posts approaching Monaco's 4 big braking zones!
brake_zones = [
    (112, -1),   # Approaching Sainte Devote T1 (left side)
    (536, -1),   # Approaching Mirabeau Haute (left side)
    (962, 1),    # Approaching Nouvelle Chicane out of Tunnel (right/harbor side)
    (1448, -1),  # Approaching La Rascasse (left side)
]
for apex_i, side in brake_zones:
    for panel_idx, back_stations in enumerate((75, 50, 25)):  # 150m, 100m, 50m (2m per station)
        bi = (apex_i - back_stations) % len(road)
        c, yaw = frame(bi)
        if is_in_tunnel(c, 12.0):
            continue
        f, r = axis(yaw)
        p = c + r * side * (half_width(bi) + 1.75)
        if pit_tree.query(p[[0, 2]])[0] < 4.0:
            continue
        # Steel mounting post + 1.1 m x 0.95 m board facing oncoming drivers (-f)
        box('Steel', p + Y * 1.35, (.08, 2.7, .08), yaw)
        box('Shade', p + Y * 2.25 + f * 0.04, (.06, .98, 1.12), yaw)
        u0, u1 = panel_idx / 3.0 + 0.005, (panel_idx + 1) / 3.0 - 0.005
        # Face pointing toward oncoming cars (-f)
        face_c = p + Y * 2.25 - f * 0.02
        bl = face_c - r * 0.54 - Y * 0.46
        br = face_c + r * 0.54 - Y * 0.46
        tr = face_c + r * 0.54 + Y * 0.46
        tl = face_c - r * 0.54 + Y * 0.46
        uv_quad('BrakeBoards', bl, br, tr, tl, u0, u1, 0.02, 0.98)

town.city(world, detail, road, rows, pit, tunnel_tree, project_ortho_uv, stand_polygons)
yacht_count = town.harbor(detail, road, stand_polygons)

# Basis locators for Unreal Interchange glTF axis & scale calibration (required by import_monaco.py)
for key, pos in [('BasisEast', [10, 0, 0]), ('BasisSouth', [0, 0, 10])]:
    world.mat(key)
    box(key, pos, (.1, .1, .1))

for key, quads in batches.items():
    pos, uv_q = map(np.array, zip(*quads))
    n = np.cross(pos[:, 1] - pos[:, 0], pos[:, 2] - pos[:, 0])
    n /= np.maximum(1e-8, np.linalg.norm(n, axis=1)[:, None])
    idx_q = np.arange(len(quads))[:, None] * 4 + np.array([0, 1, 2, 0, 2, 3])
    world.mesh(key, [world.primitive(pos.reshape(-1, 3), n.repeat(4, axis=0), uv_q.reshape(-1, 2), idx_q, key)])

# Instanced CC0 Poly Haven street lamps (glowing at night in StintLook.cpp!), Riviera trees, hedges & blocks
placements = defaultdict(list)


def place(key, pt, yaw=0, scale=1):
    placements[key].append([round(float(v), 4) for v in (*pt, yaw, scale)])


town.garden(place, spatial, pit_tree)

for i in range(0, len(road), 38):
    c, yaw = frame(i)
    if is_in_tunnel(c, 16.0):
        continue
    _, right = axis(yaw)
    hw = half_width(i)
    for side in (-1, 1):
        p = c + right * side * (hw + 2.2)
        if spatial.query(p[[0, 2]])[0] > hw + 1.2 and pit_tree.query(p[[0, 2]])[0] > 4.2:
            place('Lamp', p - Y * .22, yaw, 1.85)
            break

for i in range(0, len(road), 24):
    c, yaw = frame(i)
    if is_in_tunnel(c, 24.0):
        continue
    _, right = axis(yaw)
    hw = half_width(i)
    side = -1 if i % 48 == 0 else 1
    p = c + right * side * rng.uniform(hw + 6.5, hw + 15.0)
    if p[1] > 1.8 and spatial.query(p[[0, 2]])[0] > hw + 5.0 and pit_tree.query(p[[0, 2]])[0] > 6.0:
        if i % 48 == 0:
            place('Island', p - Y * .4, yaw, rng.uniform(1.3, 2.2))
        else:
            place('Hedge', p - Y * .2, yaw, 2.0)

for i in (110, 470, 995, 1170, 1480):
    c, yaw = frame(i)
    f, r = axis(yaw)
    hw = half_width(i)
    p = c - r * (hw + 3.2)
    if spatial.query(p[[0, 2]])[0] > hw + 2.0 and pit_tree.query(p[[0, 2]])[0] > 5.0:
        place('Blocks', p - Y * .2, yaw, 1.4)


def scenery(key, slug, mesh_index, limits):
    folder = SRC / slug
    source = json.loads((folder / (slug + '.gltf')).read_text())
    buf = (folder / source['buffers'][0]['uri']).read_bytes()
    pieces = []
    for j, pr in enumerate(source['meshes'][mesh_index]['primitives']):
        mat = source['materials'][pr['material']]

        def texture(entry):
            if not entry:
                return None
            return folder / source['images'][source['textures'][entry['index']]['source']]['uri']

        base = texture(mat['pbrMetallicRoughness'].get('baseColorTexture'))
        mid = key + str(j)
        world.mat(mid, diffuse=base, normal=texture(mat.get('normalTexture')) if key in ('Blocks', 'Lamp') else None)
        pos, norm, uv_s = [unpack(source, buf, pr['attributes'][k]) for k in ('POSITION', 'NORMAL', 'TEXCOORD_0')]
        tri = unpack(source, buf, pr['indices']).reshape(-1, 3)
        limit = limits[min(j, len(limits) - 1)]
        if key == 'Island' and j == 1:
            graph = coo_matrix((np.ones(tri.size), (tri.flatten(), tri[:, [1, 2, 0]].flatten())),
                               shape=(len(pos), len(pos)))
            count, labels = connected_components(graph, directed=False)
            group = labels[tri[:, 0]]
            sizes = np.bincount(group, minlength=count)
            order = rng.permutation(count)
            keep = order[np.cumsum(sizes[order]) <= limit]
            selected = tri[np.isin(group, keep)]
            ids, tri = np.unique(selected.flatten(), return_inverse=True)
            pos, norm, uv_s = pos[ids], norm[ids], uv_s[ids]
            labels = labels[ids]
            sums = np.zeros((count, 3))
            np.add.at(sums, labels, pos)
            centers = sums[labels] / np.bincount(labels)[labels, None]
            pos = centers + (pos - centers) * min(12, math.sqrt(len(group) / len(selected)))
        elif len(tri) > limit:
            points, faces = fast_simplification.simplify(pos, tri, target_count=limit)
            if len(faces) > limit * 2:
                chunks = rng.choice(len(tri) // 8, limit // 8, replace=False)
                tri = tri[(chunks[:, None] * 8 + np.arange(8)).flatten()]
                ids, tri = np.unique(tri.flatten(), return_inverse=True)
                pos, norm, uv_s = pos[ids], norm[ids], uv_s[ids]
            else:
                ids = cKDTree(pos).query(points)[1]
                pos, norm, uv_s, tri = points, norm[ids], uv_s[ids], faces
        pieces.append(world.primitive(pos, norm, uv_s, tri, mid))
    world.mesh(key, pieces)


scenery('Lamp', 'street_lamp_01', 0, [1350, 300])
scenery('Blocks', 'concrete_road_barrier', 0, [1100])
scenery('Island', 'island_tree_02', 0, [1150, 3100, 1150])
scenery('Hedge', 'shrub_01', 0, [1300])

(OUT / 'MonacoInstances.json').write_text(json.dumps(placements, indent=1) + '\n')
world.write(OUT / 'MonacoVenue.glb')
print(
    f"Baked {OUT / 'MonacoVenue.glb'} ({(OUT / 'MonacoVenue.glb').stat().st_size / 1e6:.2f} MB), "
    f"MonacoRoad.bin ({len(road)} stations), MonacoPit.bin ({len(pit)} stations), "
    f"{placed_stands} stands/garages, {tecpro_count} Tecpro segments, {sponsor_count} sponsor panels, "
    f"{yacht_count} rigged yachts, {sum(len(v) for v in placements.values())} instanced props."
)
