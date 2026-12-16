"""Generic landmark forms placed from circuits/<cid>.json ``landmarks[]`` (W1-ENV).

Every landmark is a generic architectural form with no logos, lettering or brand names. Entries
give ``kind``, ``ll`` (centre / base point), optional ``height_m``, ``radius_m``, ``width_m``,
``yaw_deg`` ('track' = aligned with the track tangent at the nearest station, else degrees in the
MeshBuf.add_box convention: local +Z -> (sin yaw, 0, cos yaw)), ``kit`` and free-form ``params``.

When ``kit`` names an existing unreal/Assets/_shared/kit/<kit>.glb (kit.py), the kit mesh is placed
(scaled to height_m when given, or params.scale) instead of the procedural form.

KINDS AND PARAMS (all optional unless noted)
    ferris_wheel       radius_m 24, height_m (hub + radius); params hub_height_m, spokes 24,
                       cabins (spokes/2), leg_spread_m 12.
    observation_tower  height_m 77, radius_m 2.6; params top_radius_m 1.6, deck_height_m 68,
                       deck_top_m 72, deck_radius_m 12.5, accent_ribs true.
    sphere             radius_m 54; params center_height_m 42, led true (glowing shell).
    geodesic_sphere    radius_m 38; params center_height_m (0.75 r), rings 9.
    gridshell_canopy   params canopy_center_height_m 14.5, canopy_size_m [w, h, l],
                       side_blocks_offset_m 24, side_block_size_m [w, h, l] (hotel blocks).
    flame_towers       params towers [{ll, height_m}], radius_base_m 16, radius_top_m 2.5,
                       lean_east_m 12, base_offset_m 0 (towers stand on their own ground sample).
    tower              height_m 60, width_m 24; params depth_m, shape box|cylinder, material
                       glass|steel|concrete|accent.
    skyline_cluster    params towers [{ll, height_m, width_m, depth_m}] or count 8, radius_m 120,
                       height_range [40, 120], width_range [18, 34].
    stadium_bowl       radius_m 110 (x), params radius_z_m (0.78 rx), height_m 32, roof true.
    membrane_canopy    width_m 40, height_m 14; params length_m, sag_m 2.0, masts true.
    podium_bridge      params clearance_m 6.5, span_m (track width + 14), width_m 8, depth_m 2.2.
    sculpture          height_m 12, width_m 6; params form arch|tower|ring (default arch).
    grandstand_wing    params span_m 160, width_m 40, clearance_m 22, thickness_m 2.5.
    generic_mesh       needs kit; fallback: box width_m x height_m.

Meshes: Permanent_<Cid>_Landmark_{Steel,Accent,Glass,Concrete,Membrane} (Cid = cid.title(), the
legacy Steel/Accent names are kept) plus Permanent_<Cid>_Landmark_Kit_<material> for kit meshes.
"""
from __future__ import annotations

import math
import sys
import zlib
from typing import Any

import numpy as np
from scipy.spatial import cKDTree

from . import kit as kitmod
from .environment import MeshBuf

KINDS = (
    "ferris_wheel", "observation_tower", "sphere", "geodesic_sphere", "gridshell_canopy", "flame_towers",
    "tower", "skyline_cluster", "stadium_bowl", "membrane_canopy", "podium_bridge", "sculpture",
    "grandstand_wing", "generic_mesh",
)

# Buffer category -> (mesh suffix, venue material)
_CATEGORIES = {
    "steel": ("Steel", "Steel"),
    "accent": ("Accent", "FloodlightLED"),
    "glass": ("Glass", "GlassDark"),
    "concrete": ("Concrete", "Concrete"),
    "membrane": ("Membrane", "StadiumRoof"),
}


def _unit(*key: Any) -> float:
    return (zlib.crc32("|".join(str(k) for k in key).encode()) & 0xFFFFFFFF) / 4294967296.0


