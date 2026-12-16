# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "scipy>=1.14", "shapely>=2.0", "pillow>=11"]
# ///
"""Offline preview renders of a built circuit (no Unreal): numpy z-buffer software rasteriser.

Usage (repository root):
    uv run unreal/Tools/circuit_builder/qa/qa_render.py monaco --out build/track-audit/monaco/preview
    uv run unreal/Tools/circuit_builder/qa/qa_render.py monaco --out DIR --at 1200 --at portier=7.4268,43.7392 --at tunnel=700
    uv run unreal/Tools/circuit_builder/qa/qa_render.py monaco --out DIR --assets build/_snapshot-.../unreal/Assets/monaco
    uv run unreal/Tools/circuit_builder/qa/qa_render.py suzuka --out DIR --film canonical

Writes (PNG):
    overview.png            orthographic top-down view of the whole venue (terrain ortho + flat
                            material colours), with the centerline, 250 m ticks, station 0, the pit
                            lane, declared tunnel spans and the anchors marked;
    <anchor>_oblique.png    eye 25 m behind and 8 m above the centerline, looking forward;
    <anchor>_onboard.png    eye 1.0 m above the centerline, looking forward;
    render.json             what was rendered (anchors, s, cameras, timings).

Anchors (--at, repeatable): [NAME=]VALUE where VALUE is metres along the lap in the same
convention as numeric anchors in circuits/<cid>.json (overrides.Resolver), or LON,LAT. Without
--at three anchors at 15/50/85 % of the lap are used. Inputs are read exactly as qa_geometry.py
reads them (--assets, --film, --ground), so before/after renders compare like for like.
Meshes are flat-shaded with a sun from the circuit profile; catch fences are drawn with a
screen-door pattern so they stay see-through; instances are drawn as simple cones/posts.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import struct
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

HERE = Path(__file__).resolve().parent
TOOLS_DIR = HERE.parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))
from circuit_builder import overrides  # noqa: E402
from circuit_builder.qa import qa_geometry as qg  # noqa: E402

PALETTE: list[tuple[tuple[str, ...], tuple[float, float, float]]] = [
    (("Permanent_Track_Asphalt_Resurfaced",), (0.16, 0.16, 0.17)),
    (("Permanent_Track_Asphalt", "Track_Asphalt", "Permanent_TrackDecks"), (0.24, 0.24, 0.25)),
    (("Permanent_Track_PitLane", "Permanent_Track_EscapeLanes"), (0.30, 0.30, 0.31)),
    (("Permanent_Track_WhiteLines", "Permanent_Track_StartGrid", "Permanent_Track_TrackLimit", "Permanent_Track_LimitLines",
      "Permanent_Track_PaintedLines"), (0.93, 0.93, 0.92)),
    (("Permanent_Track_Drainage",), (0.30, 0.31, 0.33)),
    (("Permanent_Track_Aprons", "Shoulder_"), (0.42, 0.43, 0.40)),
    (("Permanent_Runoff_Gravel",), (0.74, 0.68, 0.55)),
    (("Permanent_Runoff_Grass",), (0.30, 0.48, 0.22)),
    (("Permanent_Runoff_Sadu",), (0.62, 0.20, 0.20)),
    (("Permanent_Runoff_", "Permanent_Track_EscapeRoads"), (0.36, 0.36, 0.37)),
    (("Permanent_Water", "Permanent_Monaco_SwimmingPool"), (0.10, 0.32, 0.50)),
    (("Temporary_Track_Barriers_Armco", "Temporary_Track_Barriers"), (0.78, 0.79, 0.80)),
    (("Temporary_Track_Tecpro",), (0.80, 0.18, 0.16)),
    (("Temporary_Track_CatchFences",), (0.55, 0.57, 0.60)),
    (("Temporary_Track_Sponsors",), (0.20, 0.35, 0.70)),
    (("Temporary_Track_StartLights",), (0.85, 0.10, 0.08)),
    (("Temporary_Track_StartGantry", "Permanent_Overpasses", "Temporary_PedestrianBridges", "Trim"), (0.62, 0.64, 0.67)),
    (("Permanent_Track_PitWall",), (0.82, 0.82, 0.80)),
    (("Temporary_Grandstands",), (0.58, 0.60, 0.62)),
    (("Temporary_Spectators", "Detail_"), (0.70, 0.45, 0.35)),
    (("Temporary_Paddock_Complex", "Permanent_Buildings_Paddock"), (0.85, 0.86, 0.88)),
    (("Permanent_Monaco_TunnelLights",), (1.00, 0.85, 0.55)),
    (("Permanent_Monaco_Tunnel", "Tunnel"), (0.55, 0.54, 0.52)),
    (("Permanent_Buildings_BelleEpoque",), (0.86, 0.78, 0.64)),
    (("Permanent_Buildings_Riviera",), (0.90, 0.72, 0.55)),
    (("Permanent_Buildings_Tower", "Permanent_Buildings_NightTower"), (0.62, 0.68, 0.74)),
    (("Permanent_Buildings_",), (0.80, 0.78, 0.74)),
    (("Permanent_Roofs",), (0.55, 0.40, 0.33)),
    (("Temporary_Cranes",), (0.85, 0.62, 0.15)),
    (("Permanent_Terrain_Ground", "Land_"), (0.36, 0.46, 0.27)),
]
TEXTURED = ("Permanent_Terrain_Ground", "Land_", "Permanent_Roofs")
SCREEN_DOOR = ("CatchFence", "Fence")
SKIP = ("Permanent_Track_EscapeRoads",)
SKY_TOP, SKY_HORIZON = np.array([0.36, 0.55, 0.82]), np.array([0.80, 0.86, 0.92])


def colour_for(name: str, cls: str, mat_colours: dict[str, np.ndarray], material: str, kerbs: tuple) -> np.ndarray:
    if name.startswith("Permanent_Track_Kerbs_A"):
        return np.asarray(kerbs[0])
    if name.startswith("Permanent_Track_Kerbs_B"):
        return np.asarray(kerbs[1])
    for keys, col in PALETTE:
        if name.startswith(keys) or any(k in name for k in keys if not k.endswith("_")):
            return np.asarray(col)
    if material in mat_colours:
        return mat_colours[material]
    return np.array([0.6, 0.6, 0.6])


def glb_material_info(path: Path) -> tuple[dict[str, np.ndarray], Any]:
    """({material: mean sRGB colour}, ortho image (H, W, 3) uint8 or None) from a GLB."""
    from PIL import Image
    data = Path(path).read_bytes()
    jlen = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20:20 + jlen])
    off = 20 + jlen
    blen = struct.unpack_from("<I", data, off)[0]
    buf = memoryview(data)[off + 8:off + 8 + blen]
    images = doc.get("images", [])
    cache: dict[int, Any] = {}

    def image(i: int, size: int | None = 32):
        key = (i, size)
        if key in cache:
            return cache[key]
        im = images[i]
        if "bufferView" not in im:
            cache[key] = None
            return None
        bv = doc["bufferViews"][im["bufferView"]]
        raw = bytes(buf[bv.get("byteOffset", 0):bv.get("byteOffset", 0) + bv["byteLength"]])
        try:
            img = Image.open(io.BytesIO(raw)).convert("RGB")
            if size:
                img = img.resize((size, size))
            cache[key] = np.asarray(img)
        except Exception:  # noqa: BLE001
            cache[key] = None
        return cache[key]

    cols: dict[str, np.ndarray] = {}
    ortho = None
    for m in doc.get("materials", []):
        name = m.get("name", "")
        pb = m.get("pbrMetallicRoughness", {})
        f = np.asarray(pb.get("baseColorFactor", [1, 1, 1, 1])[:3], dtype=np.float64)
        tex = pb.get("baseColorTexture")
        c = f
        if tex is not None:
            src = doc["textures"][tex["index"]].get("source")
            if src is not None:
                img = image(src)
                if img is not None:
                    c = f * img.reshape(-1, 3).mean(0) / 255.0
                if "Ortho" in name and ortho is None:
                    ortho = image(src, None)
        cols[name] = np.clip(c, 0, 1)
        cols[name.removeprefix("M_")] = cols[name]
    return cols, ortho


def sun_vector(cid: str) -> np.ndarray:
    try:
        prof = overrides.profile(cid)
        pitch, yaw = math.radians(float(prof.get("sun_pitch", -42))), math.radians(float(prof.get("sun_yaw", -48)))
    except Exception:  # noqa: BLE001
        pitch, yaw = math.radians(-42), math.radians(-48)
    travel = np.array([math.cos(pitch) * math.cos(yaw), math.sin(pitch), math.cos(pitch) * math.sin(yaw)])  # GLB x, y(up), z(south)
    v = -travel
    return v / np.linalg.norm(v)


class Scene:
    """World-space triangles with per-triangle colours (or ortho texture coordinates)."""

    def __init__(self):
        self.V: list[np.ndarray] = []
        self.T: list[np.ndarray] = []
        self.C: list[np.ndarray] = []
        self.door: list[np.ndarray] = []
        self.tex: list[np.ndarray] = []   # per-tri bool: sample the ortho
        self.lam: list[np.ndarray] = []   # per-tri Lambert factor
        self.n = 0

    def add(self, V, T, colour, sun, door=False, textured=False):
        if len(T) == 0:
            return
        V = np.asarray(V, dtype=np.float64)
        T = np.asarray(T, dtype=np.int64)
        a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
        nrm = np.cross(b - a, c - a)
        ln = np.linalg.norm(nrm, axis=1)
        ok = ln > 1e-12
        nrm = nrm[ok] / ln[ok, None]
        T = T[ok]
        lam = 0.42 + 0.58 * np.abs(nrm @ sun)
        col = np.asarray(colour, dtype=np.float64)
        C = (col[None, :] if col.ndim == 1 else col[ok]) * lam[:, None]
        self.V.append(V)
        self.T.append(T + self.n)
        self.C.append(np.clip(C, 0, 1))
        self.door.append(np.full(len(T), door))
        self.tex.append(np.full(len(T), textured))
        self.lam.append(lam)
        self.n += len(V)

    def arrays(self):
        return (np.vstack(self.V), np.vstack(self.T), np.vstack(self.C), np.concatenate(self.door), np.concatenate(self.tex),
                np.concatenate(self.lam))


def cone(base: np.ndarray, h: float, r: float, segs: int = 6) -> tuple[np.ndarray, np.ndarray]:
    ang = np.linspace(0, 2 * np.pi, segs, endpoint=False)
    ring = base[None, :] + np.c_[np.cos(ang) * r, np.zeros(segs), np.sin(ang) * r]
    V = np.vstack([ring, base + [0, h, 0]])
    T = np.array([[i, (i + 1) % segs, segs] for i in range(segs)])
    return V, T


def build_scene(ctx: qg.Ctx, instances: bool = True) -> tuple[Scene, Any, Any]:
    cid = ctx.cid
    sun = sun_vector(cid)
    try:
        prof = overrides.profile(cid)
        kerbs = (tuple(overrides.linear_to_srgb(prof["kerb_a"])), tuple(overrides.linear_to_srgb(prof["kerb_b"])))
    except Exception:  # noqa: BLE001
        kerbs = ((0.82, 0.12, 0.14), (0.95, 0.94, 0.90))
    mat_cols: dict[str, np.ndarray] = {}
    ortho = None
    venue = qg.ASSETS / cid / f"{ctx.stem}Venue.glb" if ctx.inp.mode == "film" else ctx.inp.venue[0]
    if Path(venue).is_file():
        mat_cols, ortho = glb_material_info(venue)
    film = ctx.inp.mode == "film"
    # affine xz -> uv of the venue ortho (fitted on the venue terrain), used for every ground mesh
    affine = None
    if ortho is not None and Path(venue).is_file():
        tm = qg.read_glb(venue, want=lambda n: n == "Permanent_Terrain_Ground", uv=True).get("Permanent_Terrain_Ground")
        if tm and tm[0].uv is not None:
            P, UV = tm[0].V, tm[0].uv
            A = np.c_[P[:, 0], P[:, 2], np.ones(len(P))]
            affine, *_ = np.linalg.lstsq(A, UV, rcond=None)
    sc = Scene()
    for _, name, prims in ctx.venue_meshes():
        cls = qg.layer_class(name, ctx.protos)
        if cls == "prototype" or name.startswith(SKIP):
            continue
        if film and qg.hidden_in_cinema(name, ctx.mesh_names, ctx.stem):
            continue
        for p in prims:
            col = colour_for(name, cls, mat_cols, p.material, kerbs)
            textured = affine is not None and name.startswith(TEXTURED)
            sc.add(p.V, p.T, col, sun, door=any(t in name for t in SCREEN_DOOR), textured=textured)
    if instances and ctx.inp.instances and ctx.inp.instances.is_file():
        data = json.loads(ctx.inp.instances.read_text())
        for key, rows in data.items():
            if not rows:
                continue
            R = np.asarray(rows, dtype=np.float64)
            Vs, Ts, off = [], [], 0
            for x, y, z, _yaw, s in R[:, :5]:
                if key in ("Lamp", "Floodlight"):
                    h, r, colr = (15.0 if key == "Floodlight" else 8.0) * max(s, 0.5), 0.25, (0.45, 0.46, 0.48)
                elif key == "Palm":
                    h, r, colr = 10.0 * s, 2.2 * s, (0.30, 0.45, 0.20)
                else:
                    h, r, colr = 8.0 * s, 2.8 * s, (0.20, 0.36, 0.16)
                V, T = cone(np.array([x, y, z]), h, r)
                Vs.append(V)
                Ts.append(T + off)
                off += len(V)
            sc.add(np.vstack(Vs), np.vstack(Ts), colr, sun)
    return sc, ortho, affine


class Raster:
    def __init__(self, W: int, H: int):
        self.W, self.H = W, H
        self.z = np.full(W * H, np.inf)
        self.rgb = np.zeros((W * H, 3))
        self.hit = np.zeros(W * H, bool)

    def draw(self, sx, sy, iw, zlin, T, C, door, tex, uvw=None, ortho=None, lam=None, max_batch: int = 3_000_000):
        """sx, sy: screen coords per vertex; iw: 1/w per vertex (1 for ortho); zlin: depth per vertex
        (used when iw is constant); uvw: per-vertex (u/w, v/w) for textured triangles."""
        W, H = self.W, self.H
        a, b, c = T[:, 0], T[:, 1], T[:, 2]
        xs = np.stack([sx[a], sx[b], sx[c]], 1)
        ys = np.stack([sy[a], sy[b], sy[c]], 1)
        x0 = np.clip(np.floor(xs.min(1)), 0, W - 1).astype(np.int64)
        x1 = np.clip(np.ceil(xs.max(1)), 0, W - 1).astype(np.int64)
        y0 = np.clip(np.floor(ys.min(1)), 0, H - 1).astype(np.int64)
        y1 = np.clip(np.ceil(ys.max(1)), 0, H - 1).astype(np.int64)
        vis = (xs.max(1) >= 0) & (xs.min(1) <= W) & (ys.max(1) >= 0) & (ys.min(1) <= H)
        d = (ys[:, 1] - ys[:, 2]) * (xs[:, 0] - xs[:, 2]) + (xs[:, 2] - xs[:, 1]) * (ys[:, 0] - ys[:, 2])
        vis &= np.abs(d) > 1e-12
        ortho_depth = bool(np.all(iw == 1))
        size = np.maximum(x1 - x0, y1 - y0) + 1
        k_all = np.where(vis, 2 ** np.ceil(np.log2(np.maximum(size, 1))).astype(np.int64), 0)
        for k in np.unique(k_all[k_all > 0]):
            sel = np.flatnonzero(k_all == k)
            oy, ox = np.divmod(np.arange(k * k), k)
            chunk = max(1, max_batch // (k * k))
            for c0 in range(0, len(sel), chunk):
                s = sel[c0:c0 + chunk]
                px = x0[s, None] + ox[None, :]
                py = y0[s, None] + oy[None, :]
                inb = (px <= x1[s, None]) & (py <= y1[s, None])
                fx, fy = px + 0.5, py + 0.5
                X, Y, dd = xs[s], ys[s], d[s, None]
                l0 = ((Y[:, 1, None] - Y[:, 2, None]) * (fx - X[:, 2, None]) + (X[:, 2, None] - X[:, 1, None]) * (fy - Y[:, 2, None])) / dd
                l1 = ((Y[:, 2, None] - Y[:, 0, None]) * (fx - X[:, 2, None]) + (X[:, 0, None] - X[:, 2, None]) * (fy - Y[:, 2, None])) / dd
                l2 = 1 - l0 - l1
                inside = inb & (l0 >= -1e-6) & (l1 >= -1e-6) & (l2 >= -1e-6)
                dm = door[s, None] & (((px + py) % 3) != 0)
                inside &= ~dm
                if not inside.any():
                    continue
                ti, pj = np.nonzero(inside)
                L0, L1, L2 = l0[ti, pj], l1[ti, pj], l2[ti, pj]
                tri = s[ti]
                ia, ib, ic = a[tri], b[tri], c[tri]
                w = L0 * iw[ia] + L1 * iw[ib] + L2 * iw[ic]
                depth = (L0 * zlin[ia] + L1 * zlin[ib] + L2 * zlin[ic]) if ortho_depth else 1.0 / np.maximum(w, 1e-12)
                pix = py[ti, pj] * W + px[ti, pj]
                order = np.lexsort((depth, pix))
                pix, depth, tri = pix[order], depth[order], tri[order]
                L0, L1, L2, w = L0[order], L1[order], L2[order], w[order]
                first = np.r_[True, pix[1:] != pix[:-1]]
                pix, depth, tri = pix[first], depth[first], tri[first]
                L0, L1, L2, w = L0[first], L1[first], L2[first], w[first]
                nearer = depth < self.z[pix]
                if not nearer.any():
                    continue
                pix, depth, tri = pix[nearer], depth[nearer], tri[nearer]
                L0, L1, L2, w = L0[nearer], L1[nearer], L2[nearer], w[nearer]
                col = C[tri].copy()
                if ortho is not None and uvw is not None:
                    tt = tex[tri]
                    if tt.any():
                        ia, ib, ic = a[tri[tt]], b[tri[tt]], c[tri[tt]]
                        uv = (L0[tt, None] * uvw[ia] + L1[tt, None] * uvw[ib] + L2[tt, None] * uvw[ic]) / w[tt, None]
                        h_, w_ = ortho.shape[:2]
                        u = np.clip((uv[:, 0] * w_).astype(np.int64), 0, w_ - 1)
                        v = np.clip((uv[:, 1] * h_).astype(np.int64), 0, h_ - 1)
                        shade = lam[tri[tt], None] if lam is not None else 1.0
                        col[tt] = ortho[v, u] / 255.0 * (0.55 + 0.45 * shade)
                self.z[pix] = depth
                self.rgb[pix] = col
                self.hit[pix] = True


def render_ortho(sc_arrays, ortho, affine, bounds, px_per_m: float, max_px: int = 2400):
    V, T, C, door, tex, lam = sc_arrays
    xmin, zmin, xmax, zmax = bounds
    scale = min(px_per_m, max_px / max(xmax - xmin, zmax - zmin))
    W = int(math.ceil((xmax - xmin) * scale))
    H = int(math.ceil((zmax - zmin) * scale))
    sx = (V[:, 0] - xmin) * scale
    sy = (V[:, 2] - zmin) * scale    # +Z south is down in the image (north up)
    z = -V[:, 1]                      # nearest = highest
    r = Raster(W, H)
    uvw = None
    if affine is not None:
        uvw = np.c_[V[:, 0], V[:, 2], np.ones(len(V))] @ affine
    r.draw(sx, sy, np.ones(len(V)), z, T, C, door, tex, uvw, ortho, lam)
    img = np.where(r.hit[:, None], r.rgb, np.array([0.12, 0.13, 0.15])).reshape(H, W, 3)
    return img, scale


def look_at(eye: np.ndarray, target: np.ndarray) -> np.ndarray:
    f = target - eye
    f /= np.linalg.norm(f)
    r = np.cross(f, [0.0, 1.0, 0.0])
    if np.linalg.norm(r) < 1e-6:
        r = np.array([1.0, 0, 0])
    r /= np.linalg.norm(r)
    u = np.cross(r, f)
    return np.stack([r, u, f])  # rows: right, up, forward


def render_persp(sc_arrays, ortho, affine, eye, target, W=1280, H=720, fov=70.0, near=0.25, far=4000.0):
    V, T, C, door, tex, lam = sc_arrays
    R = look_at(np.asarray(eye, float), np.asarray(target, float))
    P = (V - eye) @ R.T   # x right, y up, z forward
    uvw_world = np.c_[V[:, 0], V[:, 2], np.ones(len(V))] @ affine if affine is not None else np.zeros((len(V), 2))
    za, zb, zc = P[T[:, 0], 2], P[T[:, 1], 2], P[T[:, 2], 2]
    nin = (za > near).astype(int) + (zb > near) + (zc > near)
    far_ok = np.minimum(np.minimum(za, zb), zc) < far
    keep = (nin == 3) & far_ok
    Tk, Ck, Dk, Xk, Lk = T[keep], C[keep], door[keep], tex[keep], lam[keep]
    # near-plane clipping for straddling triangles
    newV, newUV, newT, newC, newD, newX, newL = [], [], [], [], [], [], []
    base = len(P)
    for cnt in (1, 2):
        sel = np.flatnonzero((nin == cnt) & far_ok)
        if not len(sel):
            continue
        tri = T[sel]
        zz = P[tri, 2]
        inside = zz > near
        # rotate each triangle so that vertex 0 is the odd one out
        odd = np.argmax(inside if cnt == 1 else ~inside, axis=1)
        idx = np.stack([odd, (odd + 1) % 3, (odd + 2) % 3], 1)
        tri = np.take_along_axis(tri, idx, 1)
        A, B, Cc = P[tri[:, 0]], P[tri[:, 1]], P[tri[:, 2]]
        uA, uB, uC = uvw_world[tri[:, 0]], uvw_world[tri[:, 1]], uvw_world[tri[:, 2]]
        tAB = ((near - A[:, 2]) / (B[:, 2] - A[:, 2]))[:, None]
        tAC = ((near - A[:, 2]) / (Cc[:, 2] - A[:, 2]))[:, None]
        AB, AC = A + (B - A) * tAB, A + (Cc - A) * tAC
        uAB, uAC = uA + (uB - uA) * tAB, uA + (uC - uA) * tAC
        m = len(sel)
        if cnt == 1:   # A inside: triangle A, AB, AC
            verts = np.stack([A, AB, AC], 1).reshape(-1, 3)
            uvs = np.stack([uA, uAB, uAC], 1).reshape(-1, 2)
            tris = base + np.arange(m * 3).reshape(m, 3)
            reps = 1
        else:          # A outside: quad AB, B, C, AC -> two triangles
            verts = np.stack([AB, B, Cc, AC], 1).reshape(-1, 3)
            uvs = np.stack([uAB, uB, uC, uAC], 1).reshape(-1, 2)
            q = base + np.arange(m * 4).reshape(m, 4)
            tris = np.vstack([q[:, [0, 1, 2]], q[:, [0, 2, 3]]])
            reps = 2
        newV.append(verts)
        newUV.append(uvs)
        newT.append(tris)
        newC.append(np.tile(C[sel], (reps, 1)))
        newD.append(np.tile(door[sel], reps))
        newX.append(np.tile(tex[sel], reps))
        newL.append(np.tile(lam[sel], reps))
        base += len(verts)
    if newV:
        P = np.vstack([P] + newV)
        uvw_world = np.vstack([uvw_world] + newUV)
        Tk = np.vstack([Tk] + newT)
        Ck = np.vstack([Ck] + newC)
        Dk = np.concatenate([Dk] + newD)
        Xk = np.concatenate([Xk] + newX)
        Lk = np.concatenate([Lk] + newL)
    f = 0.5 * W / math.tan(math.radians(fov) / 2)
    zsafe = np.maximum(P[:, 2], 1e-6)
    sx = W * 0.5 + f * P[:, 0] / zsafe
    sy = H * 0.5 - f * P[:, 1] / zsafe
    iw = 1.0 / zsafe
    r = Raster(W, H)
    r.draw(sx, sy, iw, P[:, 2], Tk, Ck, Dk, Xk, uvw_world * iw[:, None], ortho, Lk)
    rows = np.repeat(np.linspace(0, 1, H)[:, None], W, 1).ravel()
    sky = SKY_TOP[None, :] * (1 - rows[:, None]) + SKY_HORIZON[None, :] * rows[:, None]
    fog = 1 - np.exp(-np.where(r.hit, r.z, 0) / 1800.0)
    col = r.rgb * (1 - fog[:, None]) + SKY_HORIZON[None, :] * fog[:, None]
    img = np.where(r.hit[:, None], col, sky).reshape(H, W, 3)
    return img


def to_png(img: np.ndarray, path: Path):
    from PIL import Image
    Image.fromarray((np.clip(img, 0, 1) * 255 + 0.5).astype(np.uint8), "RGB").save(path, optimize=True)


def parse_anchor(spec: str, k: int) -> tuple[str, Any]:
    name, sep, val = spec.partition("=")
    if not sep:
        name, val = None, spec
    if "," in val:
        lon, lat = (float(v) for v in val.split(",")[:2])
        return name or f"a{k}_{lon:.5f}_{lat:.5f}", {"ll": [lon, lat]}
    return name or f"s{float(val):05.0f}", float(val)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("circuit")
    ap.add_argument("--out", required=True)
    ap.add_argument("--at", action="append", default=[], metavar="[NAME=]S|LON,LAT")
    ap.add_argument("--look", action="append", default=[], metavar="NAME=S:LON,LAT",
                    help="extra view: eye 8 m above the road at lap position S (metres or LON,LAT), looking at the "
                         "ground point LON,LAT (e.g. a skyline seen back across a park); writes <NAME>_look.png")
    ap.add_argument("--assets")
    ap.add_argument("--film")
    ap.add_argument("--ground")
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--height", type=int, default=720)
    ap.add_argument("--overview-px", type=int, default=2400, help="max overview size in pixels")
    ap.add_argument("--no-instances", action="store_true")
    ap.add_argument("--no-overview", action="store_true")
    args = ap.parse_args(argv)
    t0 = time.perf_counter()
    cid = args.circuit
    inp = qg.resolve_inputs(cid, Path(args.assets) if args.assets else None, args.film, Path(args.ground) if args.ground else None)
    ctx = qg.Ctx(inp)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    sc, ortho, affine = build_scene(ctx, instances=not args.no_instances)
    arrays = sc.arrays()
    road = ctx.road
    specs = args.at or [str(round(road.lap * f, 1)) for f in (0.15, 0.5, 0.85)]
    anchors = []
    for k, spec in enumerate(specs):
        name, anchor = parse_anchor(spec, k)
        s = ctx.resolve_anchor(anchor) if ctx.resolver is not None else (float(anchor) if not isinstance(anchor, dict) else None)
        if s is None:
            why = ctx.warnings[-1] if getattr(ctx, "warnings", None) else ""
            print(f"[qa_render] cannot resolve anchor {spec}: {why}", file=sys.stderr)
            continue
        anchors.append((name, s))
    info: dict[str, Any] = {"circuit": cid, "mode": inp.mode, "inputs": {"road": str(inp.road), "venue": [str(v) for v in inp.venue]},
                            "triangles": int(len(arrays[1])), "views": []}

    def pose(s: float):
        st = s % road.lap
        i = int(np.searchsorted(road.s, st, side="right") - 1)
        j = (i + 1) % road.n
        s1 = road.s[j] if j else road.lap
        u = (st - road.s[i]) / max(1e-9, s1 - road.s[i])
        p = road.C[i] * (1 - u) + road.C[j] * u
        ahead = s + 6.0
        i2 = int(np.searchsorted(road.s, ahead % road.lap, side="right") - 1)
        f = road.C[(i2 + 1) % road.n] - road.C[i2]
        f[1] = 0.0
        f /= max(1e-9, np.linalg.norm(f))
        return p, f

    def road_point(s: float) -> np.ndarray:
        return pose(s)[0]

    tun = ctx.tunnel_mask if getattr(ctx, "tunnel_mask", None) is not None else np.zeros(road.n, bool)

    def oblique_eye(s: float) -> np.ndarray:
        """25 m back ALONG THE ROAD (not along the straight-line heading: on a corner that lands inside the
        buildings on the outside) and 8 m up; inside a declared tunnel the eye is capped at road + 4.5 m."""
        q = road_point(s - 25.0)
        st = int(np.searchsorted(road.s, (s - 25.0) % road.lap, side="right") - 1) % road.n
        up = 4.5 if (tun[st] or tun[int(np.searchsorted(road.s, s % road.lap, side="right") - 1) % road.n]) else 8.0
        return q + np.array([0, up, 0])

    for name, s in anchors:
        p, f = pose(s)
        ahead = road_point(s + 40.0)
        eye = oblique_eye(s)
        img = render_persp(arrays, ortho, affine, eye, ahead + np.array([0, 1.0, 0]), args.width, args.height, fov=65.0)
        to_png(img, out / f"{name}_oblique.png")
        eye2 = p + np.array([0, 1.0, 0])
        tgt2 = road_point(s + 30.0) + np.array([0, 0.9, 0])
        img = render_persp(arrays, ortho, affine, eye2, tgt2, args.width, args.height, fov=80.0, near=0.2)
        to_png(img, out / f"{name}_onboard.png")
        info["views"].append({"anchor": name, "s_m": round(s, 1), "oblique_eye": eye.round(2).tolist(),
                              "onboard_eye": eye2.round(2).tolist(), "files": [f"{name}_oblique.png", f"{name}_onboard.png"]})
        print(f"[qa_render] {cid} {name} s={s:.1f} m", file=sys.stderr)
    for k, spec in enumerate(args.look):
        name, sep, val = spec.partition("=")
        at, sep2, tgt = val.partition(":")
        if not sep or not sep2 or "," not in tgt:
            print(f"[qa_render] --look wants NAME=S:LON,LAT, got {spec}", file=sys.stderr)
            continue
        _n, anchor = parse_anchor(at, k)
        s = ctx.resolve_anchor(anchor) if ctx.resolver is not None else (float(anchor) if not isinstance(anchor, dict) else None)
        if s is None or ctx.frame is None:
            print(f"[qa_render] cannot resolve --look {spec}", file=sys.stderr)
            continue
        lon, lat = (float(v) for v in tgt.split(",")[:2])
        tx, tz = ctx.frame.lonlat_to_xz(lon, lat)
        p, _f = pose(s)
        eye = p + np.array([0, 8.0, 0])
        target = np.array([float(tx), float(p[1]) + 8.0, float(tz)])
        img = render_persp(arrays, ortho, affine, eye, target, args.width, args.height, fov=65.0)
        to_png(img, out / f"{name}_look.png")
        info["views"].append({"look": name, "s_m": round(s, 1), "eye": eye.round(2).tolist(), "target_ll": [lon, lat],
                              "files": [f"{name}_look.png"]})
        print(f"[qa_render] {cid} look {name} s={s:.1f} m -> {lon},{lat}", file=sys.stderr)
    if not args.no_overview:
        V = arrays[0]
        cx, cz = road.C[:, 0], road.C[:, 2]
        pad = 150.0
        bounds = (cx.min() - pad, cz.min() - pad, cx.max() + pad, cz.max() + pad)
        img, scale = render_ortho(arrays, ortho, affine, bounds, px_per_m=2.0, max_px=args.overview_px)
        from PIL import Image, ImageDraw
        im = Image.fromarray((np.clip(img, 0, 1) * 255 + 0.5).astype(np.uint8), "RGB")
        dr = ImageDraw.Draw(im)
        xy = lambda x, z: ((x - bounds[0]) * scale, (z - bounds[1]) * scale)  # noqa: E731
        pts = [xy(x, z) for x, z in zip(cx, cz)]
        dr.line(pts + pts[:1], fill=(255, 255, 255), width=1)
        for a, b in ctx.declared_tunnels:
            m = ctx._mask([(a, b)], 0.0)
            for i in np.flatnonzero(m):
                dr.ellipse([xy(cx[i], cz[i])[0] - 2, xy(cx[i], cz[i])[1] - 2, xy(cx[i], cz[i])[0] + 2, xy(cx[i], cz[i])[1] + 2], fill=(255, 150, 0))
        if ctx.pit is not None:
            pp = [xy(x, z) for x, z in ctx.pit[:, [0, 2]]]
            dr.line(pp, fill=(0, 230, 255), width=2)
        for sm in np.arange(0, road.lap, 250.0):
            q = xy(*road_point(sm)[[0, 2]])
            dr.ellipse([q[0] - 3, q[1] - 3, q[0] + 3, q[1] + 3], outline=(255, 255, 0))
            dr.text((q[0] + 5, q[1] - 5), f"{sm:.0f}", fill=(255, 255, 0))
        q = xy(cx[0], cz[0])
        dr.rectangle([q[0] - 5, q[1] - 5, q[0] + 5, q[1] + 5], outline=(255, 0, 0), width=2)
        dr.text((q[0] + 7, q[1] + 3), "station 0", fill=(255, 60, 60))
        for name, s in anchors:
            q = xy(*road_point(s)[[0, 2]])
            dr.ellipse([q[0] - 6, q[1] - 6, q[0] + 6, q[1] + 6], outline=(255, 0, 255), width=2)
            dr.text((q[0] + 8, q[1] + 6), name, fill=(255, 0, 255))
        im.save(out / "overview.png", optimize=True)
        info["overview"] = {"file": "overview.png", "bounds_xz": [round(float(v), 1) for v in bounds], "px_per_m": round(scale, 3)}
    info["seconds"] = round(time.perf_counter() - t0, 1)
    (out / "render.json").write_text(json.dumps(info, indent=1))
    print(f"[qa_render] {cid}: {len(anchors)} anchors, {info['triangles']} triangles, {info['seconds']} s -> {out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
