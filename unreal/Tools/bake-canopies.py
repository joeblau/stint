# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = ["bpy==4.5.3", "numpy<2", "pillow"]
# ///
"""Bake tree canopies: the legacy forest cards and the species canopy kit (W3-KIT).

    uv run unreal/Tools/bake-canopies.py                    legacy cards (if missing) + every species
    uv run unreal/Tools/bake-canopies.py --legacy-only      only build/cinema/art/{Spruce,Broadleaf,Fir}{0..3}.png
    uv run unreal/Tools/bake-canopies.py --species palm plane --force
    uv run unreal/Tools/bake-canopies.py --check            species keys of circuits/*.json vs this table, outputs present

LEGACY (unchanged behaviour; Spa's forest uses these): orthographic foliage layers of the Poly Haven
CC0 trees in build/miami/sources, written to build/cinema/art/<Name>{0..3}.png and skipped when present.
0 = whole tree, 1..3 = near / middle / far depth layers (the other layers only cast shadows).

SPECIES (keyed by circuits/<cid>.json vegetation.species names; aliases resolve other names, e.g.
holm_oak -> oak, poplar -> broadleaf, conifer -> spruce; see canopies/index.json "aliases"):
    eucalypt  plane  spruce  fir  cypress (columnar)  beech  pine (stone/umbrella pine)  oak  palm
    tropical_broadleaf  scrub  broadleaf (generic deciduous)
Each species is grown procedurally (numpy, crc32-seeded, deterministic): trunk and branch tubes plus
leaf twigs drawn as alpha sprites (leaf shape per species). Outputs, all under unreal/Assets/_shared/kit/:
    canopies/<Name>{0..3}.png     cards with the legacy framing: ortho height = card_h, 1024 px tall,
                                  512 px wide when card_w = card_h / 2 else 1024; image bottom = 1 % below
                                  the ground (bake-ground.py prototype convention: uv (u + 0.5, 1 - v),
                                  y = h * (v - 0.01)). Rendered with Cycles under the legacy light rig.
    canopies/<key>_leaf.png       2 x 2 atlas of twig sprites (RGBA)
    canopies/<key>_cluster.png    2 x 2 atlas of foliage clusters (RGBA) for the LOD0 cluster cards
    canopies/<key>_bark.png       tiling bark albedo
    tree_<key>.glb                LOD0 trunk/branches + foliage cluster cards (M_Bark_<Name>, M_Foliage_<Name>),
                                  LOD1 the 3-layer crossed card set (M_Card_<Name>1..3, like bake-ground "Near"),
                                  LOD2 the whole-tree crossed card (M_Card_<Name>0, like "Far"), via MSFT_lod.
                                  Textures embedded. Foliage materials: alphaMode MASK, doubleSided, no emissive,
                                  extras {shadingModel: TwoSidedFoliage, subsurfaceColor (linear)}.
    canopies/index.json           per species: aliases, form, height, crown width, card size and files,
                                  colours (linear), triangle counts, source hash.
Species renders are skipped when the PNGs exist and the recorded source hash matches (--force re-renders).
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import sys
import zlib
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np

root = Path(__file__).resolve().parents[2]
cache = root / "build/miami/sources"
art = root / "build/cinema/art"
KIT = root / "unreal/Assets/_shared/kit"
CAN = KIT / "canopies"
CIRCUITS = root / "unreal/Tools/circuit_builder/circuits"
VERSION = "bake-canopies species v1"

bpy = None


def _bpy():
    global bpy
    if bpy is None:
        import bpy as _b  # noqa: PLC0415
        bpy = _b
    return bpy


# =============================================================================================
# Legacy forest cards (unchanged: Spa's dressing and bake-ground.py prototypes read these)
# =============================================================================================

def bake(key, name, width, height, index=0):
    # Split the crown into three depth layers. Each layer keeps its share of
    # the original branches and needles, preserving parallax between layers.
    if all((art / f"{name}{k}.png").exists() for k in range(4)):
        return
    bpy = _bpy()
    art.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(cache / key / (key + ".gltf")), import_pack_images=False)
    trees = sorted(bpy.context.scene.objects, key=lambda obj: obj.name)
    tree = trees[index]
    for obj in trees:
        obj.hide_render = obj != tree
    tree.location = (0, 0, 0)
    bpy.context.view_layer.update()
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.samples = 8
    sc.cycles.max_bounces = 1
    sc.cycles.use_denoising = False
    sc.render.film_transparent = True
    sc.render.resolution_x = 512 if width < height else 1024
    sc.render.resolution_y = 1024
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGBA"
    sc.view_settings.view_transform = "Standard"
    sc.world = bpy.data.worlds.new("Overcast")
    sc.world.color = (0.82, 0.87, 0.94)
    bpy.ops.object.light_add(type="SUN", rotation=(0.61, -0.38, -0.18))
    bpy.context.object.data.energy = 2.4
    bpy.context.object.data.angle = 0.34
    bpy.ops.object.camera_add()
    sc.camera = cam = bpy.context.object
    cam.data.type = "ORTHO"
    cam.data.ortho_scale = height
    cam.location = (0, -34, height * 0.49)
    cam.rotation_euler = (math.pi / 2, 0, 0)
    # Separate faces along camera depth without clipping any needles.
    geo = tree.data
    vertices = np.empty(len(geo.vertices) * 3, dtype="f")
    geo.vertices.foreach_get("co", vertices)
    pts = vertices.reshape(-1, 3) @ np.array(tree.matrix_world.to_3x3()).T
    indices = np.empty(len(geo.loops), dtype=np.int32)
    geo.loops.foreach_get("vertex_index", indices)
    start = np.empty(len(geo.polygons), dtype=np.int32)
    geo.polygons.foreach_get("loop_start", start)
    depth = pts[indices[start], 1]
    layer = np.digitize(depth, [-width * 0.128, width * 0.128])
    print(name, pts.min(axis=0), pts.max(axis=0), np.bincount(layer), flush=True)
    # Keep the other layers as shadow occluders to avoid glowing inner foliage.
    for i in range(4):
        if i == 1:
            parts = []
            for j in range(3):
                piece = tree.copy()
                piece.data = geo.copy()
                sc.collection.objects.link(piece)
                bpy.context.view_layer.objects.active = piece
                bpy.ops.object.select_all(action="DESELECT")
                piece.select_set(True)
                bpy.ops.object.mode_set(mode="EDIT")
                bpy.ops.mesh.select_mode(type="FACE")
                bpy.ops.mesh.select_all(action="DESELECT")
                bpy.ops.object.mode_set(mode="OBJECT")
                piece.data.polygons.foreach_set("select", np.ascontiguousarray(layer != j))
                bpy.ops.object.mode_set(mode="EDIT")
                bpy.ops.mesh.delete(type="FACE")
                bpy.ops.object.mode_set(mode="OBJECT")
                parts.append(piece)
            tree.hide_render = True
        if i:
            for j, part in enumerate(parts):
                part.visible_camera = i - 1 == j
        sc.render.filepath = str(art / f"{name}{i}.png")
        bpy.ops.render.render(write_still=True)


def bake_legacy() -> None:
    bake("fir_tree_01", "Spruce", 7.5, 15, 2)
    bake("tree_small_02", "Broadleaf", 6, 6)

    bake("fir_tree_01", "Fir", 7.5, 15, 1)


# =============================================================================================
# Species table
# =============================================================================================

@dataclass
class Species:
    key: str
    name: str                     # file stem (TitleCase)
    label: str
    form: str                     # broadleaf | conifer | umbrella | palm | scrub
    height: float                 # typical mature height (m)
    crown_w: float                # crown diameter (m)
    crown_base: float             # fraction of the height where the crown starts
    envelope: str                 # ellipsoid | dome | lobes | cone | umbrella | hemisphere
    leaf: str                     # lanceolate | palmate | ovate | lobed | needles | tuft | leaflet | small
    leaf_len: float               # one leaf (m)
    twig_len: float               # one twig sprite (m)
    leaf_rgb: tuple[int, int, int]
    bark_rgb: tuple[int, int, int]
    bark: str                     # fissured | smooth | mottled | pale | rings | stringy
    twigs: int                    # twig sprites in the render model
    card_h: float
    card_w: float
    aliases: tuple[str, ...] = ()
    where: str = ""
    lobes: int = 1
    sparse: float = 0.0           # 0..1 gaps between foliage clumps (eucalypt)
    extra: dict = field(default_factory=dict)


SPECIES: list[Species] = [
    Species("eucalypt", "Eucalypt", "Eucalyptus (gum)", "broadleaf", 24.0, 17.0, 0.38, "lobes", "lanceolate", 0.14, 0.55,
            (104, 124, 96), (214, 206, 188), "pale", 5200, 26.0, 26.0,
            ("eucalyptus", "gum", "red_gum", "lemon_gum", "eucalypt_tree"), "Melbourne (Albert Park)", lobes=6, sparse=0.45),
    Species("plane", "Plane", "London plane", "broadleaf", 25.0, 19.0, 0.30, "dome", "palmate", 0.20, 0.6,
            (82, 116, 52), (150, 146, 118), "mottled", 6000, 26.0, 26.0,
            ("plane_tree", "platanus", "sycamore", "street_tree"), "Montreal, Barcelona, Madrid, Monaco streets", lobes=3),
    Species("spruce", "SpruceSp", "Norway spruce", "conifer", 25.0, 8.5, 0.10, "cone", "needles", 0.07, 0.8,
            (54, 84, 56), (98, 74, 58), "fissured", 9000, 26.0, 13.0,
            ("conifer", "norway_spruce", "picea", "evergreen"), "Spa, Spielberg, Silverstone, Montreal",
            extra={"droop": 0.55, "whorl_m": 0.55}),
    Species("fir", "FirSp", "Silver fir", "conifer", 27.0, 8.0, 0.12, "cone", "needles", 0.06, 0.75,
            (50, 80, 54), (120, 112, 104), "smooth", 9000, 28.0, 14.0,
            ("silver_fir", "abies", "douglas_fir"), "Spa, Spielberg",
            extra={"droop": 0.15, "whorl_m": 0.6}),
    Species("cypress", "Cypress", "Mediterranean (Italian) cypress", "conifer", 18.0, 3.6, 0.04, "column", "needles", 0.05, 0.6,
            (46, 70, 44), (110, 90, 72), "stringy", 9000, 19.0, 9.5,
            ("italian_cypress", "cupressus", "mediterranean_cypress", "columnar_conifer"),
            "Barcelona, Monza, Imola, Madrid, Mediterranean avenues",
            extra={"droop": 0.0, "whorl_m": 0.35, "ascend_deg": 62, "columnar": True}),
    Species("beech", "Beech", "European beech", "broadleaf", 25.0, 16.0, 0.32, "ellipsoid", "ovate", 0.09, 0.45,
            (88, 128, 52), (146, 146, 140), "smooth", 7000, 26.0, 26.0,
            ("fagus", "hornbeam", "lime", "linden", "deciduous_forest"), "Spa, Spielberg, Silverstone, Budapest, Zandvoort dunes edge"),
    Species("pine", "Pine", "Stone (umbrella) pine", "umbrella", 16.0, 14.0, 0.70, "umbrella", "tuft", 0.16, 0.5,
            (62, 92, 50), (124, 84, 60), "fissured", 5200, 17.0, 17.0,
            ("stone_pine", "umbrella_pine", "pinus", "pinus_pinea", "aleppo_pine", "maritime_pine"),
            "Monza (park), Barcelona, Madrid, Mediterranean venues"),
    Species("oak", "Oak", "Oak", "broadleaf", 18.0, 18.0, 0.28, "lobes", "lobed", 0.11, 0.5,
            (72, 98, 46), (104, 92, 78), "fissured", 7000, 20.0, 20.0,
            ("quercus", "holm_oak", "live_oak", "cork_oak"), "Silverstone, Austin (live oak), Madrid (holm oak)", lobes=4),
    Species("palm", "PalmSp", "Palm", "palm", 12.0, 9.0, 0.9, "palm", "leaflet", 0.8, 0.9,
            (86, 116, 52), (142, 124, 98), "rings", 0, 13.0, 13.0,
            ("palms", "date_palm", "coconut", "coconut_palm", "royal_palm", "washingtonia", "phoenix"),
            "Miami, Monaco, Abu Dhabi, Lusail, Singapore, Baku, Barcelona"),
    Species("tropical_broadleaf", "Tropical", "Tropical broadleaf (rain tree)", "broadleaf", 18.0, 22.0, 0.30, "dome", "ovate", 0.12, 0.55,
            (50, 88, 38), (96, 86, 72), "smooth", 7500, 22.0, 22.0,
            ("tropical", "rain_tree", "ficus", "banyan", "mahogany", "rainforest", "mangrove", "tropical_tree"),
            "Sepang, Singapore, Interlagos, Miami", lobes=3, extra={"flat": 0.55}),
    Species("scrub", "Scrub", "Scrub / shrub", "scrub", 2.4, 3.4, 0.05, "hemisphere", "small", 0.05, 0.35,
            (104, 112, 74), (92, 80, 66), "stringy", 2600, 3.0, 3.0,
            ("shrub", "bush", "maquis", "garrigue", "chaparral", "mesquite", "desert_scrub", "hedge"),
            "Lusail, Las Vegas, Austin, Barcelona, Madrid, Mexico City"),
    Species("broadleaf", "BroadleafSp", "Generic deciduous broadleaf", "broadleaf", 14.0, 11.0, 0.30, "ellipsoid", "ovate", 0.10, 0.45,
            (84, 120, 50), (112, 104, 92), "fissured", 5000, 15.0, 15.0,
            ("deciduous", "maple", "acer", "poplar", "birch", "ash", "elm", "chestnut", "tree", "trees"),
            "generic parkland everywhere", lobes=2),
]
SPECIES_BY_KEY = {s.key: s for s in SPECIES}
ALIASES = {a: s.key for s in SPECIES for a in s.aliases}
# bake-ground.py TREE_KIND keys (fir, spruce, conifer, broadleaf) all resolve here as well.


def resolve(key: str) -> str | None:
    k = key.strip().lower()
    return k if k in SPECIES_BY_KEY else ALIASES.get(k)


def seed_of(*key) -> int:
    return zlib.crc32("|".join(str(k) for k in key).encode()) & 0xFFFFFFFF


def srgb_to_linear(c):
    c = np.asarray(c, float) / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


# =============================================================================================
# Tree growth (glTF frame: Y up, metres)
# =============================================================================================

@dataclass
class Tree:
    branches: list = field(default_factory=list)    # (pts (n,3), radii (n,), order)
    twigs: np.ndarray | None = None                 # (m, 10): pos 3, axis 3, normal 3, size
    variant: np.ndarray | None = None               # (m,) atlas cell 0..3
    tint: np.ndarray | None = None                  # (m,) brightness factor


def _unit(v):
    v = np.asarray(v, float)
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)


def _kmeans(P, k, rng, iters=12):
    k = max(1, min(k, len(P)))
    C = [P[rng.integers(len(P))]]
    for _ in range(1, k):
        d = np.min(np.linalg.norm(P[:, None, :] - np.asarray(C)[None], axis=2), axis=1) ** 2
        C.append(P[rng.choice(len(P), p=d / d.sum())] if d.sum() > 0 else P[rng.integers(len(P))])
    C = np.asarray(C)
    for _ in range(iters):
        lab = np.argmin(np.linalg.norm(P[:, None, :] - C[None], axis=2), axis=1)
        for j in range(k):
            if np.any(lab == j):
                C[j] = P[lab == j].mean(axis=0)
    lab = np.argmin(np.linalg.norm(P[:, None, :] - C[None], axis=2), axis=1)
    return C, lab


def _bezier(p0, p1, p2, n):
    t = np.linspace(0, 1, n)[:, None]
    return (1 - t) ** 2 * p0 + 2 * (1 - t) * t * p1 + t ** 2 * p2


def _envelope_points(sp: Species, rng, n):
    """Attraction points in the crown envelope, biased towards the shell."""
    H, W = sp.height, sp.crown_w
    hb = sp.crown_base * H
    cy, ry, rx = (hb + H) / 2, (H - hb) / 2, W / 2
    pts = []
    centres = [(0.0, cy, 0.0, rx, ry, rx)]
    if sp.envelope == "lobes":
        centres = []
        for j in range(sp.lobes):
            a = 2 * math.pi * (j / sp.lobes + 0.13 * rng.random())
            rr = rx * (0.35 + 0.25 * rng.random())
            yy = hb + ry * (0.7 + 0.9 * rng.random())
            centres.append((rr * math.cos(a), yy, rr * math.sin(a), rx * (0.42 + 0.12 * rng.random()), ry * (0.42 + 0.15 * rng.random()), rx * (0.42 + 0.12 * rng.random())))
        centres.append((0.0, H - ry * 0.45, 0.0, rx * 0.35, ry * 0.45, rx * 0.35))
    elif sp.envelope == "umbrella":
        centres = [(0.0, H - 0.17 * H, 0.0, rx, 0.17 * H, rx)]
    elif sp.envelope == "hemisphere":
        centres = [(0.0, H * 0.42, 0.0, rx, H * 0.58, rx)]
    while len(pts) < n:
        m = n * 2
        d = _unit(rng.normal(size=(m, 3)))
        r = 1.0 - 0.45 * rng.random(m) ** 2.2
        ci = rng.integers(len(centres), size=m)
        c = np.asarray(centres)[ci]
        p = c[:, :3] + d * r[:, None] * c[:, 3:]
        flat = sp.extra.get("flat", 0.0)
        if sp.envelope == "dome":
            # flatter underside, rounded top
            low = p[:, 1] < c[:, 1]
            p[low, 1] = c[low, 1] - (c[low, 1] - p[low, 1]) * (0.55 - 0.25 * flat)
        if sp.envelope == "umbrella":
            low = p[:, 1] < c[:, 1]
            p[low, 1] = c[low, 1] - (c[low, 1] - p[low, 1]) * 0.45
        keep = (p[:, 1] > max(0.15, hb * 0.85)) & (p[:, 1] < H)
        if sp.sparse > 0:
            # clumpy crown: drop points between clumps (low-frequency mask)
            f = np.sin(p[:, 0] * 0.55 + 1.3) * np.sin(p[:, 2] * 0.61 - 0.4) * np.sin(p[:, 1] * 0.5 + 0.9)
            keep &= f > -1 + 2 * sp.sparse * 0.8
        pts.extend(p[keep])
    return np.asarray(pts[:n])


def grow_broadleaf(sp: Species, rng) -> Tree:
    H = sp.height
    hb = sp.crown_base * H
    tree = Tree()
    att = _envelope_points(sp, rng, max(400, sp.twigs // 6))
    lean = rng.normal(size=2) * 0.02 * H
    r0 = 0.012 * H + 0.12
    top = np.array([lean[0], hb + 0.18 * (H - hb), lean[1]])
    trunk = _bezier(np.zeros(3), np.array([lean[0] * 0.2, 0.5 * top[1], lean[1] * 0.2]), top, 10)
    tree.branches.append((trunk, np.linspace(r0, r0 * 0.62, len(trunk)), 0))
    k1 = int(5 + rng.integers(0, 3))
    C1, lab1 = _kmeans(att, k1, rng)
    twig_pos, twig_axis, twig_norm, twig_size = [], [], [], []
    for j in range(k1):
        mem = att[lab1 == j]
        if len(mem) == 0:
            continue
        t0 = 0.55 + 0.45 * rng.random()
        base = trunk[int(t0 * (len(trunk) - 1))]
        tip = base + (C1[j] - base) * 0.78
        ctrl = (base + tip) / 2 + np.array([0, 0.18 * np.linalg.norm(tip - base), 0])
        b1 = _bezier(base, ctrl, tip, 8)
        rr1 = r0 * 0.55
        tree.branches.append((b1, np.linspace(rr1, rr1 * 0.35, len(b1)), 1))
        k2 = max(2, min(6, len(mem) // 12))
        C2, lab2 = _kmeans(mem, k2, rng)
        for q in range(k2):
            mem2 = mem[lab2 == q]
            if len(mem2) == 0:
                continue
            s = int((0.35 + 0.6 * rng.random()) * (len(b1) - 1))
            b0 = b1[s]
            tip2 = b0 + (C2[q] - b0) * 0.88
            b2 = _bezier(b0, (b0 + tip2) / 2 + np.array([0, 0.1 * np.linalg.norm(tip2 - b0), 0]), tip2, 6)
            tree.branches.append((b2, np.linspace(rr1 * 0.4, 0.02, len(b2)), 2))
            for p in mem2:
                if rng.random() < 0.6:
                    tree.branches.append((np.asarray([tip2 + (p - tip2) * 0.2, p]), np.array([0.025, 0.012]), 3))
                n_rep = max(1, int(round(sp.twigs / len(att))))
                for _ in range(n_rep):
                    q_ = p + rng.normal(size=3) * sp.twig_len * 0.6
                    ax = _unit(q_ - tip2 + np.array([0, 0.35, 0]) + rng.normal(size=3) * 0.4)
                    nrm = _unit(_unit(q_ - np.array([0, (hb + H) / 2, 0])) + np.array([0, 0.6, 0]) + rng.normal(size=3) * 0.5)
                    twig_pos.append(q_)
                    twig_axis.append(ax)
                    twig_norm.append(nrm)
                    twig_size.append(sp.twig_len * (0.8 + 0.4 * rng.random()))
    _finish(tree, twig_pos, twig_axis, twig_norm, twig_size, rng)
    return tree


def grow_conifer(sp: Species, rng) -> Tree:
    H, W = sp.height, sp.crown_w
    hb = sp.crown_base * H
    tree = Tree()
    r0 = 0.014 * H + 0.1
    ys = np.linspace(0, H, 16)
    trunk = np.stack([rng.normal(size=16) * 0.03, ys, rng.normal(size=16) * 0.03], 1)
    tree.branches.append((trunk, np.linspace(r0, 0.02, 16), 0))
    droop = float(sp.extra.get("droop", 0.4))
    step = float(sp.extra.get("whorl_m", 0.55))
    tp, ta, tn, ts = [], [], [], []
    y = hb
    wi = 0
    while y < H - 0.3:
        rel = (H - y) / (H - hb)
        if sp.extra.get("columnar"):
            # fusiform column: widest at ~40 % of the crown, pointed top, slightly narrowed base
            t = 1.0 - rel
            prof = max(0.05, math.sin(math.pi * (0.18 + 0.82 * t))) ** 0.55 * (1.0 - 0.75 * t ** 3)
            L = 0.5 * W * prof * (0.85 + 0.3 * rng.random())
        else:
            L = 0.5 * W * rel ** 0.92 * (0.85 + 0.3 * rng.random())
        nb = int(5 + rng.integers(0, 3))
        a0 = wi * 2.39996
        for b in range(nb):
            a = a0 + 2 * math.pi * b / nb + rng.normal() * 0.15
            d = np.array([math.cos(a), 0.0, math.sin(a)])
            base = np.array([0.0, y, 0.0])
            el0 = math.radians(float(sp.extra.get("ascend_deg", 18.0 - 10 * droop)))
            p1 = base + d * L * 0.5 + np.array([0, L * 0.5 * math.tan(el0), 0])
            p2 = base + d * L + np.array([0, L * (math.tan(el0) * 0.6 - 0.45 * droop), 0])
            br = _bezier(base, p1, p2, 7)
            tree.branches.append((br, np.linspace(0.06 * rel + 0.02, 0.01, 7), 1))
            nseg = max(2, int(L / (sp.twig_len * 0.55)))
            for k in range(nseg):
                t = (k + 0.5) / nseg
                i = min(5, int(t * 6))
                p = br[i] + (br[i + 1] - br[i]) * (t * 6 - i)
                ax = _unit(br[i + 1] - br[i])
                side = _unit(np.cross([0, 1, 0], ax))
                for sgn in (-1, 1):
                    if rng.random() < 0.85:
                        sax = _unit(ax * 0.7 + side * sgn * 0.7 + np.array([0, -0.25 * droop, 0]))
                        tp.append(p + sax * sp.twig_len * 0.15)
                        ta.append(sax)
                        # sprays face every way (seen edge-on from the side otherwise)
                        tn.append(_unit(np.array([0, 0.6, 0]) + rng.normal(size=3) * 0.8))
                        ts.append(sp.twig_len * (0.75 + 0.5 * rng.random()) * (0.6 + 0.4 * rel))
                tp.append(p)
                ta.append(ax)
                tn.append(_unit(np.array([0, 0.7, 0]) + rng.normal(size=3) * 0.7))
                ts.append(sp.twig_len * (0.9 + 0.3 * rng.random()))
                # hanging / rising secondary shoots fill the whorl volume (spruce: hanging curtains)
                for _ in range(2):
                    hang = _unit(ax * 0.4 + np.array([0, -1.0 if rng.random() < droop else 0.5, 0]) + rng.normal(size=3) * 0.3)
                    tp.append(p + rng.normal(size=3) * 0.08)
                    ta.append(hang)
                    tn.append(_unit(np.cross(hang, side) + rng.normal(size=3) * 0.4))
                    ts.append(sp.twig_len * (0.6 + 0.4 * rng.random()) * (0.5 + 0.5 * rel))
        y += step * (0.85 + 0.3 * rng.random())
        wi += 1
    # leader
    for k in range(6):
        p = np.array([0, H - 0.25 - k * 0.3, 0])
        tp.append(p)
        ta.append(np.array([0, 1.0, 0]))
        tn.append(_unit(np.array([1.0, 0, 0.3]) * (1 if k % 2 else -1)))
        ts.append(sp.twig_len)
    _finish(tree, tp, ta, tn, ts, rng)
    return tree


def grow_umbrella(sp: Species, rng) -> Tree:
    H = sp.height
    tree = Tree()
    r0 = 0.03 * H + 0.12
    fork = np.array([rng.normal() * 0.4, 0.62 * H, rng.normal() * 0.4])
    trunk = _bezier(np.zeros(3), np.array([0.3, 0.3 * H, -0.2]), fork, 10)
    tree.branches.append((trunk, np.linspace(r0, r0 * 0.75, 10), 0))
    att = _envelope_points(sp, rng, max(300, sp.twigs // 5))
    att = att[att[:, 1] > H - 0.30 * H]
    k1 = int(4 + rng.integers(0, 2))
    C1, lab1 = _kmeans(att, k1, rng)
    tp, ta, tn, ts = [], [], [], []
    for j in range(k1):
        mem = att[lab1 == j]
        if len(mem) == 0:
            continue
        tip = np.array([C1[j][0] * 0.75, H - 0.26 * H, C1[j][2] * 0.75])
        b1 = _bezier(fork, fork + (tip - fork) * 0.5 + np.array([0, 0.25 * (tip[1] - fork[1]), 0]), tip, 8)
        tree.branches.append((b1, np.linspace(r0 * 0.6, r0 * 0.25, 8), 1))
        k2 = max(2, min(7, len(mem) // 10))
        C2, lab2 = _kmeans(mem, k2, rng)
        for q in range(k2):
            mem2 = mem[lab2 == q]
            if len(mem2) == 0:
                continue
            tip2 = C2[q] - np.array([0, 0.6, 0])
            b2 = _bezier(tip, (tip + tip2) / 2 + np.array([0, 0.4, 0]), tip2, 6)
            tree.branches.append((b2, np.linspace(r0 * 0.22, 0.03, 6), 2))
            for p in mem2:
                for _ in range(max(1, int(round(sp.twigs / len(att))))):
                    q_ = p + rng.normal(size=3) * np.array([0.5, 0.25, 0.5])
                    tp.append(q_)
                    ta.append(_unit(np.array([0, 1.0, 0]) + rng.normal(size=3) * 0.5))
                    tn.append(_unit(np.array([0, 0.3, 0]) + rng.normal(size=3)))
                    ts.append(sp.twig_len * (0.8 + 0.4 * rng.random()))
    _finish(tree, tp, ta, tn, ts, rng)
    return tree


def grow_palm(sp: Species, rng) -> Tree:
    H = sp.height
    tree = Tree()
    n = 14
    t = np.linspace(0, 1, n)
    bend = 0.9 + 0.5 * rng.random()
    trunk = np.stack([bend * np.sin(t * 1.3) * t, t * (H - 3.4), 0.25 * bend * t * t], 1)
    tree.branches.append((trunk, np.linspace(0.34, 0.22, n), 0))
    top = trunk[-1] + np.array([0, 0.35, 0])
    tree.branches.append((np.asarray([trunk[-1], top + np.array([0, 0.5, 0])]), np.array([0.3, 0.18]), 0))
    tp, ta, tn, ts = [], [], [], []
    nf = 26
    for f in range(nf):
        a = f * 2.39996 + rng.normal() * 0.1
        el = math.radians(55 - 95 * (f / nf) ** 0.9 + rng.normal() * 6)
        L = 4.3 * (0.75 + 0.35 * rng.random()) * (0.65 if f < 3 else 1.0)
        d = np.array([math.cos(a) * math.cos(el), math.sin(el), math.sin(a) * math.cos(el)])
        side = _unit(np.cross([0, 1, 0], d))
        droop = 1.4 * (0.4 + 0.6 * f / nf)
        ks = np.linspace(0, 1, 12)
        rach = top + d[None, :] * (ks[:, None] * L) - np.array([0, 1.0, 0])[None, :] * (droop * ks ** 2)[:, None]
        tree.branches.append((rach, np.linspace(0.07, 0.015, 12), 1))
        for k in range(2, 30):
            u = k / 30
            i = min(10, int(u * 11))
            p = rach[i] + (rach[i + 1] - rach[i]) * (u * 11 - i)
            ax_r = _unit(rach[i + 1] - rach[i])
            for sgn in (-1, 1):
                lf = _unit(ax_r * 0.55 + side * sgn * 0.8 + np.array([0, 0.18, 0]))
                size = sp.twig_len * (1.0 - 0.55 * u) * (0.9 + 0.2 * rng.random())
                tp.append(p + lf * size * 0.02)
                ta.append(lf)
                tn.append(_unit(np.cross(lf, ax_r) * sgn + np.array([0, 0.5, 0])))
                ts.append(size)
    _finish(tree, tp, ta, tn, ts, rng, palm=True)
    return tree


def grow_scrub(sp: Species, rng) -> Tree:
    H = sp.height
    tree = Tree()
    att = _envelope_points(sp, rng, max(300, sp.twigs // 4))
    k = 7
    C, lab = _kmeans(att, k, rng)
    tp, ta, tn, ts = [], [], [], []
    for j in range(k):
        base = np.array([rng.normal() * 0.25, 0.0, rng.normal() * 0.25])
        tip = C[j] * 0.9
        st = _bezier(base, (base + tip) / 2 + np.array([0, 0.25, 0]), tip, 6)
        tree.branches.append((st, np.linspace(0.05, 0.012, 6), 1))
        for p in att[lab == j]:
            for _ in range(max(1, int(round(sp.twigs / len(att))))):
                q_ = p + rng.normal(size=3) * 0.12
                tp.append(q_)
                ta.append(_unit(q_ - tip + np.array([0, 0.3, 0]) + rng.normal(size=3) * 0.5))
                tn.append(_unit(_unit(q_ - np.array([0, H * 0.4, 0])) + rng.normal(size=3) * 0.4))
                ts.append(sp.twig_len * (0.8 + 0.4 * rng.random()))
    _finish(tree, tp, ta, tn, ts, rng)
    return tree


def _finish(tree: Tree, tp, ta, tn, ts, rng, palm: bool = False) -> None:
    P = np.asarray(tp, float)
    P[:, 1] = np.maximum(P[:, 1], 0.05)
    A = _unit(np.asarray(ta, float))
    N = np.asarray(tn, float)
    N = _unit(N - A * np.sum(N * A, axis=1, keepdims=True))     # normal perpendicular to the twig axis
    S = np.asarray(ts, float)
    tree.twigs = np.column_stack([P, A, N, S])
    tree.variant = rng.integers(0, 4, size=len(P))
    tree.tint = 0.82 + 0.3 * rng.random(len(P))


GROW = {"broadleaf": grow_broadleaf, "conifer": grow_conifer, "umbrella": grow_umbrella, "palm": grow_palm, "scrub": grow_scrub}


def grow(sp: Species) -> Tree:
    """Grow the species, scale it so the top of the foliage is exactly sp.height, and size its card
    (sp.card_w / sp.card_h are updated in place: tall 1:2 card for conifers whose crown fits, else square)."""
    rng = np.random.default_rng(seed_of("canopy", sp.key, VERSION))
    tree = GROW[sp.form](sp, rng)
    _, hi = tree_bounds(tree)
    k = sp.height / float(hi[1])
    tree.branches = [(np.asarray(pts) * k, np.asarray(rad) * k, order) for pts, rad, order in tree.branches]
    tree.twigs = tree.twigs.copy()
    tree.twigs[:, 0:3] *= k
    tree.twigs[:, 9] *= k
    lo, hi = tree_bounds(tree)
    half = float(max(abs(lo[0]), abs(hi[0]), abs(lo[2]), abs(hi[2])))
    h_card = math.ceil(sp.height / 0.99 / 0.98 * 2) / 2            # 1 % below ground, ~2 % headroom
    if sp.form == "conifer" and half <= 0.98 * 0.25 * h_card:
        sp.card_h, sp.card_w = h_card, h_card / 2
    else:
        side = max(h_card, math.ceil(2 * half / 0.97 * 2) / 2)
        sp.card_h = sp.card_w = side
    return tree


# =============================================================================================
# 2-D textures (PIL): leaf twig atlas, cluster atlas, bark
# =============================================================================================

def _leaf_outline(shape: str, n: int = 24):
    """Closed outline of one leaf along +y (0 = petiole .. 1 = tip), x = half width (unit length)."""
    t = np.linspace(0, 1, n)
    if shape == "lanceolate":
        w = 0.085 * np.sin(np.pi * t) ** 0.9
        bend = 0.12 * t ** 2
    elif shape == "leaflet":
        w = 0.045 * np.sin(np.pi * t) ** 0.7
        bend = 0.0 * t
    elif shape in ("ovate", "small"):
        w = 0.30 * np.sin(np.pi * t ** 0.75) ** 0.85
        bend = 0.02 * t
    elif shape == "lobed":
        w = 0.24 * np.sin(np.pi * t ** 0.85) * (0.78 + 0.22 * np.cos(2 * np.pi * 3.5 * t))
        bend = 0.0 * t
    else:
        w = 0.25 * np.sin(np.pi * t)
        bend = 0.0 * t
    right = np.stack([w + bend, t], 1)
    left = np.stack([-w + bend, t], 1)[::-1]
    return np.vstack([right, left])


def _palmate_outline(n: int = 120):
    th = np.linspace(0, 2 * np.pi, n, endpoint=False)
    r = 0.30 * (0.62 + 0.38 * np.abs(np.cos(2.5 * (th - np.pi / 2)))) * (0.85 + 0.15 * np.sin(th))
    return np.stack([r * np.cos(th), 0.42 + r * np.sin(th)], 1)


def _rgb_jitter(rgb, rng, amount=1.0):
    import colorsys  # noqa: PLC0415
    h, s, v = colorsys.rgb_to_hsv(*(np.asarray(rgb) / 255.0))
    h = (h + rng.normal() * 0.018 * amount) % 1.0
    s = float(np.clip(s * (1 + rng.normal() * 0.12 * amount), 0, 1))
    v = float(np.clip(v * (1 + rng.normal() * 0.16 * amount), 0, 1))
    return tuple(int(round(c * 255)) for c in colorsys.hsv_to_rgb(h, s, v))


def draw_twig(sp: Species, rng, size: int):
    """One twig sprite (RGBA, `size` px square, twig base at the bottom centre, pointing up)."""
    from PIL import Image, ImageDraw, ImageFilter  # noqa: PLC0415
    S = size * 2
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    dr = ImageDraw.Draw(im)
    scale = S / 1.0                          # 1 unit = sprite size = twig_len metres
    leaf_px = sp.leaf_len / sp.twig_len * scale
    base = np.array([S * 0.5, S * 0.98])
    stem_col = tuple(int(c * 0.55) for c in sp.bark_rgb) + (255,)
    if sp.leaf in ("needles", "tuft"):
        if sp.leaf == "tuft":
            # pine tuft: long needles radiating from the twig tip
            tip = base + np.array([rng.normal() * S * 0.03, -S * 0.42])
            dr.line([tuple(base), tuple(tip)], fill=stem_col, width=max(2, S // 80))
            for k in range(140):
                a = -np.pi / 2 + rng.normal() * 0.75
                L = S * (0.18 + 0.25 * rng.random())
                p0 = tip + np.array([rng.normal() * S * 0.02, rng.normal() * S * 0.03])
                p1 = p0 + L * np.array([math.cos(a), math.sin(a)])
                c = _rgb_jitter(sp.leaf_rgb, rng, 0.8)
                dr.line([tuple(p0), tuple(p1)], fill=c + (255,), width=max(2, S // 220))
        else:
            # spruce/fir shoot: central axis with needles on both sides and two side shoots
            axes = [(base, base + np.array([0, -S * 0.92]))]
            for sgn in (-1, 1):
                o = base + np.array([0, -S * (0.35 + 0.2 * rng.random())])
                axes.append((o, o + np.array([sgn * S * 0.3, -S * 0.42])))
            dark = tuple(int(c * 0.62) for c in sp.leaf_rgb) + (255,)
            for p0, p1 in axes:
                # solid spray silhouette under the needles: a flat shoot reads as foliage mass at card scale
                L = np.linalg.norm(p1 - p0)
                ax = (p1 - p0) / L
                nrm = np.array([-ax[1], ax[0]])
                wmax = S * sp.leaf_len / sp.twig_len * 0.85
                ts_ = np.linspace(0, 1, 16)
                wv = wmax * (1 - 0.45 * ts_) * np.sqrt(np.clip(np.sin(np.pi * np.clip(ts_ * 1.08, 0, 1)), 0, 1) + 0.15)
                outline = [tuple(p0 + ax * t * L + nrm * w) for t, w in zip(ts_, wv)] + \
                          [tuple(p0 + ax * t * L - nrm * w) for t, w in zip(ts_[::-1], wv[::-1])]
                dr.polygon(outline, fill=dark)
                dr.line([tuple(p0), tuple(p1)], fill=stem_col, width=max(2, S // 120))
                for k in range(int(L / (S * 0.012))):
                    q = p0 + ax * (k * S * 0.012)
                    for sgn in (-1, 1):
                        nl = S * sp.leaf_len / sp.twig_len * (0.8 + 0.4 * rng.random()) * (1 - 0.4 * k * S * 0.012 / L)
                        d = _unit(np.append(ax * 0.55 + nrm * sgn * 0.85, 0))[:2]
                        c = _rgb_jitter(sp.leaf_rgb, rng, 0.7)
                        dr.line([tuple(q), tuple(q + d * nl)], fill=c + (255,), width=max(3, S // 150))
    elif sp.leaf == "leaflet":
        out = _leaf_outline("leaflet")
        pts = [(base[0] + x * S * 1.0, base[1] - y * S * 0.96) for x, y in out]
        c = _rgb_jitter(sp.leaf_rgb, rng, 0.6)
        dr.polygon(pts, fill=c + (255,))
        dr.line([tuple(base), (base[0], base[1] - S * 0.96)], fill=tuple(min(255, int(v * 1.25)) for v in c) + (255,), width=max(1, S // 300))
    else:
        tip = base + np.array([rng.normal() * S * 0.05, -S * 0.9])
        mid = (base + tip) / 2 + np.array([rng.normal() * S * 0.06, 0])
        ts = np.linspace(0, 1, 20)[:, None]
        stem = (1 - ts) ** 2 * base + 2 * (1 - ts) * ts * mid + ts ** 2 * tip
        dr.line([tuple(p) for p in stem], fill=stem_col, width=max(2, S // 140))
        nleaf = {"palmate": 5, "ovate": 9, "small": 16, "lobed": 7, "lanceolate": 9}.get(sp.leaf, 8)
        for k in range(nleaf):
            u = 0.15 + 0.85 * (k + 0.5) / nleaf
            i = int(u * 19)
            p = stem[i]
            tang = _unit(stem[min(19, i + 1)] - stem[max(0, i - 1)])
            sgn = 1 if k % 2 else -1
            a = math.atan2(tang[1], tang[0]) + sgn * (0.75 + 0.35 * rng.random())
            if sp.leaf == "lanceolate":
                a = math.atan2(tang[1], tang[0]) + sgn * (0.35 + 0.3 * rng.random()) + 0.6   # drooping gum leaves
            if k == nleaf - 1:
                a = math.atan2(tang[1], tang[0])
            out = _palmate_outline() if sp.leaf == "palmate" else _leaf_outline(sp.leaf)
            L = leaf_px * (0.75 + 0.45 * rng.random())
            ca, sa = math.cos(a + np.pi / 2), math.sin(a + np.pi / 2)
            # outline y runs along the leaf; map (x, y) -> p + y * dir + x * side
            dirv = np.array([math.cos(a), math.sin(a)])
            side = np.array([-dirv[1], dirv[0]])
            pts = [tuple(p + dirv * (y * L) + side * (x * L)) for x, y in out]
            c = _rgb_jitter(sp.leaf_rgb, rng, 1.0)
            dr.polygon(pts, fill=c + (255,))
            dark = tuple(int(v * 0.72) for v in c) + (255,)
            dr.line(pts + [pts[0]], fill=dark, width=max(1, S // 500))
            vein = tuple(min(255, int(v * 1.2)) for v in c) + (255,)
            dr.line([tuple(p), tuple(p + dirv * L * 0.85)], fill=vein, width=max(1, S // 400))
            _ = (ca, sa)
    im = im.filter(ImageFilter.GaussianBlur(0.6))
    return im.resize((size, size), Image.LANCZOS)


def leaf_atlas(sp: Species, path: Path) -> None:
    from PIL import Image  # noqa: PLC0415
    rng = np.random.default_rng(seed_of("leaf", sp.key, VERSION))
    cell = 512
    atlas = Image.new("RGBA", (2 * cell, 2 * cell), (0, 0, 0, 0))
    for v in range(4):
        atlas.alpha_composite(draw_twig(sp, rng, cell), ((v % 2) * cell, (v // 2) * cell))
    # bleed colour into transparent texels so mipmaps do not halo
    arr = np.asarray(atlas).astype(np.float32)
    a = arr[..., 3:4] / 255.0
    mean = (arr[..., :3] * a).sum((0, 1)) / max(1e-6, a.sum())
    arr[..., :3] = arr[..., :3] * a + mean * (1 - a)
    Image.fromarray(arr.astype(np.uint8), "RGBA").save(path, optimize=True)


def cluster_atlas(sp: Species, leaf_png: Path, path: Path) -> None:
    """2 x 2 foliage clusters (each a ~2.4 m clump of twigs), darker towards the core."""
    from PIL import Image  # noqa: PLC0415
    rng = np.random.default_rng(seed_of("cluster", sp.key, VERSION))
    atlas_src = Image.open(leaf_png).convert("RGBA")
    c = atlas_src.size[0] // 2
    sprites = [atlas_src.crop(((v % 2) * c, (v // 2) * c, (v % 2 + 1) * c, (v // 2 + 1) * c)) for v in range(4)]
    cell = 512
    clump_m = 2.4 if sp.form != "scrub" else 1.2
    px = int(cell * sp.twig_len / clump_m)
    out = Image.new("RGBA", (2 * cell, 2 * cell), (0, 0, 0, 0))
    for v in range(4):
        canvas = Image.new("RGBA", (cell, cell), (0, 0, 0, 0))
        n = int(90 * (clump_m / max(0.3, sp.twig_len)) ** 1.2)
        n = max(40, min(220, n))
        depth = rng.random(n)
        order = np.argsort(depth)
        for k in order:
            r = 0.40 * math.sqrt(rng.random())
            a = rng.random() * 2 * math.pi
            x, y = 0.5 + r * math.cos(a), 0.5 + r * math.sin(a) * 0.85
            s = sprites[int(rng.integers(4))].resize((max(8, px), max(8, px)), Image.BILINEAR)
            s = s.rotate(float(rng.uniform(0, 360)), resample=Image.BILINEAR, expand=True)
            shade = 0.55 + 0.45 * depth[k] * (1.0 - 0.5 * max(0.0, y - 0.5))
            arr = np.asarray(s).astype(np.float32)
            arr[..., :3] *= shade
            s = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGBA")
            canvas.alpha_composite(s, (int(x * cell - s.size[0] / 2), int(y * cell - s.size[1] / 2)))
        out.alpha_composite(canvas, ((v % 2) * cell, (v // 2) * cell))
    arr = np.asarray(out).astype(np.float32)
    a = arr[..., 3:4] / 255.0
    mean = (arr[..., :3] * a).sum((0, 1)) / max(1e-6, a.sum())
    arr[..., :3] = arr[..., :3] * a + mean * (1 - a)
    Image.fromarray(arr.astype(np.uint8), "RGBA").save(path, optimize=True)


def _fft_noise(shape, rng, beta=2.0, aniso=(1.0, 1.0)):
    """Periodic (tileable) 1/f^beta noise in [-1, 1]."""
    h, w = shape
    fy = np.fft.fftfreq(h)[:, None] * aniso[0]
    fx = np.fft.fftfreq(w)[None, :] * aniso[1]
    f = np.sqrt(fx ** 2 + fy ** 2)
    f[0, 0] = 1.0
    spec = (rng.normal(size=(h, w)) + 1j * rng.normal(size=(h, w))) / f ** (beta / 2)
    spec[0, 0] = 0
    n = np.real(np.fft.ifft2(spec))
    return n / max(1e-9, np.abs(n).max())


def bark_texture(sp: Species, path: Path) -> None:
    from PIL import Image  # noqa: PLC0415
    rng = np.random.default_rng(seed_of("bark", sp.key, VERSION))
    h, w = 512, 256
    base = np.asarray(sp.bark_rgb, float)
    if sp.bark == "fissured":
        n = _fft_noise((h, w), rng, 2.2, aniso=(0.25, 1.0))
        ridges = np.abs(_fft_noise((h, w), rng, 1.6, aniso=(0.15, 1.0)))
        v = 0.75 + 0.25 * n - 0.45 * (ridges < 0.12)
    elif sp.bark == "smooth":
        v = 0.92 + 0.08 * _fft_noise((h, w), rng, 2.6)
        v -= 0.25 * (np.abs(_fft_noise((h, w), rng, 2.0, aniso=(1.0, 0.3))) < 0.03)
    elif sp.bark == "mottled":
        n = _fft_noise((h, w), rng, 3.0)
        v = np.ones((h, w))
        col = np.repeat(base[None, None, :], h, 0).repeat(w, 1)
        patch_a = np.array([196, 190, 150], float)
        patch_b = np.array([112, 116, 90], float)
        col = np.where((n > 0.25)[..., None], patch_a, col)
        col = np.where((n < -0.3)[..., None], patch_b, col)
        col = col * (0.92 + 0.08 * _fft_noise((h, w), rng, 2.0))[..., None]
        Image.fromarray(np.clip(col, 0, 255).astype(np.uint8), "RGB").save(path, optimize=True)
        return
    elif sp.bark == "pale":
        v = 0.9 + 0.1 * _fft_noise((h, w), rng, 2.4, aniso=(0.2, 1.0))
        v -= 0.2 * (_fft_noise((h, w), rng, 3.0) > 0.45)
    elif sp.bark == "rings":
        yy = np.arange(h)[:, None] / h
        ring = 0.5 + 0.5 * np.cos(2 * np.pi * yy * 18 + 0.8 * _fft_noise((h, w), rng, 2.0))
        v = 0.7 + 0.3 * ring + 0.06 * _fft_noise((h, w), rng, 1.8)
    else:  # stringy
        v = 0.8 + 0.2 * _fft_noise((h, w), rng, 1.8, aniso=(0.1, 1.0))
    col = base[None, None, :] * np.clip(v, 0.2, 1.2)[..., None]
    Image.fromarray(np.clip(col, 0, 255).astype(np.uint8), "RGB").save(path, optimize=True)


# =============================================================================================
# Geometry for render and GLB
# =============================================================================================

def branch_mesh(tree: Tree, max_order: int, segs_by_order=(10, 7, 5, 3)):
    """Tube mesh of the branches up to max_order: P (n,3), N, UV, faces (m,4) quads."""
    P, N, UV, F = [], [], [], []
    base = 0
    for pts, rad, order in tree.branches:
        if order > max_order or len(pts) < 2:
            continue
        segs = segs_by_order[min(order, len(segs_by_order) - 1)]
        pts = np.asarray(pts, float).copy()
        tan = _unit(np.gradient(pts, axis=0))
        if order > 0:
            # bury the open start ring inside the parent so no dark tube interior shows at forks
            pts[0] = pts[0] - tan[0] * 1.5 * float(np.asarray(rad)[0])
        ref = np.array([1.0, 0, 0]) if abs(tan[0][1]) > 0.9 else np.array([0, 1.0, 0])
        u = _unit(np.cross(tan[0], ref))
        U = [u]
        for i in range(1, len(pts)):
            uu = U[-1] - tan[i] * np.dot(U[-1], tan[i])
            U.append(_unit(uu) if np.linalg.norm(uu) > 1e-9 else U[-1])
        U = np.asarray(U)
        V = np.cross(tan, U)
        th = np.linspace(0, 2 * np.pi, segs + 1)
        ring = np.cos(th)[None, :, None] * U[:, None, :] + np.sin(th)[None, :, None] * V[:, None, :]
        Pp = pts[:, None, :] + ring * np.asarray(rad)[:, None, None]
        s = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(pts, axis=0), axis=1))])
        circ = 2 * np.pi * max(0.05, float(np.max(rad)))
        uv = np.stack(np.broadcast_arrays((th / (2 * np.pi) * max(1.0, round(circ / 0.5)))[None, :], (s / 2.0)[:, None]), -1)
        rows, cols = Pp.shape[:2]
        P.append(Pp.reshape(-1, 3))
        N.append(ring.reshape(-1, 3))
        UV.append(uv.reshape(-1, 2))
        r, c = np.meshgrid(np.arange(rows - 1), np.arange(cols - 1), indexing="ij")
        a = (r * cols + c).reshape(-1) + base
        F.append(np.stack([a, a + 1, a + cols + 1, a + cols], 1))
        base += rows * cols
    if not P:
        return np.zeros((0, 3)), np.zeros((0, 3)), np.zeros((0, 2)), np.zeros((0, 4), int)
    return np.vstack(P), np.vstack(N), np.vstack(UV), np.vstack(F)


def twig_quads(tree: Tree):
    """Twig sprite quads: P (4m,3), UV (4m,2) into the 2 x 2 leaf atlas, faces (m,4)."""
    T = tree.twigs
    pos, ax, nrm, size = T[:, 0:3], T[:, 3:6], T[:, 6:9], T[:, 9]
    side = _unit(np.cross(nrm, ax))
    half = 0.5 * size[:, None]
    p0 = pos - side * half
    p1 = pos + side * half
    p2 = pos + side * half + ax * size[:, None]
    p3 = pos - side * half + ax * size[:, None]
    P = np.stack([p0, p1, p2, p3], 1).reshape(-1, 3)
    v = tree.variant
    cu, cv = (v % 2) * 0.5, (v // 2) * 0.5
    # sprite base at the bottom of its cell (v grows downwards in image space)
    uv = np.stack([np.stack([cu, cv + 0.5], 1), np.stack([cu + 0.5, cv + 0.5], 1), np.stack([cu + 0.5, cv], 1), np.stack([cu, cv], 1)], 1)
    F = np.arange(len(P)).reshape(-1, 4)
    return P, uv.reshape(-1, 2), F


# =============================================================================================
# Card renders (Blender, legacy light rig)
# =============================================================================================

def _to_blender(P):
    P = np.asarray(P, float)
    return np.stack([P[:, 0], -P[:, 2], P[:, 1]], 1)


def _bl_mesh(name, P, F, UV=None, mats=None, mat_idx=None):
    b = _bpy()
    me = b.data.meshes.new(name)
    me.from_pydata([tuple(p) for p in _to_blender(P)], [], [tuple(int(i) for i in f) for f in F])
    me.update()
    if UV is not None:
        uvl = me.uv_layers.new(name="UVMap")
        loops = np.asarray(F).reshape(-1)
        uvd = np.asarray(UV, float)[loops].copy()
        uvd[:, 1] = 1.0 - uvd[:, 1]                    # glTF (top-left) -> Blender (bottom-left)
        uvl.data.foreach_set("uv", uvd.reshape(-1).astype(np.float32))
    for m in mats or []:
        me.materials.append(m)
    if mat_idx is not None:
        me.polygons.foreach_set("material_index", np.asarray(mat_idx, np.int32))
    ob = b.data.objects.new(name, me)
    b.context.scene.collection.objects.link(ob)
    return ob


def _bl_leaf_material(name, img_path, sp: Species):
    b = _bpy()
    m = b.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = b.data.images.load(str(img_path))
    tex.interpolation = "Smart"
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = 0.55
    trans = nt.nodes.new("ShaderNodeBsdfTranslucent")
    mix = nt.nodes.new("ShaderNodeMixShader")
    mix.inputs[0].default_value = 0.28
    transp = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix2 = nt.nodes.new("ShaderNodeMixShader")
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(tex.outputs["Color"], trans.inputs["Color"])
    nt.links.new(bsdf.outputs[0], mix.inputs[1])
    nt.links.new(trans.outputs[0], mix.inputs[2])
    nt.links.new(tex.outputs["Alpha"], mix2.inputs[0])
    nt.links.new(transp.outputs[0], mix2.inputs[1])
    nt.links.new(mix.outputs[0], mix2.inputs[2])
    nt.links.new(mix2.outputs[0], out.inputs[0])
    return m


def _bl_bark_material(name, img_path):
    b = _bpy()
    m = b.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = nt.nodes["Principled BSDF"]
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = b.data.images.load(str(img_path))
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = 0.85
    return m


def render_cards(sp: Species, tree: Tree, leaf_png: Path, bark_png: Path, samples: int) -> list[Path]:
    b = _bpy()
    b.ops.wm.read_factory_settings(use_empty=True)
    sc = b.context.scene
    sc.render.engine = "CYCLES"
    try:
        prefs = b.context.preferences.addons["cycles"].preferences
        prefs.compute_device_type = "METAL"
        prefs.get_devices()
        for d in prefs.devices:
            d.use = True
        sc.cycles.device = "GPU"
    except Exception:  # noqa: BLE001
        pass
    sc.cycles.samples = samples
    sc.cycles.max_bounces = 3
    sc.cycles.transparent_max_bounces = 64
    sc.cycles.use_denoising = False
    sc.cycles.seed = 0
    sc.render.film_transparent = True
    sc.render.resolution_x = 512 if sp.card_w < sp.card_h else 1024
    sc.render.resolution_y = 1024
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGBA"
    sc.view_settings.view_transform = "Standard"
    sc.world = b.data.worlds.new("Overcast")
    sc.world.color = (0.82, 0.87, 0.94)
    b.ops.object.light_add(type="SUN", rotation=(0.61, -0.38, -0.18))
    b.context.object.data.energy = 2.4
    b.context.object.data.angle = 0.34
    b.ops.object.camera_add()
    sc.camera = cam = b.context.object
    cam.data.type = "ORTHO"
    cam.data.ortho_scale = sp.card_h
    cam.location = (0, -60, sp.card_h * 0.49)
    cam.rotation_euler = (math.pi / 2, 0, 0)
    cam.data.clip_end = 200
    leaf_m = _bl_leaf_material(f"Leaf_{sp.key}", leaf_png, sp)
    bark_m = _bl_bark_material(f"Bark_{sp.key}", bark_png)
    BP, _, BUV, BF = branch_mesh(tree, 3)
    LP, LUV, LF = twig_quads(tree)
    w = sp.card_w
    # depth along the Blender camera axis (+Y) = -z (glTF)
    edges = [-w * 0.128, w * 0.128]
    lay_b = np.digitize(-BP[BF].mean(axis=1)[:, 2], edges) if len(BF) else np.zeros(0, int)
    lay_l = np.digitize(-LP[LF].mean(axis=1)[:, 2], edges)
    parts = []
    for j in range(3):
        obs = []
        if np.any(lay_b == j):
            obs.append(_bl_mesh(f"bark{j}", BP, BF[lay_b == j], BUV, [bark_m]))
        if np.any(lay_l == j):
            obs.append(_bl_mesh(f"leaf{j}", LP, LF[lay_l == j], LUV, [leaf_m]))
        parts.append(obs)
    CAN.mkdir(parents=True, exist_ok=True)
    outs = []
    for i in range(4):
        for j, obs in enumerate(parts):
            for ob in obs:
                ob.visible_camera = (i == 0) or (i - 1 == j)
        o = CAN / f"{sp.name}{i}.png"
        sc.render.filepath = str(o)
        b.ops.render.render(write_still=True)
        outs.append(o)
    print(f"[canopies] {sp.key}: cards {[p.name for p in outs]} (layers {np.bincount(lay_l, minlength=3).tolist()} twigs)", flush=True)
    return outs


# =============================================================================================
# GLB (via bake-kit.py's writer)
# =============================================================================================

def _bake_kit():
    spec = importlib.util.spec_from_file_location("bake_kit", Path(__file__).with_name("bake-kit.py"))
    mod = importlib.util.module_from_spec(spec)
    sys.modules["bake_kit"] = mod
    spec.loader.exec_module(mod)
    return mod


GLB_MAX_ORDER = {"broadleaf": 2, "conifer": 0, "umbrella": 2, "palm": 1, "scrub": 1}
TREE_LOD0_BUDGET = 12000


def tree_bounds(tree: Tree) -> tuple[np.ndarray, np.ndarray]:
    """Bounds of the render model (branches + twig sprite quads)."""
    BP, _, _, _ = branch_mesh(tree, 3)
    LP, _, _ = twig_quads(tree)
    P = np.vstack([BP, LP]) if len(BP) else LP
    return P.min(axis=0), P.max(axis=0)


def card_fit(sp: Species, tree: Tree) -> dict:
    lo, hi = tree_bounds(tree)
    half = max(abs(lo[0]), abs(hi[0]), abs(lo[2]), abs(hi[2]))
    top = float(hi[1])
    return {"bounds_min": [round(float(v), 2) for v in lo], "bounds_max": [round(float(v), 2) for v in hi],
            "height_m": round(top, 2), "crown_w_m": round(float(max(hi[0] - lo[0], hi[2] - lo[2])), 2),
            "fits": bool(top <= 0.99 * sp.card_h and half <= 0.5 * sp.card_w)}


def write_tree_glb(sp: Species, tree: Tree, bk, leaf_png: Path, cluster_png: Path, bark_png: Path, cards: list[Path]) -> dict:
    lin_leaf = srgb_to_linear(sp.leaf_rgb)
    lin_bark = srgb_to_linear(sp.bark_rgb)
    foliage_extras = {"shadingModel": "TwoSidedFoliage", "subsurfaceColor": [round(float(c), 4) for c in lin_leaf * 0.6],
                      "fallbackColorLinear": [round(float(c), 4) for c in lin_leaf], "species": sp.key}
    mats = {
        f"Bark_{sp.name}": dict(color=(1.0, 1.0, 1.0), rough=0.88, texture=bark_png, extras={"species": sp.key, "barkColor": [round(float(c), 4) for c in lin_bark]}),
        f"Foliage_{sp.name}": dict(color=(1.0, 1.0, 1.0), rough=0.6, texture=leaf_png if sp.form == "palm" else cluster_png,
                                   alpha="MASK", cutoff=0.4, double=True, extras=foliage_extras),
    }
    for i, png in enumerate(cards):
        mats[f"Card_{sp.name}{i}"] = dict(color=(1.0, 1.0, 1.0), rough=0.7, texture=png, alpha="MASK", cutoff=0.4, double=True, extras=foliage_extras)
    bk.MATERIALS.update(mats)
    lods = [bk.Mesh(), bk.Mesh(), bk.Mesh()]
    # LOD0: branches + foliage cluster cards (conifer whorls stay in the cards: hundreds of hidden tubes otherwise)
    P, N, UV, F = branch_mesh(tree, GLB_MAX_ORDER[sp.form], (8, 5, 3, 3))
    if len(F):
        tri = np.concatenate([F[:, [0, 1, 2]], F[:, [0, 2, 3]]])
        lods[0].add(f"Bark_{sp.name}", P, N, UV, tri.reshape(-1))
    rng = np.random.default_rng(seed_of("clusters", sp.key, VERSION))
    T = tree.twigs
    if sp.form == "palm":
        # fronds: the leaflet sprites themselves (a few thousand quads) read far better than clumps
        LP, LUV, LF = twig_quads(tree)
        tri = np.concatenate([LF[:, [0, 2, 1]], LF[:, [0, 3, 2]]])     # winding normal = sprite normal (T[:, 6:9])
        nrm = np.repeat(T[:, 6:9], 4, axis=0)
        lods[0].add(f"Foliage_{sp.name}", LP, nrm, LUV, tri.reshape(-1))
        T = T[:0]
    k = int(np.clip(len(T) / 40, 24, 140)) if len(T) else 0
    C, lab = _kmeans(T[:, :3], k, rng, iters=8) if k else (np.zeros((0, 3)), np.zeros(0, int))
    for j in range(k):
        mem = T[lab == j]
        if len(mem) < 3:
            continue
        ext = np.percentile(np.linalg.norm(mem[:, :3] - C[j], axis=1), 85) + 0.5 * float(np.mean(mem[:, 9]))
        s = float(np.clip(2.0 * ext, 0.6, 6.0))
        v = int(rng.integers(4))
        cu, cv = (v % 2) * 0.5, (v // 2) * 0.5
        uv = [(cu, cv + 0.5), (cu + 0.5, cv + 0.5), (cu + 0.5, cv), (cu, cv)]
        yaw = rng.random() * math.pi
        for plane in range(3):
            if plane < 2:
                a = yaw + plane * math.pi / 2
                ex = np.array([math.cos(a), 0.0, math.sin(a)]) * s / 2
                ey = np.array([0.0, 1.0, 0.0]) * s / 2
            else:
                ex = np.array([math.cos(yaw), 0.0, math.sin(yaw)]) * s / 2
                ey = np.array([-math.sin(yaw), 0.0, math.cos(yaw)]) * s / 2
            c = C[j]
            lods[0].quad(f"Foliage_{sp.name}", c - ex - ey, c + ex - ey, c + ex + ey, c - ex + ey, uv=uv)
    # LOD1 / LOD2: the bake-ground.py card prototypes (Near: layers 1-3, Far: layer 0)
    h, w = sp.card_h, sp.card_w
    for li, layers in ((1, (1, 2, 3)), (2, (0,))):
        for layer in layers:
            depth = {0: 0.0, 1: -0.20, 2: 0.0, 3: 0.2}[layer] * w
            for angle in (0.0, math.pi * 0.5):
                right = np.array([math.cos(angle), 0.0, math.sin(angle)])
                fwd = np.array([-math.sin(angle), 0.0, math.cos(angle)])
                V, Nn, U = [], [], []
                for vv in (0.0, 0.48, 1.0):
                    for uu in (-0.5, 0.0, 0.5):
                        V.append(uu * w * right + (depth * (1.0 - 1.3 * uu * uu)) * fwd + np.array([0, h * (vv - 0.01), 0]))
                        nn = right * uu + fwd * depth / w + np.array([0, 0.77, 0])
                        Nn.append(nn / np.linalg.norm(nn))
                        U.append((uu + 0.5, 1.0 - vv))
                idx = []
                for i in (0, 1, 3, 4):
                    idx.extend(np.array([0, 1, 3, 3, 1, 4]) + i)
                lods[li].add(f"Card_{sp.name}{layer}", np.asarray(V), np.asarray(Nn), np.asarray(U), np.asarray(idx))
    extras = {"kit": f"tree_{sp.key}", "category": "canopy", "species": sp.key, "aliases": list(sp.aliases),
              "height_m": sp.height, "crown_m": sp.crown_w, "card_m": [sp.card_w, sp.card_h], "generator": VERSION}
    info = bk.write_glb(KIT / f"tree_{sp.key}.glb", f"tree_{sp.key}", lods, [], extras, [0.25, 0.06, 0.0])
    return {"tris": [m.tris() for m in lods], "bytes": info["bytes"], "sha256": info["sha256"], "materials": sorted(f"M_{k}" for k in mats)}


# =============================================================================================
# Driver / check
# =============================================================================================

RENDER_INPUTS = ("_envelope_points", "grow_broadleaf", "grow_conifer", "grow_umbrella", "grow_palm", "grow_scrub",
                 "_finish", "grow", "tree_bounds", "_leaf_outline", "_palmate_outline", "_rgb_jitter", "draw_twig",
                 "leaf_atlas", "cluster_atlas", "_fft_noise", "bark_texture", "branch_mesh", "twig_quads", "_to_blender",
                 "_bl_mesh", "_bl_leaf_material", "_bl_bark_material", "render_cards", "_kmeans", "_bezier")


def source_hash(sp: Species) -> str:
    """Species parameters + the source of every function that shapes its textures and cards
    (docstring / driver / GLB-writer edits do not force a re-render)."""
    import inspect  # noqa: PLC0415
    h = hashlib.sha256()
    h.update(VERSION.encode())
    params = {k: v for k, v in asdict(sp).items() if k not in ("card_w", "card_h")}   # cards are derived in grow()
    h.update(json.dumps(params, sort_keys=True, default=str).encode())
    for fn in RENDER_INPUTS:
        h.update(inspect.getsource(globals()[fn]).encode())
    return h.hexdigest()[:16]


def bake_species(keys: list[str], force: bool, samples: int) -> dict:
    CAN.mkdir(parents=True, exist_ok=True)
    idx_path = CAN / "index.json"
    old = {}
    if idx_path.is_file():
        try:
            old = json.loads(idx_path.read_text())["species"]
        except Exception:  # noqa: BLE001
            old = {}
    bk = _bake_kit()
    out = dict(old)
    for sp in SPECIES:
        if keys and sp.key not in keys:
            continue
        sh = source_hash(sp)
        leaf_png, cluster_png, bark_png = CAN / f"{sp.key}_leaf.png", CAN / f"{sp.key}_cluster.png", CAN / f"{sp.key}_bark.png"
        cards = [CAN / f"{sp.name}{i}.png" for i in range(4)]
        tree = grow(sp)
        fresh = (not force and old.get(sp.key, {}).get("source_hash") == sh
                 and all(p.is_file() for p in cards + [leaf_png, cluster_png, bark_png]))
        if not fresh:
            leaf_atlas(sp, leaf_png)
            cluster_atlas(sp, leaf_png, cluster_png)
            bark_texture(sp, bark_png)
            render_cards(sp, tree, leaf_png, bark_png, samples)
        else:
            print(f"[canopies] {sp.key}: up to date ({sh})", flush=True)
        g = write_tree_glb(sp, tree, bk, leaf_png, cluster_png, bark_png, cards)
        fit = card_fit(sp, tree)
        out[sp.key] = {
            "name": sp.name, "label": sp.label, "form": sp.form, "aliases": list(sp.aliases), "where": sp.where,
            "height_m": sp.height, "crown_w_m": sp.crown_w, "crown_base": sp.crown_base,
            "conifer": sp.form == "conifer",
            "card": {"w_m": sp.card_w, "h_m": sp.card_h, "px": [512 if sp.card_w < sp.card_h else 1024, 1024],
                     "files": [f"canopies/{p.name}" for p in cards], "layers": "0 whole tree; 1 near, 2 middle, 3 far"},
            "textures": {"leaf": f"canopies/{leaf_png.name}", "cluster": f"canopies/{cluster_png.name}", "bark": f"canopies/{bark_png.name}"},
            "glb": f"tree_{sp.key}.glb", "tris": g["tris"], "materials": g["materials"],
            "leaf_linear": [round(float(c), 4) for c in srgb_to_linear(sp.leaf_rgb)],
            "bark_linear": [round(float(c), 4) for c in srgb_to_linear(sp.bark_rgb)],
            "subsurface_linear": [round(float(c), 4) for c in srgb_to_linear(sp.leaf_rgb) * 0.6],
            "twigs": int(len(tree.twigs)), "bounds": {"min": fit["bounds_min"], "max": fit["bounds_max"]},
            "measured": {"height_m": fit["height_m"], "crown_w_m": fit["crown_w_m"]}, "card_fits": fit["fits"],
            "lod0_budget": TREE_LOD0_BUDGET, "source_hash": sh,
        }
        print(f"[canopies] {sp.key}: tree_{sp.key}.glb tris {g['tris']}", flush=True)
    doc = {"schema": "stint-canopies/1", "generator": VERSION,
           "convention": {"card_uv": "bake-ground.py prototypes: uv (u + 0.5, 1 - v), y = h * (v - 0.01), u across card_w",
                          "lods": "tree_<key>.glb: LOD0 branches + cluster cards, LOD1 3-layer crossed cards, LOD2 whole-tree card (MSFT_lod)",
                          "materials": "foliage: MASK, doubleSided, emissive 0, extras.shadingModel TwoSidedFoliage"},
           "aliases": dict(sorted(ALIASES.items())),
           "species": dict(sorted(out.items()))}
    idx_path.write_text(json.dumps(doc, indent=1) + "\n")
    return doc


def check() -> int:
    """Every vegetation.species key in circuits/*.json (and bake-ground.py's TREE_KIND keys) must
    resolve to a canopy species, and every species must have its outputs."""
    used: dict[str, list[str]] = {}
    for f in sorted(CIRCUITS.glob("*.json")):
        if f.name == "schema.json":
            continue
        try:
            d = json.loads(f.read_text())
        except Exception as e:  # noqa: BLE001
            print(f"[check] {f.name}: unreadable ({e})")
            continue
        for k in ((d.get("vegetation") or {}).get("species") or {}):
            used.setdefault(k, []).append(f.stem)
    for k in ("fir", "spruce", "conifer", "broadleaf"):
        used.setdefault(k, []).append("bake-ground.py TREE_KIND")
    missing = {k: v for k, v in used.items() if resolve(k) is None}
    outputs = {}
    for sp in SPECIES:
        files = [CAN / f"{sp.name}{i}.png" for i in range(4)] + [KIT / f"tree_{sp.key}.glb", CAN / f"{sp.key}_leaf.png"]
        outputs[sp.key] = all(p.is_file() for p in files)
    foliage_emissive = []
    for sp in SPECIES:
        g = KIT / f"tree_{sp.key}.glb"
        if g.is_file():
            data = g.read_bytes()
            n = int.from_bytes(data[12:16], "little")
            doc = json.loads(data[20:20 + n])
            for m in doc["materials"]:
                if ("Foliage" in m["name"] or "Card" in m["name"]) and any(c > 0 for c in m.get("emissiveFactor", [0, 0, 0])):
                    foliage_emissive.append(m["name"])
    rep = {"used_keys": {k: {"circuits": v, "species": resolve(k)} for k, v in sorted(used.items())},
           "unresolved": missing, "species": [s.key for s in SPECIES], "outputs_present": outputs,
           "foliage_emissive": foliage_emissive,
           "ok": not missing and all(outputs.values()) and not foliage_emissive}
    print(json.dumps(rep, indent=1))
    return 0 if rep["ok"] else 1


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--species", nargs="*", default=[], help="species keys (default: all)")
    ap.add_argument("--legacy-only", action="store_true")
    ap.add_argument("--no-legacy", action="store_true")
    ap.add_argument("--force", action="store_true", help="re-render species cards even if up to date")
    ap.add_argument("--samples", type=int, default=32)
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    if a.check:
        return check()
    if not a.no_legacy:
        bake_legacy()
    if a.legacy_only:
        return 0
    keys = [resolve(k) or k for k in a.species]
    bad = [k for k in keys if k not in SPECIES_BY_KEY]
    if bad:
        print(f"unknown species {bad}; known {sorted(SPECIES_BY_KEY)} (+ aliases)", file=sys.stderr)
        return 2
    bake_species(keys, a.force, a.samples)
    return 0


if __name__ == "__main__":
    sys.exit(main())