class _Frame:
    """Local landmark frame: origin + yaw (MeshBuf.add_box rotation)."""

    def __init__(self, origin: np.ndarray, yaw: float):
        self.o = np.asarray(origin, dtype=np.float32)
        self.yaw = float(yaw)
        self.c, self.s = math.cos(yaw), math.sin(yaw)

    def p(self, lx: float, ly: float, lz: float) -> np.ndarray:
        return np.array([self.o[0] + lx * self.c + lz * self.s, self.o[1] + ly, self.o[2] - lx * self.s + lz * self.c], dtype=np.float32)

    @property
    def right(self) -> np.ndarray:   # local +X in world
        return np.array([self.c, 0.0, -self.s], dtype=np.float32)

    @property
    def fwd(self) -> np.ndarray:     # local +Z in world
        return np.array([self.s, 0.0, self.c], dtype=np.float32)


class _Site:
    """Shared context: ground/road sampling, nearest station, mesh buffers."""

    def __init__(self, ctx: Any):
        self.ctx = ctx
        self.track = ctx.track
        self.frame = ctx.track.frame
        self.xz = ctx.track.center[:, [0, 2]]
        self.tree = cKDTree(self.xz)
        self.bufs: dict[str, MeshBuf] = {}
        self.kit_bufs: dict[str, tuple[MeshBuf, str]] = {}
        self.hw = np.maximum(ctx.track.half_width_l, ctx.track.half_width_r)

    def buf(self, cat: str) -> MeshBuf:
        if cat not in self.bufs:
            self.bufs[cat] = MeshBuf()
        return self.bufs[cat]

    def xz_of(self, ll: Any) -> tuple[float, float]:
        x, z = self.frame.lonlat_to_xz(float(ll[0]), float(ll[1]))
        return float(x), float(z)

    def ground(self, x: float, z: float) -> float:
        f = getattr(self.ctx, "terrain_y", None)
        if f is not None:
            y = float(np.asarray(f(np.array([x]), np.array([z]))).reshape(-1)[0])
            if math.isfinite(y):
                return y
        return float(self.ctx.elev.sample(np.array([x]), np.array([z]))[0])

    def nearest(self, x: float, z: float) -> tuple[int, float]:
        d, i = self.tree.query([x, z])
        return int(i), float(d)

    def road_y(self, i: int) -> float:
        t = self.track
        return float(max(t.center[i, 1], t.left_edge[i, 1], t.right_edge[i, 1]))

    def track_yaw(self, i: int) -> float:
        t = self.track.tangent[i]
        return math.atan2(float(t[0]), float(t[2]))

    def yaw_of(self, entry: dict[str, Any], x: float, z: float) -> float:
        y = entry.get("yaw_deg", 0.0)
        if y == "track":
            return self.track_yaw(self.nearest(x, z)[0])
        return math.radians(float(y or 0.0))


# ---------------------------------------------------------------------------
# Procedural kinds
# ---------------------------------------------------------------------------

def _ferris_wheel(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    rad = float(e.get("radius_m", 24.0))
    hub = float(prm.get("hub_height_m", float(e.get("height_m", rad + 32.0)) - rad))
    spokes = max(6, int(prm.get("spokes", 24)))
    cab_every = max(1, int(round(spokes / max(1, int(prm.get("cabins", spokes // 2))))))
    spread = float(prm.get("leg_spread_m", 12.0))
    f = _Frame(np.array([x, gy, z]), yaw)
    steel, glow = site.buf("steel"), site.buf("accent")
    fc = f.p(0.0, hub, 0.0)
    steel.add_cylinder(f.p(-spread, 0.0, 0.0), fc, 0.9, 0.6, 8, color=(0.90, 0.90, 0.92, 1))
    steel.add_cylinder(f.p(+spread, 0.0, 0.0), fc, 0.9, 0.6, 8, color=(0.90, 0.90, 0.92, 1))
    for k in range(spokes):
        a0 = k * 2 * math.pi / spokes
        a1 = (k + 1) * 2 * math.pi / spokes
        p0 = f.p(math.cos(a0) * rad, hub + math.sin(a0) * rad, 0.0)
        p1 = f.p(math.cos(a1) * rad, hub + math.sin(a1) * rad, 0.0)
        steel.add_cylinder(p0, p1, 0.35, 0.35, 6, color=(0.94, 0.94, 0.96, 1))
        if k % cab_every == 0:
            steel.add_cylinder(fc, p0, 0.16, 0.16, 5, color=(0.86, 0.88, 0.90, 1))
            glow.add_box(p0 - np.array([0, 1.4, 0], dtype=np.float32), 2.0, 2.2, 1.8, yaw, color=(0.88, 0.18, 0.22, 1))


def _observation_tower(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    h = float(e.get("height_m", 77.0))
    r0 = float(e.get("radius_m", 2.6))
    r1 = float(prm.get("top_radius_m", 1.6))
    d0 = float(prm.get("deck_height_m", h - 9.0))
    d1 = float(prm.get("deck_top_m", d0 + 4.0))
    dr = float(prm.get("deck_radius_m", 12.5))
    f = _Frame(np.array([x, gy, z]), yaw)
    steel, glow = site.buf("steel"), site.buf("accent")
    steel.add_cylinder(f.p(0, 0, 0), f.p(0, h - 1.0, 0), r0, r1, 10, color=(0.92, 0.92, 0.94, 1))
    steel.add_cylinder(f.p(0, d0, 0), f.p(0, d1, 0), dr * 0.88, dr, 16, color=(0.90, 0.92, 0.94, 1))
    if prm.get("accent_ribs", True):
        # Accent rib from 9 m up to 2 m below the top (legacy: centre 42 m, 66 m tall for a 77 m tower).
        glow.add_box(f.p(0, 0.5 * (9.0 + h - 2.0), 6.0), 3.5, max(4.0, h - 11.0), 1.2, yaw, color=(0.86, 0.12, 0.16, 1))


def _sphere(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    r = float(e.get("radius_m", 54.0))
    ch = float(prm.get("center_height_m", r * 0.78))
    buf = site.buf("accent" if prm.get("led", True) else "glass")
    sc = np.array([x, gy + ch, z], dtype=np.float32)
    # Bands from just below ground contact up to the pole (lat -54..90 deg, as the legacy model).
    lat_lo = -3
    while lat_lo < 0 and ch + r * math.sin(lat_lo * math.pi / 10.0) < -2.0:
        lat_lo += 1
    for lat_i in range(lat_lo, 5):
        phi0 = lat_i * math.pi / 10.0
        phi1 = (lat_i + 1) * math.pi / 10.0
        r0, y0 = r * math.cos(phi0), r * math.sin(phi0)
        r1, y1 = r * math.cos(phi1), r * math.sin(phi1)
        for lon_i in range(20):
            t0 = lon_i * 2 * math.pi / 20.0
            t1 = (lon_i + 1) * 2 * math.pi / 20.0
            p00 = sc + np.array([r0 * math.cos(t0), y0, r0 * math.sin(t0)], dtype=np.float32)
            p10 = sc + np.array([r0 * math.cos(t1), y0, r0 * math.sin(t1)], dtype=np.float32)
            p11 = sc + np.array([r1 * math.cos(t1), y1, r1 * math.sin(t1)], dtype=np.float32)
            p01 = sc + np.array([r1 * math.cos(t0), y1, r1 * math.sin(t0)], dtype=np.float32)
            buf.add_quad(p00, p10, p11, p01, color=(0.18, 0.62, 0.98, 1))


def _geodesic_sphere(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    r = float(e.get("radius_m", 38.0))
    ch = float(prm.get("center_height_m", 0.75 * r))
    rings = max(5, int(prm.get("rings", 9)))
    glass, steel = site.buf("glass"), site.buf("steel")
    sc = np.array([x, gy + ch, z], dtype=np.float32)
    lo = -math.asin(min(1.0, ch / r)) if ch < r else -math.pi / 2
    lats = np.linspace(lo, math.pi / 2, rings + 1)
    nlon = 24
    for a in range(rings):
        p0, p1 = lats[a], lats[a + 1]
        for b in range(nlon):
            t0 = b * 2 * math.pi / nlon + (0.5 * 2 * math.pi / nlon if a % 2 else 0.0)
            t1 = t0 + 2 * math.pi / nlon
            q = [sc + np.array([r * math.cos(p) * math.cos(t), r * math.sin(p), r * math.cos(p) * math.sin(t)], dtype=np.float32)
                 for p, t in ((p0, t0), (p0, t1), (p1, t1), (p1, t0))]
            glass.add_quad(q[0], q[1], q[2], q[3], color=(0.70, 0.78, 0.84, 1))
            steel.add_cylinder(q[0], q[1], 0.22, 0.22, 4, color=(0.84, 0.86, 0.88, 1))
            steel.add_cylinder(q[0], q[3], 0.22, 0.22, 4, color=(0.84, 0.86, 0.88, 1))


def _gridshell_canopy(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    i, d = site.nearest(x, z)
    on_track = d < float(site.hw[i]) + 2.0
    base = np.array([x, site.road_y(i) if on_track else gy, z], dtype=np.float32)
    f = _Frame(base, yaw)
    cs = prm.get("canopy_size_m", [float(e.get("width_m", 38.0)), 5.5, 48.0])
    ch = float(prm.get("canopy_center_height_m", 14.5))
    off = float(prm.get("side_blocks_offset_m", 24.0))
    bs = prm.get("side_block_size_m", [16.0, float(e.get("height_m", 22.0)), 44.0])
    site.buf("accent").add_box(f.p(0, ch, 0), float(cs[0]), float(cs[1]), float(cs[2]), yaw, color=(0.42, 0.24, 0.92, 1))
    for sgn in (1.0, -1.0):
        site.buf("steel").add_box(f.p(-sgn * off, 0.5 * float(bs[1]), 0), float(bs[0]), float(bs[1]), float(bs[2]), yaw,
                                  color=(0.86, 0.88, 0.92, 1))


def _flame_towers(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    towers = prm.get("towers") or [{"ll": e["ll"], "height_m": float(e.get("height_m", 150.0))}]
    rb = float(prm.get("radius_base_m", 16.0))
    rt = float(prm.get("radius_top_m", 2.5))
    lean = float(prm.get("lean_east_m", 12.0))
    off = float(prm.get("base_offset_m", 0.0))
    for t in towers:
        tx, tz = site.xz_of(t.get("ll", e["ll"]))
        ty = site.ground(tx, tz) + off - 1.0
        th = float(t.get("height_m", e.get("height_m", 150.0)))
        b = np.array([tx, ty, tz], dtype=np.float32)
        site.buf("accent").add_cylinder(b, b + np.array([lean, th, 0.0], dtype=np.float32), rb, rt, 8, color=(0.24, 0.56, 0.96, 1))


def _box_tower(site: _Site, x: float, z: float, gy: float, yaw: float, w: float, d: float, h: float,
               shape: str = "box", cat: str = "glass", cap: bool = True) -> None:
    f = _Frame(np.array([x, gy - 0.5, z]), yaw)
    buf = site.buf(cat)
    col = {"glass": (0.62, 0.70, 0.78, 1), "steel": (0.84, 0.86, 0.88, 1), "concrete": (0.82, 0.80, 0.76, 1),
           "accent": (0.80, 0.84, 0.95, 1)}.get(cat, (0.8, 0.8, 0.8, 1))
    if shape == "cylinder":
        buf.add_cylinder(f.p(0, 0, 0), f.p(0, h + 0.5, 0), 0.5 * w, 0.5 * w, 16, color=col)
    else:
        buf.add_box(f.p(0, 0.5 * (h + 0.5), 0), w, h + 0.5, d, yaw, color=col)
    if cap:
        site.buf("steel").add_box(f.p(0, h + 0.5 + 1.2, 0), w * 0.45, 2.4, d * 0.45, yaw, color=(0.72, 0.73, 0.75, 1))


def _tower(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    w = float(e.get("width_m", 24.0))
    _box_tower(site, x, z, gy, yaw, w, float(prm.get("depth_m", w)), float(e.get("height_m", 60.0)),
               str(prm.get("shape", "box")), str(prm.get("material", "glass")))


def _skyline_cluster(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    towers = prm.get("towers")
    cid = site.ctx.cid
    if towers:
        for k, t in enumerate(towers):
            tx, tz = site.xz_of(t.get("ll", e["ll"]))
            w = float(t.get("width_m", 26.0))
            _box_tower(site, tx, tz, site.ground(tx, tz), yaw, w, float(t.get("depth_m", w)), float(t.get("height_m", 80.0)),
                       str(t.get("shape", "box")), "glass")
        return
    count = max(1, int(prm.get("count", 8)))
    rad = float(prm.get("radius_m", e.get("radius_m", 120.0)))
    hr = prm.get("height_range", [40.0, float(e.get("height_m", 120.0))])
    wr = prm.get("width_range", [18.0, 34.0])
    placed: list[tuple[float, float, float]] = []
    for k in range(count * 4):
        if len(placed) >= count:
            break
        a = 2 * math.pi * _unit(cid, e.get("name", ""), k, "a")
        rr = rad * math.sqrt(_unit(cid, e.get("name", ""), k, "r"))
        tx, tz = x + rr * math.cos(a), z + rr * math.sin(a)
        w = float(wr[0]) + (float(wr[1]) - float(wr[0])) * _unit(cid, k, "w")
        if any(math.hypot(tx - px, tz - pz) < 0.6 * (w + pw) for px, pz, pw in placed):
            continue
        i, d = site.nearest(tx, tz)
        if d < float(site.hw[i]) + 0.75 * w + 8.0:
            continue
        h = float(hr[0]) + (float(hr[1]) - float(hr[0])) * _unit(cid, k, "h")
        _box_tower(site, tx, tz, site.ground(tx, tz), yaw + 0.3 * (_unit(cid, k, "y") - 0.5), w, w * (0.7 + 0.5 * _unit(cid, k, "d")), h)
        placed.append((tx, tz, w))


def _stadium_bowl(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    rx = float(e.get("radius_m", 110.0))
    rz = float(prm.get("radius_z_m", 0.78 * rx))
    h = float(e.get("height_m", 32.0))
    f = _Frame(np.array([x, gy, z]), yaw)
    conc, roof, steel = site.buf("concrete"), site.buf("membrane"), site.buf("steel")
    seg = 48
    for k in range(seg):
        a0, a1 = 2 * math.pi * k / seg, 2 * math.pi * (k + 1) / seg
        o0 = f.p(rx * math.cos(a0), -0.5, rz * math.sin(a0))
        o1 = f.p(rx * math.cos(a1), -0.5, rz * math.sin(a1))
        t0, t1 = o0 + np.array([0, h, 0], np.float32), o1 + np.array([0, h, 0], np.float32)
        conc.add_quad(o1, o0, t0, t1, color=(0.86, 0.86, 0.84, 1))  # outward facade
        i0 = f.p(0.62 * rx * math.cos(a0), 4.0, 0.62 * rz * math.sin(a0))
        i1 = f.p(0.62 * rx * math.cos(a1), 4.0, 0.62 * rz * math.sin(a1))
        conc.add_quad(t0, t1, i1, i0, color=(0.62, 0.62, 0.64, 1))  # seating rake
        if prm.get("roof", True):
            r0 = f.p(0.80 * rx * math.cos(a0), h + 6.0, 0.80 * rz * math.sin(a0))
            r1 = f.p(0.80 * rx * math.cos(a1), h + 6.0, 0.80 * rz * math.sin(a1))
            roof.add_quad(t1 + np.array([0, 2.0, 0], np.float32), t0 + np.array([0, 2.0, 0], np.float32), r0, r1, color=(0.95, 0.96, 0.97, 1))
            if k % 4 == 0:
                steel.add_cylinder(o0, t0 + np.array([0, 2.0, 0], np.float32), 0.6, 0.5, 6, color=(0.88, 0.89, 0.91, 1))


def _membrane_canopy(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    w = float(e.get("width_m", 40.0))
    ln = float(prm.get("length_m", w))
    h = float(e.get("height_m", 14.0))
    sag = float(prm.get("sag_m", 2.0))
    f = _Frame(np.array([x, gy, z]), yaw)
    mem, steel = site.buf("membrane"), site.buf("steel")
    nu, nv = 8, 8
    grid = [[f.p((u / nu - 0.5) * w, h - sag * (1 - (2 * u / nu - 1) ** 2) + sag * (1 - (2 * v / nv - 1) ** 2) * 0.6, (v / nv - 0.5) * ln)
             for u in range(nu + 1)] for v in range(nv + 1)]
    for v in range(nv):
        for u in range(nu):
            mem.add_quad(grid[v][u], grid[v + 1][u], grid[v + 1][u + 1], grid[v][u + 1], color=(0.96, 0.96, 0.97, 1))
    if prm.get("masts", True):
        for cu, cv in ((0, 0), (nu, 0), (nu, nv), (0, nv)):
            top = grid[cv][cu]
            # each mast stands on the ground under itself (not the canopy centre: sloping sites floated it)
            my = min(float(site.ground(float(top[0]), float(top[2]))), float(top[1]) - 1.0)
            steel.add_cylinder(np.array([top[0], my - 0.3, top[2]], np.float32), top + np.array([0, 3.0, 0], np.float32), 0.35, 0.25, 8,
                               color=(0.86, 0.88, 0.90, 1))


def _over_track_frame(site: _Site, x: float, z: float, yaw: float, e: dict) -> tuple[int, _Frame, float, float]:
    i, _ = site.nearest(x, z)
    t = site.track
    ry = site.road_y(i)
    f = _Frame(np.array([x, ry, z]), yaw)
    # Half spans that put supports outside both track edges plus the barrier set-back.
    off = 8.0
    return i, f, float(t.half_width_l[i]) + off, float(t.half_width_r[i]) + off


def _podium_bridge(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    i, f, hl, hr = _over_track_frame(site, x, z, yaw, e)
    clr = float(prm.get("clearance_m", 6.5))
    dep = float(prm.get("depth_m", 2.2))
    wid = float(prm.get("width_m", e.get("width_m", 8.0)))
    half = max(0.5 * float(prm.get("span_m", 0.0)), hl, hr) + 2.0
    # Deck across the track (local X = across when yaw is the track yaw).
    site.buf("concrete").add_box(f.p(0, clr + 0.5 * dep, 0), 2 * half + 4.0, dep, wid, f.yaw, color=(0.86, 0.87, 0.88, 1))
    site.buf("glass").add_box(f.p(0, clr + dep + 1.6, 0), 2 * half, 3.2, wid * 0.8, f.yaw, color=(0.58, 0.66, 0.74, 1))
    for sgn in (-1.0, 1.0):
        px = sgn * half
        top = clr
        pb = f.p(px, 0, 0)
        g = site.ground(float(pb[0]), float(pb[2]))
        hh = max(0.5, (f.o[1] + top) - g)
        site.buf("concrete").add_box(np.array([pb[0], g + 0.5 * hh, pb[2]], np.float32), 2.0, hh, wid * 0.7, f.yaw,
                                     color=(0.80, 0.80, 0.78, 1))


def _sculpture(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    h = float(e.get("height_m", 12.0))
    w = float(e.get("width_m", 6.0))
    form = str(prm.get("form", "arch"))
    f = _Frame(np.array([x, gy, z]), yaw)
    steel, conc = site.buf("steel"), site.buf("concrete")
    conc.add_box(f.p(0, 0.4, 0), w * 0.9, 1.2, w * 0.6, yaw, color=(0.74, 0.74, 0.72, 1))
    if form == "tower":
        steel.add_cylinder(f.p(0, 1.0, 0), f.p(0, h, 0), w * 0.18, w * 0.05, 8, color=(0.80, 0.80, 0.82, 1))
    elif form == "ring":
        r = 0.45 * min(w, h)
        seg = 20
        for k in range(seg):
            a0, a1 = 2 * math.pi * k / seg, 2 * math.pi * (k + 1) / seg
            steel.add_cylinder(f.p(r * math.cos(a0), 1.0 + r + r * math.sin(a0), 0), f.p(r * math.cos(a1), 1.0 + r + r * math.sin(a1), 0),
                               0.35, 0.35, 6, color=(0.80, 0.80, 0.82, 1))
    else:
        seg = 12
        for k in range(seg):
            a0, a1 = math.pi * k / seg, math.pi * (k + 1) / seg
            steel.add_cylinder(f.p(-0.5 * w * math.cos(a0), 1.0 + (h - 1.0) * math.sin(a0), 0),
                               f.p(-0.5 * w * math.cos(a1), 1.0 + (h - 1.0) * math.sin(a1), 0), 0.45, 0.45, 6, color=(0.80, 0.80, 0.82, 1))


def _grandstand_wing(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    i, f, hl, hr = _over_track_frame(site, x, z, yaw, e)
    span = max(float(prm.get("span_m", 160.0)), 2 * max(hl, hr) + 20.0)
    wid = float(prm.get("width_m", e.get("width_m", 40.0)))
    clr = float(prm.get("clearance_m", 22.0))
    th = float(prm.get("thickness_m", 2.5))
    mem, steel = site.buf("membrane"), site.buf("steel")
    nseg = 16
    pts = []
    for k in range(nseg + 1):
        u = k / nseg - 0.5
        pts.append((u * span, clr + 0.14 * span * (0.25 - u * u)))
    for k in range(nseg):
        (x0, y0), (x1, y1) = pts[k], pts[k + 1]
        a0, a1 = f.p(x0, y0, -0.5 * wid), f.p(x1, y1, -0.5 * wid)
        b0, b1 = f.p(x0, y0, 0.5 * wid), f.p(x1, y1, 0.5 * wid)
        mem.add_quad(a0, b0, b1, a1, color=(0.95, 0.96, 0.97, 1))
        dn = np.array([0, -th, 0], np.float32)
        mem.add_quad(a0 + dn, a1 + dn, b1 + dn, b0 + dn, color=(0.78, 0.80, 0.84, 1))
    for sgn in (-1.0, 1.0):
        for zz in (-0.4 * wid, 0.4 * wid):
            pb = f.p(sgn * (0.5 * span - 4.0), 0, zz)
            g = site.ground(float(pb[0]), float(pb[2]))
            top = f.o[1] + clr
            steel.add_cylinder(np.array([pb[0], g - 0.5, pb[2]], np.float32), np.array([pb[0], top, pb[2]], np.float32), 1.2, 0.9, 10,
                               color=(0.88, 0.89, 0.91, 1))


def _generic_mesh(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> None:
    w = float(e.get("width_m", 20.0))
    _box_tower(site, x, z, gy, yaw, w, float(prm.get("depth_m", w)), float(e.get("height_m", 20.0)), "box", "concrete", cap=False)


_BUILDERS = {
    "ferris_wheel": _ferris_wheel,
    "observation_tower": _observation_tower,
    "sphere": _sphere,
    "geodesic_sphere": _geodesic_sphere,
    "gridshell_canopy": _gridshell_canopy,
    "flame_towers": _flame_towers,
    "tower": _tower,
    "skyline_cluster": _skyline_cluster,
    "stadium_bowl": _stadium_bowl,
    "membrane_canopy": _membrane_canopy,
    "podium_bridge": _podium_bridge,
    "sculpture": _sculpture,
    "grandstand_wing": _grandstand_wing,
    "generic_mesh": _generic_mesh,
}


def _place_kit(site: _Site, e: dict, prm: dict, x: float, z: float, gy: float, yaw: float) -> bool:
    k = kitmod.load_kit(e.get("kit"))
    if k is None:
        return False
    scale = float(prm.get("scale", 0.0) or 0.0)
    if scale <= 0.0:
        scale = float(e["height_m"]) / max(1e-3, k.height) if e.get("height_m") and k.height > 1e-3 else 1.0
    glb = site.ctx.glb
    for prim in kitmod.place(k, (x, gy, z), yaw, scale):
        mat = prim.material if prim.material in glb.materials else f"Kit_{prim.material}"
        if mat not in glb.materials:
            glb.mat(mat, color=tuple(prim.color[:3]), rough=0.6)
            if getattr(prim, "emissive", None) is not None:
                glb.doc["materials"][glb.materials[mat]]["emissiveFactor"] = [float(v) for v in prim.emissive]
        if mat not in site.kit_bufs:
            site.kit_bufs[mat] = (MeshBuf(), mat)
        site.kit_bufs[mat][0].add(prim.positions, prim.normals, prim.uv, prim.indices)
    return True


def _snapshot(site: _Site) -> dict[int, tuple[int, int]]:
    """Per-buffer (number of position chunks, vertex count) so the vertices one entry adds can be found."""
    out = {}
    for b in list(site.bufs.values()) + [kb for kb, _ in site.kit_bufs.values()]:
        out[id(b)] = (len(b.pos), b.vcount)
    return out


def _envelope_hits(site: _Site, before: dict[int, tuple[int, int]]) -> int:
    """Vertices added since `before` that lie inside the road envelope: |lat| <= hw + 1 m of the nearest station
    and -0.2 .. 5.5 m above its road surface (the qa_geometry corridor envelope)."""
    chunks = []
    for b in list(site.bufs.values()) + [kb for kb, _ in site.kit_bufs.values()]:
        n0 = before.get(id(b), (0, 0))[0]
        chunks.extend(b.pos[n0:])
    if not chunks:
        return 0
    P = np.concatenate(chunks).astype(np.float64)
    d, i = site.tree.query(P[:, [0, 2]], k=min(4, len(site.xz)))
    d, i = np.atleast_2d(d), np.atleast_2d(i)
    t = site.track
    ry = np.maximum(t.center[i, 1], np.maximum(t.left_edge[i, 1], t.right_edge[i, 1]))
    dy = P[:, None, 1] - ry
    inside = (d <= site.hw[i] + 1.0) & (dy >= -0.2) & (dy <= 5.5)
    return int(inside.any(axis=1).sum())


def build_landmarks(ctx: Any, entries: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Build every landmarks[] entry into Permanent_<Cid>_Landmark_* meshes. Returns a small report."""
    entries = list(entries if entries is not None else (ctx.overrides.get("landmarks") or []))
    report: dict[str, Any] = {"built": [], "kits": [], "skipped": []}
    if not entries:
        return report
    site = _Site(ctx)
    for idx, e in enumerate(entries):
        before = _snapshot(site)
        kind = e.get("kind")
        if (e.get("params") or {}).get("venue_form"):
            # consumed by venues/<cid>.py (built there): do not duplicate it as a generic form
            report.setdefault("venue", []).append({"index": idx, "kind": kind, "name": e.get("name", ""),
                                                   "venue_form": (e.get("params") or {}).get("venue_form")})
            continue
        fn = _BUILDERS.get(kind)
        if fn is None:
            report["skipped"].append({"index": idx, "kind": kind, "reason": "unknown kind"})
            continue
        try:
            x, z = site.xz_of(e["ll"])
        except Exception as ex:  # noqa: BLE001
            report["skipped"].append({"index": idx, "kind": kind, "reason": f"bad ll: {ex}"})
            continue
        prm = dict(e.get("params") or {})
        gy = site.ground(x, z)
        yaw = site.yaw_of(e, x, z)
        if e.get("kit") and _place_kit(site, e, prm, x, z, gy, yaw):
            report["kits"].append({"index": idx, "kind": kind, "kit": e.get("kit")})
        else:
            if kind == "generic_mesh" and e.get("kit"):
                print(f"[landmarks] {ctx.cid}: kit '{e.get('kit')}' not found, using a placeholder block", file=sys.stderr)
            fn(site, e, prm, x, z, gy, yaw)
            report["built"].append({"index": idx, "kind": kind, "name": e.get("name", "")})
        hits = _envelope_hits(site, before)
        if hits:
            report.setdefault("envelope_warnings", []).append({"index": idx, "kind": kind, "name": e.get("name", ""), "vertices": hits})
            print(f"[landmarks] {ctx.cid}: WARNING landmark #{idx} ({kind} {e.get('name', '')!r}) has {hits} vertices inside "
                  f"the road envelope (hw + 1 m, -0.2 .. 5.5 m above the road): move its ll or shrink its params", file=sys.stderr)

    stem = ctx.cid.title()
    for cat in ("steel", "accent", "glass", "concrete", "membrane"):
        if cat in site.bufs:
            suffix, mat = _CATEGORIES[cat]
            ctx.emit(f"Permanent_{stem}_Landmark_{suffix}", site.bufs[cat], mat)
    for mat, (buf, _) in sorted(site.kit_bufs.items()):
        ctx.emit(f"Permanent_{stem}_Landmark_Kit_{mat.replace('Kit_', '')}", buf, mat)
    return report
