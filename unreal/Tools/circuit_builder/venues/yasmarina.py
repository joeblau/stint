"""Yas Marina Circuit bespoke venue pieces (W2-yasmarina).

The generic generators cannot express these, so this module adds them (generic forms only: no lettering,
logos or brand names; positions are lon/lat from OSM / Overture ids named below):

  * Start line, grid and light gantry. The control line (station 0, circuits/yasmarina.json start_line) is
    152 m after T16; the painted START line with the light gantry is approximately 110 m further down the straight (Esri z19
    imagery; FIA 2026 circuit map start-line symbol east of the control line). markings.grid_slots = 0, so this
    module draws the 22 grid boxes (same three-box form and Permanent_Track_StartGrid buffer as environment.py),
    pole on the right, 8 m pitch, behind the start line, the painted start line, and moves the generic gantry
    (Temporary_Track_StartGantry / Temporary_Track_StartLights) over the start line; its right leg stands
    beyond the pit lane.
  * Hotel over the track (T13/T14). claim_building() takes the Overture hotel footprint (c0a5e0d9) out of the
    generic building generator. build() extrudes the two hotel wings and the podium from the Overture building
    parts (925bb559 h 47 m, c6b6bd23 h 52 m, 957b33e7 h 10 m) clipped to the track corridor, glazes the bridge
    block (bridges.over_track kind hotel, clearance 9 m) and wraps each wing in a free-form diamond gridshell
    (steel lattice + reflective panels). No lattice member comes below road + 9.5 m over the track corridor.
  * Pit-exit tunnel (OSM way 176695255, pit.tunnels). The pit path and ribbon descend below the racing
    surface. A continuous cut-and-cover box follows the lowered lane, with portal headwalls at both ends.
    The trackside concrete wall closes over the crossing where the generic barrier leaves a pit gap.
  * Theme-park roof north of the circuit (Overture a1630a0d, claimed): a generic low red roof shell over the
    footprint (no emblem), clipped to the venue terrain.
  * Tensile sail canopies: rows of white membrane peaks over the main grandstand (Overture ffacb3b0) and the
    pit building (bbb6fbea) along the main straight.
  * Marina: pontoon decks on the OSM pier area 188466584 and moored yachts (stern-to, deterministic crc32
    occupancy) in the marina basins, never within 22 m of the track centreline.
  * Landscaping: palms along the OSM tree rows (natural=tree_row) via extra_instances().
"""
from __future__ import annotations

import json
import math
import zlib
from pathlib import Path
from typing import Any

import numpy as np
import shapely
import shapely.geometry as sgeom
from scipy.spatial import Delaunay, cKDTree

from ..environment import MeshBuf, _add_extruded_wall, _add_superyacht

DATA_DIR = Path(__file__).resolve().parents[4] / "telemetry/reports/season-2026/data/yasmarina"
OSM_CACHE = DATA_DIR / "osm-venue.json"   # OSM piers + tree rows (ODbL), written by build/track-audit/yasmarina/w2/scripts

START_LL = (54.6052292, 24.4699509)      # painted start line (Esri z19), light gantry just after it
START_POLE_BEHIND_M = 8.0
GRID_SLOTS = 22
GRID_PITCH_M = 8.0
POLE_SIDE = 1.0                          # FIA 2026 final grid, right

HOTEL_ID = "c0a5e0d9-1823-4921-be0a-e1a6171c0295"
HOTEL_PARTS = {                          # Overture building_part id prefix -> (height m, role)
    "925bb559": (47.0, "wing"),
    "c6b6bd23": (52.0, "wing"),
    "957b33e7": (10.0, "podium"),
}
HOTEL_BRIDGE_PART = "03d6bcda"           # min_height 9, height 18 (bridges.over_track kind hotel)
HOTEL_BRIDGE_CLEAR_M = 9.0
ROOF_ID = "a1630a0d-b420-4548-ae86-bdd3fce0d244"
MAIN_STAND_ID = "ffacb3b0-f227-4a8c-a080-9730d386680b"
PIT_BUILDING_ID = "bbb6fbea-fd65-4094-94e0-9de1a257948a"
PIER_WAY = 188466584

# Paired front / rear corners in the Overture North and West outlines, from the
# same footprint releases as the venue. A bounding box across either curved stand
# filled the open area through which spectators see the hairpin and chicane.
CURVED_STANDS = {
    "ea01f94d-33da-46b3-be9f-ec5a520bdfe0": (
        ((54.6017791, 24.4699795), (54.6015661, 24.4700256)),
        ((54.6011614, 24.4684075), (54.6009384, 24.4683667)),
        ((54.6011551, 24.4683353), (54.6009301, 24.4683105)),
        ((54.6011825, 24.4682673), (54.6009484, 24.4681989)),
        ((54.6012385, 24.4682158), (54.6010107, 24.4681013)),
        ((54.6012861, 24.4681898), (54.6010558, 24.4680621)),
        ((54.6020525, 24.4677997), (54.601946, 24.4676221)),
    ),
    "38fe19aa-e23c-427d-9609-23eb7e8365dc": (
        ((54.6045651, 24.4777886), (54.6043112, 24.4778525)),
        ((54.6050956, 24.4791224), (54.6048054, 24.4792146)),
        ((54.6051459, 24.4792065), (54.6048707, 24.4793259)),
        ((54.6052165, 24.4792776), (54.6049597, 24.4794226)),
        ((54.6053059, 24.4793307), (54.6050687, 24.4795005)),
        ((54.6054104, 24.4793575), (54.6052088, 24.4795581)),
        ((54.6054648, 24.47936), (54.6054599, 24.4795837)),
        ((54.6055717, 24.4793429), (54.6055436, 24.4795723)),
        ((54.6056219, 24.4793237), (54.6057027, 24.4795205)),
        ((54.6057101, 24.4792662), (54.6058418, 24.4794332)),
        ((54.605774, 24.4791815), (54.6059487, 24.4793232)),
        ((54.605815, 24.4790802), (54.6060486, 24.4791231)),
        ((54.6060206, 24.4776562), (54.6062049, 24.4776727)),
    ),
}


_MATS = {
    "YasGridshellFrame": dict(color=(0.86, 0.88, 0.90), rough=0.32, metal=0.85),
    "YasGridshellPanel": dict(color=(0.62, 0.70, 0.80), rough=0.16, metal=0.70),
    "YasHotelGlass": dict(color=(0.10, 0.16, 0.22), rough=0.08, metal=0.70),
    "YasHotelFacade": dict(color=(0.86, 0.87, 0.88), rough=0.55, metal=0.10),
    "YasRedRoof": dict(color=(0.52, 0.035, 0.03), rough=0.40, metal=0.45),
    "YasPontoon": dict(color=(0.72, 0.70, 0.66), rough=0.80),
}


def _mat(ctx: Any, name: str) -> str:
    if name not in ctx.glb.materials:
        ctx.glb.mat(name, **_MATS[name])
    return name


def _u(*key: Any) -> float:
    return (zlib.crc32("|".join(str(k) for k in key).encode()) & 0xFFFFFFFF) / 4294967296.0


def _ground(ctx: Any, x: float, z: float) -> float:
    if ctx.terrain_y is not None:
        y = float(np.asarray(ctx.terrain_y(np.array([x]), np.array([z]))).ravel()[0])
        if math.isfinite(y):
            return y
    return float(ctx.elev.sample(np.array([x]), np.array([z]))[0])


def _xz(ctx: Any, ll: tuple[float, float]) -> np.ndarray:
    x, z = ctx.frame.lonlat_to_xz(float(ll[0]), float(ll[1]))
    return np.array([float(x), float(z)])


def _poly_xz(ctx: Any, geom: Any) -> list[sgeom.Polygon]:
    out = []
    for p in getattr(geom, "geoms", [geom]):
        if p.geom_type != "Polygon":
            continue
        a = np.asarray(p.exterior.coords, dtype=np.float64)
        x, z = ctx.frame.lonlat_to_xz(a[:, 0], a[:, 1])
        q = sgeom.Polygon(np.c_[x, z])
        if not q.is_valid:
            q = q.buffer(0)
        if not q.is_empty:
            out.extend(getattr(q, "geoms", [q]))
    return out


def _frame(track: Any, s: float) -> dict[str, Any]:
    st = np.asarray(track.station_s, dtype=np.float64)
    n = len(st)
    lap = float(track.lap_length_m)
    s = s % lap
    i = int(np.searchsorted(st, s, side="right") - 1) % n
    j = (i + 1) % n
    seg = (st[j] - st[i]) if j else (lap - st[i])
    f = 0.0 if seg <= 1e-9 else float(np.clip((s - st[i]) / seg, 0.0, 1.0))

    def L(a: Any) -> np.ndarray:
        a = np.asarray(a, dtype=np.float64)
        return a[i] * (1.0 - f) + a[j] * f

    t, rv, nm = L(track.tangent), L(track.right_vec), L(track.normal)
    return {
        "c": L(track.center), "t": t / max(1e-9, float(np.linalg.norm(t))), "rv": rv / max(1e-9, float(np.linalg.norm(rv))),
        "nm": nm / max(1e-9, float(np.linalg.norm(nm))), "hw_l": float(L(track.half_width_l)), "hw_r": float(L(track.half_width_r)),
        "le": L(track.left_edge), "re": L(track.right_edge),
    }


def _s_of(track: Any, p: np.ndarray) -> float:
    c = np.asarray(track.center, dtype=np.float64)[:, [0, 2]]
    st = np.asarray(track.station_s, dtype=np.float64)
    n, lap = len(c), float(track.lap_length_m)
    i = int(np.argmin(np.hypot(*(c - p).T)))
    best = (1e18, float(st[i]))
    for a in ((i - 1) % n, i):
        b = (a + 1) % n
        d = c[b] - c[a]
        u = float(np.clip(np.dot(p - c[a], d) / max(1e-9, float(np.dot(d, d))), 0.0, 1.0))
        q = c[a] + d * u
        dist = float(np.hypot(*(p - q)))
        seg = (st[b] - st[a]) if b else (lap - st[a])
        if dist < best[0]:
            best = (dist, (float(st[a]) + u * seg) % lap)
    return best[1]


def _y_at(fr: dict[str, Any], lat: float) -> float:
    cy = float(fr["c"][1])
    if lat < 0:
        return cy + (float(fr["le"][1]) - cy) * min(1.0, -lat / max(0.1, fr["hw_l"]))
    return cy + (float(fr["re"][1]) - cy) * min(1.0, lat / max(0.1, fr["hw_r"]))


def _reset(buf: MeshBuf) -> None:
    for arr in (buf.pos, buf.norm, buf.uv, buf.idx, buf.col):
        arr.clear()
    buf.vcount = 0


class _Track:
    """Small track helper: KD-tree, lateral offsets, corridor polygon, road heights."""

    def __init__(self, ctx: Any):
        T = ctx.track
        self.T = T
        self.c = np.asarray(T.center, dtype=np.float64)
        self.xz = self.c[:, [0, 2]]
        self.n = len(self.xz)
        self.rv = np.asarray(T.right_vec, dtype=np.float64)[:, [0, 2]]
        self.hl = np.asarray(T.half_width_l, dtype=np.float64)
        self.hr = np.asarray(T.half_width_r, dtype=np.float64)
        self.le = np.asarray(T.left_edge, dtype=np.float64)
        self.re = np.asarray(T.right_edge, dtype=np.float64)
        self.top = np.maximum(self.c[:, 1], np.maximum(self.le[:, 1], self.re[:, 1]))
        self.tree = cKDTree(self.xz)

    def corridor(self, margin: float) -> Any:
        L = self.le[:, [0, 2]] - self.rv * margin
        R = self.re[:, [0, 2]] + self.rv * margin
        k1 = (np.arange(self.n) + 1) % self.n
        quads = np.stack([L, L[k1], R[k1], R], axis=1)
        return shapely.union_all(shapely.convex_hull(shapely.multipoints(quads)))

    def near(self, p: np.ndarray, k: int = 6) -> tuple[np.ndarray, np.ndarray]:
        return self.tree.query(np.atleast_2d(p), k=min(k, self.n))

    def lateral_clear(self, p: np.ndarray, margin: float) -> bool:
        """True when xz point p is further than (side half width + margin) from every nearby station."""
        d, j = self.tree.query(p, k=min(12, self.n))
        for dj, jj in zip(np.atleast_1d(d), np.atleast_1d(j)):
            if dj > 60.0:
                continue
            lat = float(np.dot(p - self.xz[jj], self.rv[jj]))
            hw = self.hr[jj] if lat > 0 else self.hl[jj]
            along = abs(float(np.dot(p - self.xz[jj], np.array([self.rv[jj, 1], -self.rv[jj, 0]]))))
            if along < 3.0 and abs(lat) < hw + margin:
                return False
        return True


# ---------------------------------------------------------------------------
# Start line: grid boxes, painted line, light gantry
# ---------------------------------------------------------------------------

def _grid(ctx: Any, s_start: float) -> dict[str, Any]:
    track = ctx.track
    grid = ctx.bufs.get("Permanent_Track_StartGrid")
    if grid is None:
        return {"grid": "no Permanent_Track_StartGrid buffer"}
    pole = (ctx.overrides.get("markings") or {}).get("pole_side")
    pole_side = {"left": -1.0, "right": 1.0}.get(pole, POLE_SIDE)
    for k in range(GRID_SLOTS):
        fr = _frame(track, s_start - START_POLE_BEHIND_M - k * GRID_PITCH_M)
        side = pole_side if k % 2 == 0 else -pole_side
        hw = fr["hw_r"] if side > 0 else fr["hw_l"]
        lat = side * max(0.8, min(2.2, hw - 1.4))
        gc = fr["c"] + fr["rv"] * lat
        gc[1] = _y_at(fr, lat)
        gc = gc + fr["nm"] * 0.022
        yaw = math.atan2(fr["t"][0], fr["t"][2])
        grid.add_box(gc + fr["t"] * 2.1, 2.3, 0.015, 0.22, yaw)
        grid.add_box(gc - fr["rv"] * 1.05, 0.16, 0.015, 4.2, yaw)
        grid.add_box(gc + fr["rv"] * 1.05, 0.16, 0.015, 4.2, yaw)
    fr = _frame(track, s_start)
    yaw0 = math.atan2(fr["t"][0], fr["t"][2])
    mid = 0.5 * (fr["le"] + fr["re"])
    width = fr["hw_l"] + fr["hw_r"]
    grid.add_box(mid + fr["nm"] * 0.024, width, 0.015, 0.5, yaw0)
    return {"grid_slots": GRID_SLOTS, "start_line_s_m": round(s_start, 2), "pole_side": "right" if pole_side > 0 else "left"}


def _gantry(ctx: Any, s_start: float) -> dict[str, Any]:
    track = ctx.track
    gantry = ctx.bufs.get("Temporary_Track_StartGantry")
    lights = ctx.bufs.get("Temporary_Track_StartLights")
    if gantry is None or lights is None:
        return {"gantry": "no gantry buffers"}
    _reset(gantry)
    _reset(lights)
    fr = _frame(track, s_start + 4.0)
    yaw0 = math.atan2(fr["t"][0], fr["t"][2])
    r0 = fr["rv"]
    le, re = fr["le"], fr["re"]
    leg_l = le - r0 * 4.2
    # right leg: beyond the pit lane (the gantry spans track, pit wall and pit lane)
    pit = np.asarray(track.pit_xyz, dtype=np.float64)
    pit_hw = 0.5 * float(getattr(track, "pit_width_m", 10.4))
    leg_r = re + r0 * 2.0
    if len(pit) > 3:
        for _ in range(200):
            d = float(np.min(np.hypot(pit[:, 0] - leg_r[0], pit[:, 2] - leg_r[2])))
            far = float(np.dot(leg_r[[0, 2]] - fr["c"][[0, 2]], r0[[0, 2]]))
            if d > pit_hw + 1.8 and far > fr["hw_r"] + 2.0 * pit_hw:
                break
            leg_r = leg_r + r0 * 0.5
    ybar = 0.5 * (float(le[1]) + float(re[1]))
    top = ybar + 8.4
    for leg, yb in ((leg_l, float(le[1])), (leg_r, float(re[1]))):
        gy = min(yb, _ground(ctx, leg[0], leg[2]))
        h = top - gy + 0.3
        gantry.add_box(np.array([leg[0], gy - 0.3 + 0.5 * h, leg[2]]), 0.9, h, 0.9, yaw0, color=(0.24, 0.26, 0.30, 1))
    span = float(np.hypot(leg_r[0] - leg_l[0], leg_r[2] - leg_l[2]))
    bc = 0.5 * (leg_l + leg_r)
    gantry.add_box(np.array([bc[0], ybar + 7.6, bc[2]]), span + 1.2, 1.5, 1.6, yaw0, color=(0.18, 0.20, 0.24, 1))
    mid = 0.5 * (le + re)
    for p_i in range(-2, 3):
        lc = mid + r0 * (p_i * 1.45)
        lights.add_box(np.array([lc[0], ybar + 6.45, lc[2]]), 0.72, 0.95, 0.38, yaw0, color=(0.95, 0.12, 0.10, 1))
    lat_r = float(np.dot((leg_r - fr["c"])[[0, 2]], r0[[0, 2]]))
    return {"start_gantry_span_m": round(span, 2), "start_gantry_right_leg_lat_m": round(lat_r, 2)}


# ---------------------------------------------------------------------------
# Hotel over the track: wings, podium, bridge glazing, gridshell
# ---------------------------------------------------------------------------

def _extrude(buf: MeshBuf, poly: sgeom.Polygon, base: float, roof: float, cap: bool = True, uv_h: float = 3.6) -> None:
    ps = poly.simplify(0.5, preserve_topology=True)
    if ps.is_empty or ps.geom_type != "Polygon":
        ps = poly
    ps = sgeom.polygon.orient(ps, 1.0)
    co = list(ps.exterior.coords)
    u = 0.0
    for k in range(len(co) - 1):
        x0, z0 = co[k]
        x1, z1 = co[k + 1]
        sl = math.hypot(x1 - x0, z1 - z0)
        if sl < 0.3:
            continue
        un = u + sl / 4.0
        buf.add_quad([x1, base, z1], [x0, base, z0], [x0, roof, z0], [x1, roof, z1], (un, 0), (u, 0), (u, (roof - base) / uv_h), (un, (roof - base) / uv_h))
        u = un
    if cap:
        tri = shapely.delaunay_triangles(ps)
        for t in getattr(tri, "geoms", []):
            if not ps.buffer(0.05).contains(t.centroid):
                continue
            a = np.asarray(t.exterior.coords)[:3]
            p = [np.array([x, roof, z]) for x, z in a]
            n = np.cross(p[1] - p[0], p[2] - p[0])
            if n[1] < 0:
                p = [p[0], p[2], p[1]]
            buf.add(np.array(p, dtype=np.float32), np.tile(np.array([0, 1, 0], dtype=np.float32), (3, 1)),
                    np.array([[x / 8.0, z / 8.0] for x, _, z in p], dtype=np.float32), np.array([0, 1, 2]))


def _hotel_parts(ctx: Any) -> list[tuple[str, sgeom.Polygon, float, float | None]]:
    import pyarrow.parquet as pq
    import shapely.wkb as wkb
    out = []
    path = DATA_DIR / "building_part.parquet"
    if not path.is_file():
        return out
    for r in pq.read_table(path, columns=["id", "building_id", "height", "min_height", "geometry"]).to_pylist():
        if r.get("building_id") != HOTEL_ID:
            continue
        pid = str(r["id"])
        for q in _poly_xz(ctx, wkb.loads(r["geometry"])):
            out.append((pid, q, float(r.get("height") or 0.0), r.get("min_height")))
    out.sort(key=lambda t: t[0])
    return out


def _shell_grid(cx: float, cz: float, a: float, b: float, ang: float, y0: float, H: float, nu: int, nw: int) -> np.ndarray:
    """Pole-free free-form shell: square (u, w) in [-1, 1]^2 -> elliptical disk (Fong's smooth mapping), height a
    flat-topped profile y0 + H (1 - r^5)^(1/5) over a squircle plan. Grid lines are denser towards the rim (sin spacing) where the
    surface turns down. Returns P[nu + 1, nw + 1, 3]."""
    us = np.sin(0.5 * np.pi * np.linspace(-1.0, 1.0, nu + 1))
    ws = np.sin(0.5 * np.pi * np.linspace(-1.0, 1.0, nw + 1))
    U, Wg = np.meshgrid(us, ws, indexing="ij")
    dx = U * np.sqrt(np.clip(1.0 - 0.5 * Wg * Wg, 0.0, 1.0))
    dz = Wg * np.sqrt(np.clip(1.0 - 0.5 * U * U, 0.0, 1.0))
    r = np.clip(np.hypot(dx, dz), 0.0, 1.0)
    y = y0 + H * np.clip(1.0 - r ** 5, 0.0, 1.0) ** 0.2
    th = np.arctan2(dz, dx)
    c, s_ = np.cos(th), np.sin(th)
    ex = 2.0 / 4.0                                  # squircle plan (superellipse n = 4)
    lx = a * r * np.sign(c) * np.abs(c) ** ex
    lz = b * r * np.sign(s_) * np.abs(s_) ** ex
    ca, sa = math.cos(ang), math.sin(ang)
    return np.stack([cx + lx * ca - lz * sa, y, cz + lx * sa + lz * ca], axis=-1)


def _beam(buf: MeshBuf, p0: np.ndarray, p1: np.ndarray, w: float, out: np.ndarray | None = None) -> None:
    """Flat strut ribbon of width w between p0 and p1 lying in the shell surface (double-sided material)."""
    d = p1 - p0
    L = float(np.linalg.norm(d))
    if L < 1e-6:
        return
    d = d / L
    n = out if out is not None else np.array([0.0, 1.0, 0.0])
    side = np.cross(d, n)
    if np.linalg.norm(side) < 1e-6:
        side = np.cross(d, np.array([1.0, 0.0, 0.0]))
    side = side / np.linalg.norm(side) * (0.5 * w)
    buf.add_quad(p0 - side, p1 - side, p1 + side, p0 + side)


def _gridshell(ctx: Any, tk: _Track, frame_buf: MeshBuf, panel_buf: MeshBuf, poly: sgeom.Polygon, y0: float, H: float, tag: str) -> dict[str, Any]:
    mrr = poly.minimum_rotated_rectangle
    co = np.asarray(mrr.exterior.coords)[:4]
    e0, e1 = co[1] - co[0], co[2] - co[1]
    if np.hypot(*e0) < np.hypot(*e1):
        e0, e1 = e1, e0
    a = 0.5 * float(np.hypot(*e0)) + 8.0
    b = 0.5 * float(np.hypot(*e1)) + 8.0
    ang = math.atan2(e0[1], e0[0])
    cen = co.mean(axis=0)
    nu = int(np.clip(round(2 * a / 5.5), 12, 40)) // 2 * 2
    nw = int(np.clip(round(2 * b / 5.5), 8, 40)) // 2 * 2
    P = _shell_grid(float(cen[0]), float(cen[1]), a, b, ang, y0, H, nu, nw)
    # outward normal per node (finite differences across the grid)
    Pu = np.gradient(P, axis=0)
    Pw = np.gradient(P, axis=1)
    Nn = np.cross(Pu, Pw)
    Nn /= np.maximum(1e-9, np.linalg.norm(Nn, axis=-1))[..., None]
    radial = P - np.array([cen[0], y0 - H, cen[1]])
    flip = np.einsum("ijk,ijk->ij", Nn, radial) < 0
    Nn[flip] *= -1.0

    def ok(p: np.ndarray) -> bool:
        if tk.lateral_clear(p[[0, 2]], 2.0):
            return True
        _, j = tk.tree.query(p[[0, 2]])
        return float(p[1]) >= float(tk.top[int(j)]) + HOTEL_BRIDGE_CLEAR_M + 0.5

    good = np.array([[ok(P[i, j]) for j in range(nw + 1)] for i in range(nu + 1)])
    struts = panels = 0
    lift = 0.18
    # diagonal (diamond) lattice: (i, j) -> (i + 1, j +- 1)
    for i in range(nu):
        for j in range(nw + 1):
            for dj in (1, -1):
                j2 = j + dj
                if 0 <= j2 <= nw and good[i, j] and good[i + 1, j2]:
                    _beam(frame_buf, P[i, j] + Nn[i, j] * lift, P[i + 1, j2] + Nn[i + 1, j2] * lift, 0.36, Nn[i, j])
                    struts += 1
    # diamond panels centred on grid nodes (i, j): corners (i-1, j) (i, j+1) (i+1, j) (i, j-1)
    for i in range(1, nu):
        for j in range(1, nw):
            if (i + j) % 2:
                continue
            q = [(i - 1, j), (i, j + 1), (i + 1, j), (i, j - 1)]
            if not all(good[a_, b_] for a_, b_ in q) or _u(tag, i, j) > 0.86:
                continue
            p4 = [P[a_, b_] for a_, b_ in q]
            nrm = np.cross(p4[2] - p4[0], p4[3] - p4[1])
            if float(np.dot(nrm, Nn[i, j])) < 0:
                p4 = p4[::-1]
            panel_buf.add_quad(*p4)
            panels += 1
    # rim ring (square boundary -> ellipse rim at y0)
    rim = [(i, 0) for i in range(nu + 1)] + [(nu, j) for j in range(1, nw + 1)] + \
          [(i, nw) for i in range(nu - 1, -1, -1)] + [(0, j) for j in range(nw - 1, 0, -1)]
    for k in range(len(rim)):
        (i0, j0), (i1, j1) = rim[k], rim[(k + 1) % len(rim)]
        if good[i0, j0] and good[i1, j1]:
            _beam(frame_buf, P[i0, j0], P[i1, j1], 0.7, np.array([0.0, 1.0, 0.0]))
    return {"a_m": round(a, 1), "b_m": round(b, 1), "base_y": round(y0, 1), "height_m": round(H, 1), "grid": [nu, nw],
            "struts": struts, "panels": panels}


def _hotel(ctx: Any, tk: _Track) -> dict[str, Any]:
    parts = _hotel_parts(ctx)
    if not parts:
        return {"hotel": "no Overture building parts"}
    corr = tk.corridor(2.4 + 1.0)
    fac = MeshBuf()
    glass = MeshBuf()
    frame_buf, panel_buf = MeshBuf(), MeshBuf()
    over_glass = MeshBuf()
    stats: dict[str, Any] = {"wings": [], "gridshells": []}
    for pid, q, h, minh in parts:
        key = pid[:8]
        if key == HOTEL_BRIDGE_PART:
            # glaze the bridge block (the generic hotel overpass is the structure): facades at +- width/2 along
            # the track, between the wings, from road + clearance + 0.4 to road + 18 m
            c = np.array([q.centroid.x, q.centroid.y])
            _, j = tk.tree.query(c)
            road = float(tk.top[int(j)])
            base, roof = road + HOTEL_BRIDGE_CLEAR_M + 0.4, road + 18.2
            ring = q.buffer(0.6, join_style=2)
            _extrude(over_glass, ring, base, roof, cap=True, uv_h=4.5)
            stats["bridge_glass"] = {"base_above_road_m": round(base - road, 2), "top_above_road_m": round(roof - road, 2)}
            continue
        spec = HOTEL_PARTS.get(key)
        if spec is None:
            continue
        hh, role = spec
        clip = q.difference(corr)
        for piece in getattr(clip, "geoms", [clip]):
            if piece.geom_type != "Polygon" or piece.area < 30.0:
                continue
            r = np.asarray(piece.exterior.coords)
            gy = min(_ground(ctx, x, z) for x, z in r) - 0.4
            if role == "podium":
                _extrude(fac, piece, gy, gy + 0.4 + hh)
            else:
                _extrude(glass, piece, gy, gy + 0.4 + hh, uv_h=3.4)
                stats["wings"].append({"part": key, "area_m2": round(piece.area, 0), "height_m": hh})
                shell = _gridshell(ctx, tk, frame_buf, panel_buf, piece, gy + 10.4, hh - 3.0, key)
                stats["gridshells"].append({"part": key, **shell})
    ctx.emit("Permanent_Yasmarina_Hotel_Podium", fac, _mat(ctx, "YasHotelFacade"))
    ctx.emit("Permanent_Yasmarina_Hotel_Wings", glass, _mat(ctx, "YasHotelGlass"))
    ctx.emit("Permanent_Yasmarina_HotelOverpass_Glass", over_glass, _mat(ctx, "YasHotelGlass"))
    ctx.emit("Permanent_Yasmarina_Landmark_GridshellFrame", frame_buf, _mat(ctx, "YasGridshellFrame"))
    ctx.emit("Permanent_Yasmarina_Landmark_GridshellPanels", panel_buf, _mat(ctx, "YasGridshellPanel"))
    return stats


# ---------------------------------------------------------------------------
# Pit-exit tunnel enclosure and barrier closure over the crossing
# ---------------------------------------------------------------------------

def _pit_tunnel(ctx: Any, tk: _Track) -> dict[str, Any]:
    T = ctx.track
    P = np.asarray(T.pit_xyz, dtype=np.float64)
    tun = np.asarray(getattr(T, "pit_tunnel", np.zeros(0, bool)), dtype=bool)
    if len(P) < 4 or len(tun) != len(P) or not tun.any():
        return {"pit_tunnel": "none"}
    hw = 0.5 * float(getattr(T, "pit_width_m", 10.4))
    fwd = np.gradient(P[:, [0, 2]], axis=0)
    fwd /= np.maximum(1e-9, np.linalg.norm(fwd, axis=1))[:, None]
    right = np.c_[-fwd[:, 1], fwd[:, 0]]
    # Continue under the racing surface only when the roof fits below it.
    _, nearest = tk.tree.query(P[:, [0, 2]])
    clear = np.array([tk.lateral_clear(P[k, [0, 2]], hw + 0.6 + 2.0) for k in range(len(P))])
    enc = tun & (clear | (tk.c[nearest, 1] - P[:, 1] > 5.5))
    box = MeshBuf()
    head = MeshBuf()
    H = 4.4
    runs = []
    k = 0
    while k < len(P):
        if enc[k]:
            a = k
            while k + 1 < len(P) and enc[k + 1]:
                k += 1
            runs.append((a, k))
        k += 1
    s = np.r_[0.0, np.cumsum(np.hypot(*np.diff(P[:, [0, 2]], axis=0).T))]
    for a, b in runs:
        if b - a < 1:
            continue
        for k in range(a, b):
            for sg in (-1.0, 1.0):
                w0 = P[k] + np.r_[right[k, 0], 0, right[k, 1]] * (sg * (hw + 0.35))
                w1 = P[k + 1] + np.r_[right[k + 1, 0], 0, right[k + 1, 1]] * (sg * (hw + 0.35))
                _add_extruded_wall(box, w0, w1, -0.3, H + 0.6, 0.5, np.r_[right[k, 0], 0, right[k, 1]] * sg, 0.25, s[k], s[k + 1])
            # roof slab (top face and soffit)
            l0 = P[k] - np.r_[right[k, 0], 0, right[k, 1]] * (hw + 0.6)
            r0 = P[k] + np.r_[right[k, 0], 0, right[k, 1]] * (hw + 0.6)
            l1 = P[k + 1] - np.r_[right[k + 1, 0], 0, right[k + 1, 1]] * (hw + 0.6)
            r1 = P[k + 1] + np.r_[right[k + 1, 0], 0, right[k + 1, 1]] * (hw + 0.6)
            up_t = np.array([0.0, H + 0.6, 0.0])
            up_b = np.array([0.0, H, 0.0])
            box.add_quad(l0 + up_t, l1 + up_t, r1 + up_t, r0 + up_t)
            box.add_quad(r0 + up_b, r1 + up_b, l1 + up_b, l0 + up_b)
        # portal headwalls where the enclosure meets open air (the tunnel mouths)
        for e, nxt in ((a, a - 1), (b, b + 1)):
            if 0 <= nxt < len(P) and not tun[nxt]:
                rr = np.r_[right[e, 0], 0, right[e, 1]]
                ff = np.r_[fwd[e, 0], 0, fwd[e, 1]]
                c = P[e]
                yaw = math.atan2(ff[0], ff[2])
                # The entrance runs beside the main straight. Keep the coping
                # below road level and within the width of the tunnel walls.
                head.add_box(c + np.array([0.0, H + 0.4, 0.0]), 2 * hw + 1.6, 0.8, 0.9, yaw, color=(0.80, 0.80, 0.78, 1))
                for sg in (-1.0, 1.0):
                    wp = c + rr * (sg * (hw + 0.5))
                    head.add_box(wp + np.array([0.0, H / 2, 0.0]), 0.6, H + 0.2, 1.2, yaw, color=(0.80, 0.80, 0.78, 1))
                # Line the open ramps until they rise back to grade.
                step = nxt - e
                for k in range(e, 0 if step < 0 else len(P) - 1, step):
                    j = k + step
                    depth = tk.c[nearest[j], 1] - P[j, 1]
                    if depth < 0.45:
                        break
                    for sg in (-1.0, 1.0):
                        v = np.r_[right[k, 0], 0, right[k, 1]] * sg
                        w = np.r_[right[j, 0], 0, right[j, 1]] * sg
                        _add_extruded_wall(box, P[k] + v * (hw + 0.65), P[j] + w * (hw + 0.65),
                                           -0.3, min(H + 0.6, depth - 0.4), 0.24, v, 0.25, s[k], s[j])
    ctx.emit("Permanent_Yasmarina_PitTunnel_Box", box, "Concrete")
    ctx.emit("Permanent_Yasmarina_PitTunnel_Portals", head, "Concrete")
    return {"pit_tunnel_samples": int(tun.sum()), "enclosed_samples": int(enc.sum()), "runs": [[int(a), int(b)] for a, b in runs],
            "tunnel_length_m": round(float(s[np.flatnonzero(tun)[-1]] - s[np.flatnonzero(tun)[0]]), 1)}


def _barrier_offsets(ctx: Any, tk: _Track) -> dict[float, np.ndarray]:
    """Per-station barrier offsets exactly as environment._barriers resolves them (default + segments)."""
    from .. import overrides
    T = ctx.track
    bc = ctx.overrides.get("barriers") or {}
    off = {-1.0: np.full(tk.n, float(bc.get("offset_left_m", 7.0))), 1.0: np.full(tk.n, float(bc.get("offset_right_m", 7.0)))}
    res = overrides.Resolver(T.frame, tk.xz, np.asarray(T.station_s, dtype=np.float64), float(T.lap_length_m))
    for seg in bc.get("segments") or []:
        if "offset_m" not in seg:
            continue
        m = res.mask([seg])
        sd = seg.get("side", "both")
        for side in ((-1.0, 1.0) if sd == "both" else ((-1.0,) if sd == "left" else (1.0,))):
            off[side][np.asarray(m, dtype=bool)] = float(seg["offset_m"])
    return off


def _close_crossing_barriers(ctx: Any, tk: _Track) -> dict[str, Any]:
    T = ctx.track
    P = np.asarray(T.pit_xyz, dtype=np.float64)
    tun = np.asarray(getattr(T, "pit_tunnel", np.zeros(0, bool)), dtype=bool)
    # These walls follow the racing surface above the covered pit lane.
    conc = MeshBuf()
    if len(tun) != len(P) or not tun.any():
        return {"closed": 0}
    hw = 0.5 * float(getattr(T, "pit_width_m", 10.4))
    ptree = cKDTree(P[tun][:, [0, 2]])
    otree = cKDTree(P[~tun][:, [0, 2]]) if (~tun).any() else None
    offs = _barrier_offsets(ctx, tk)
    s = np.asarray(T.station_s, dtype=np.float64)
    h = float((ctx.overrides.get("barriers") or {}).get("height_m", 1.05))
    closed = 0
    for sd in (-1.0, 1.0):
        edge = tk.le if sd < 0 else tk.re
        rv3 = np.asarray(T.right_vec, dtype=np.float64)
        B = edge + rv3 * (sd * offs[sd])[:, None]
        d, _ = ptree.query(B[:, [0, 2]])
        hit = d < hw + 1.2 + 1.0
        if otree is not None:
            # never inside the open (QA-checked) pit corridor: hw + 0.5 m + wall thickness + margin
            d_o, _ = otree.query(B[:, [0, 2]])
            hit &= d_o > hw + 0.5 + 0.5 + 0.6
        for i in np.flatnonzero(hit):
            j = (i + 1) % tk.n
            if not hit[j]:
                continue
            _add_extruded_wall(conc, B[i], B[j], 0.0, h, 0.48, rv3[i] * sd, 0.25, float(s[i]), float(s[i]) + float(np.hypot(*(B[j] - B[i])[[0, 2]])))
            closed += 1
    ctx.emit("Temporary_Yasmarina_PitTunnel_TrackWalls", conc, "Concrete")
    return {"closed_barrier_segments": closed}


# ---------------------------------------------------------------------------
# Theme-park red roof
# ---------------------------------------------------------------------------

def _red_roof(ctx: Any, polys: list[sgeom.Polygon]) -> dict[str, Any]:
    if not polys:
        return {"red_roof": "not claimed"}
    poly = shapely.union_all(polys)
    # whole footprint (it lies mostly north of the venue terrain; it is the skyline landmark seen from T5-T7)
    poly = max(getattr(poly, "geoms", [poly]), key=lambda g: g.area) if not poly.is_empty else poly
    if poly.is_empty or poly.geom_type != "Polygon" or poly.area < 500:
        return {"red_roof": "outside the terrain"}
    poly = poly.simplify(2.0, preserve_topology=True)
    H, eave, ramp = 40.0, 7.0, 90.0
    xmin, zmin, xmax, zmax = poly.bounds
    gx = np.arange(xmin, xmax, 10.0)
    gz = np.arange(zmin, zmax, 10.0)
    XX, ZZ = np.meshgrid(gx, gz)
    pts = np.c_[XX.ravel(), ZZ.ravel()]
    inside = shapely.contains_xy(poly.buffer(-3.0), pts[:, 0], pts[:, 1])
    ring = np.asarray(poly.exterior.coords)[:-1]
    dense = []
    for a, b in zip(ring, np.roll(ring, -1, axis=0)):
        L = float(np.hypot(*(b - a)))
        for t in np.linspace(0.0, 1.0, max(2, int(L / 8.0)), endpoint=False):
            dense.append(a + (b - a) * t)
    dense = np.asarray(dense)
    P2 = np.vstack([dense, pts[inside]])
    bd = poly.exterior
    dist = np.array([bd.distance(sgeom.Point(p)) for p in P2])
    gy = np.array([_ground(ctx, x, z) for x, z in P2])
    base = float(np.min(gy[: len(dense)]))
    t = np.clip(dist / ramp, 0.0, 1.0)
    Y = base + eave + (H - eave) * (1.0 - (1.0 - t) ** 2.2)
    tri = Delaunay(P2)
    roof = MeshBuf()
    cen = P2[tri.simplices].mean(axis=1)
    keep = shapely.contains_xy(poly, cen[:, 0], cen[:, 1])
    V = np.c_[P2[:, 0], Y, P2[:, 1]].astype(np.float32)
    simp = tri.simplices[keep]
    fn = np.cross(V[simp[:, 1]] - V[simp[:, 0]], V[simp[:, 2]] - V[simp[:, 0]])
    flip = fn[:, 1] < 0
    simp[flip] = simp[flip][:, [0, 2, 1]]
    nrm = np.zeros_like(V)
    fn = np.cross(V[simp[:, 1]] - V[simp[:, 0]], V[simp[:, 2]] - V[simp[:, 0]])
    for c in range(3):
        np.add.at(nrm, simp[:, c], fn)
    nrm /= np.maximum(1e-9, np.linalg.norm(nrm, axis=1))[:, None]
    roof.add(V, nrm.astype(np.float32), (P2 / 20.0).astype(np.float32), simp.reshape(-1).astype(np.int64))
    # low eave wall around the footprint
    nd = len(dense)
    for k in range(nd):
        a, b = dense[k], dense[(k + 1) % nd]
        roof.add_quad([b[0], base - 0.5, b[1]], [a[0], base - 0.5, a[1]], [a[0], float(Y[k]), a[1]], [b[0], float(Y[(k + 1) % nd]), b[1]])
    ctx.emit("Permanent_Yasmarina_Landmark_RedRoof", roof, _mat(ctx, "YasRedRoof"))
    return {"red_roof_area_m2": round(poly.area, 0), "red_roof_height_m": H}


# ---------------------------------------------------------------------------
# Sail canopies along the main straight
# ---------------------------------------------------------------------------

def _sails(ctx: Any, tk: _Track, polys: dict[str, list[sgeom.Polygon]]) -> dict[str, Any]:
    buf = MeshBuf()
    stats = {}
    corr = tk.corridor(3.0)
    for key, base_h, peak in ((MAIN_STAND_ID, None, 7.0),):
        ps = polys.get(key) or []
        if not ps:
            continue
        poly = shapely.union_all(ps).difference(corr)
        poly = max(getattr(poly, "geoms", [poly]), key=lambda g: g.area)
        if poly.is_empty or poly.geom_type != "Polygon":
            continue
        mrr = poly.minimum_rotated_rectangle
        co = np.asarray(mrr.exterior.coords)[:4]
        e0, e1 = co[1] - co[0], co[2] - co[1]
        if np.hypot(*e0) < np.hypot(*e1):
            co = np.roll(co, -1, axis=0)
            e0, e1 = co[1] - co[0], co[2] - co[1]
        L, D = float(np.hypot(*e0)), float(np.hypot(*e1))
        u, w = e0 / L, e1 / D
        r = np.asarray(poly.exterior.coords)
        gy = min(_ground(ctx, x, z) for x, z in r)
        if base_h is None:
            tiers = int(np.clip(round(D / 2.1), 2, 14))
            base_h = 1.4 + (tiers - 1) * 1.45 + 4.6
        y0 = gy + base_h
        mod = 15.0
        nmod = max(1, int(L // mod))
        step = L / nmod
        made = 0
        for k in range(nmod):
            a0 = co[0] + u * (k * step)
            c00, c10 = a0, a0 + u * step
            c01, c11 = a0 + w * D, a0 + u * step + w * D
            pk = a0 + u * (0.5 * step) + w * (0.5 * D)
            if not poly.buffer(4.0).contains(sgeom.Point(pk)):
                continue
            corners = [np.array([p[0], y0, p[1]]) for p in (c00, c10, c11, c01)]
            top = np.array([pk[0], y0 + peak, pk[1]])
            for i in range(4):
                buf.add_quad(corners[i], corners[(i + 1) % 4], top, top)
            made += 1
        stats[key[:8]] = {"modules": made, "base_m": round(base_h, 1)}
    ctx.emit("Permanent_Yasmarina_SailCanopies", buf, "StadiumRoof")
    return stats


# ---------------------------------------------------------------------------
# Marina: pontoons and yachts
# ---------------------------------------------------------------------------

def _osm_pier(ctx: Any) -> list[sgeom.Polygon]:
    if not OSM_CACHE.is_file():
        return []
    d = json.loads(OSM_CACHE.read_text())
    out = []
    for f in d.get("piers", []):
        ll = np.asarray(f, dtype=np.float64)
        x, z = ctx.frame.lonlat_to_xz(ll[:, 0], ll[:, 1])
        q = sgeom.Polygon(np.c_[x, z])
        if not q.is_valid:
            q = q.buffer(0)
        out.extend([g for g in getattr(q, "geoms", [q]) if g.area > 10])
    return out


def _water_level(ctx: Any, x: float, z: float) -> float | None:
    buf = ctx.bufs.get("Permanent_Water")
    if buf is None or not buf.pos:
        return None
    V = np.vstack(buf.pos)
    d = np.hypot(V[:, 0] - x, V[:, 2] - z)
    k = int(np.argmin(d))
    return float(V[k, 1]) if d[k] < 400 else None


def _marina(ctx: Any, tk: _Track) -> dict[str, Any]:
    import pyarrow.parquet as pq
    import shapely.wkb as wkb
    piers = _osm_pier(ctx)
    wpath = DATA_DIR / "water.parquet"
    if not piers or not wpath.is_file():
        return {"marina": "no piers/water"}
    region = shapely.union_all(piers).envelope.buffer(160.0)
    wp = []
    for r in pq.read_table(wpath, columns=["geometry"]).to_pylist():
        for q in _poly_xz(ctx, wkb.loads(r["geometry"])):
            q = q.intersection(region)
            for g in getattr(q, "geoms", [q]):
                if g.geom_type == "Polygon" and g.area > 200:
                    wp.append(g)
    if not wp:
        return {"marina": "no water near the piers"}
    water = shapely.union_all(wp)
    pier_u = shapely.union_all(piers)
    deck = MeshBuf()
    hull, deckb, glass = MeshBuf(), MeshBuf(), MeshBuf()
    stats = {"pontoon_polys": 0, "yachts": 0}
    for pi, p in enumerate(sorted(piers, key=lambda g: (round(g.centroid.x, 1), round(g.centroid.y, 1)))):
        lvl = _water_level(ctx, p.centroid.x, p.centroid.y)
        if lvl is None:
            continue
        top = lvl + 0.55
        _extrude(deck, p, lvl - 0.2, top, cap=True, uv_h=1.0)
        stats["pontoon_polys"] += 1
    placed: list[tuple[float, float, float]] = []
    ring_pts = []
    for p in piers:
        for ring in [p.exterior]:
            co = np.asarray(ring.coords)
            for a, b in zip(co[:-1], co[1:]):
                L = float(np.hypot(*(b - a)))
                for t in np.arange(4.0, L - 4.0, 11.0):
                    ring_pts.append((a + (b - a) * (t / L), (b - a) / L))
    for k, (q, tdir) in enumerate(ring_pts):
        nrm = np.array([tdir[1], -tdir[0]])
        if pier_u.contains(sgeom.Point(q + nrm * 2.0)):
            nrm = -nrm
        if not water.contains(sgeom.Point(q + nrm * 3.0)):
            continue
        if _u("yas_berth", round(q[0], 1), round(q[1], 1)) > 0.5:
            continue
        sail = _u("yas_sail", k) < 0.22
        ylen = 12.0 + 26.0 * _u("yas_len", k) ** 1.6 if not sail else 11.0 + 8.0 * _u("yas_len", k)
        c = q + nrm * (0.5 * ylen + 1.2)
        foot = sgeom.Point(c).buffer(0.5 * ylen * 0.55)
        if not water.contains(foot):
            continue
        if float(tk.tree.query(c)[0]) < 22.0 + 0.5 * ylen:
            continue
        if any(math.hypot(c[0] - x, c[1] - z) < r + 0.5 * ylen * 0.45 for x, z, r in placed):
            continue
        lvl = _water_level(ctx, c[0], c[1])
        if lvl is None:
            continue
        yaw = math.atan2(-nrm[0], -nrm[1])  # bow towards the pontoon? stern-to: bow points away
        yaw = math.atan2(nrm[0], nrm[1])
        _add_superyacht(hull, deckb, glass, float(c[0]), lvl + 0.15, float(c[1]), ylen, yaw, is_sailboat=sail)
        placed.append((float(c[0]), float(c[1]), 0.5 * ylen * 0.45))
        stats["yachts"] += 1
    ctx.emit("Temporary_Yasmarina_Pontoons", deck, _mat(ctx, "YasPontoon"))
    ctx.emit("Temporary_Yasmarina_Superyachts_Hull", hull, "YachtWhite")
    ctx.emit("Temporary_Yasmarina_Superyachts_Deck", deckb, "TeakDeck")
    ctx.emit("Temporary_Yasmarina_Superyachts_Glass", glass, "GlassDark")
    return stats


# ---------------------------------------------------------------------------
# Kerb blue band (YAS-10): a painted blue strip behind every automatic kerb (outside the drain channel)
# ---------------------------------------------------------------------------

def _runs(mask: np.ndarray) -> list[np.ndarray]:
    n = len(mask)
    if mask.all():
        return [np.arange(n)]
    if not mask.any():
        return []
    start = int(np.flatnonzero(~mask)[0])
    order = (np.arange(n) + start) % n
    m = mask[order]
    out, cur = [], []
    for k, v in zip(order, m):
        if v:
            cur.append(k)
        elif cur:
            out.append(np.array(cur))
            cur = []
    if cur:
        out.append(np.array(cur))
    return out


def _kerb_band(ctx: Any, tk: _Track) -> dict[str, Any]:
    T = ctx.track
    kc = ctx.overrides.get("kerbs") or {}
    if not kc.get("auto", True):
        return {"kerb_band_m": 0.0}
    kd = {"width_m": 0.95}
    kd.update(kc.get("default") or {})
    w = float(kd["width_m"])
    thr = float(kc.get("auto_min_curvature", 0.0085))
    curv = np.asarray(T.curvature, dtype=np.float64)
    rv = np.asarray(T.right_vec, dtype=np.float64)
    nm = np.asarray(T.normal, dtype=np.float64)
    buf = MeshBuf()
    total = 0.0
    u0, u1 = w + 0.32, w + 0.32 + 0.75
    for run in _runs(np.abs(curv) > thr):
        if len(run) < 3:
            continue
        for sd in (-1.0, 1.0):
            openm = np.asarray(T.open_right if sd > 0 else T.open_left, dtype=bool)
            edge = tk.re if sd > 0 else tk.le
            for k in range(len(run) - 1):
                i, j = run[k], run[k + 1]
                if openm[i] or openm[j]:
                    continue
                a0 = edge[i] + rv[i] * (sd * u0) + nm[i] * 0.022
                a1 = edge[j] + rv[j] * (sd * u0) + nm[j] * 0.022
                b0 = edge[i] + rv[i] * (sd * u1) + nm[i] * 0.022
                b1 = edge[j] + rv[j] * (sd * u1) + nm[j] * 0.022
                q = [a0, a1, b1, b0]
                if float(np.cross(q[1] - q[0], q[3] - q[0])[1]) < 0:
                    q = q[::-1]
                buf.add_quad(*q)
                total += float(np.hypot(*(a1 - a0)[[0, 2]]))
    if "KerbBand" not in ctx.glb.materials:
        ctx.glb.mat("KerbBand", color=(0.03, 0.16, 0.55), rough=0.62)
    ctx.emit("Permanent_Track_Kerbs_Band", buf, "KerbBand")
    return {"kerb_band_m": round(total, 0)}


# ---------------------------------------------------------------------------
# Hooks
# ---------------------------------------------------------------------------

def _curved_stands(ctx: Any, tk: _Track) -> dict[str, int]:
    """Keep the wraparound grandstands open towards the track and follow their measured eaves."""
    concrete = ctx.B("Temporary_Grandstands", "Concrete")
    seats = ctx.B("Temporary_Spectators", "Spectators")
    membrane = MeshBuf()
    corr = tk.corridor(3.0)
    made = {}
    for bid, pairs in CURVED_STANDS.items():
        shapes = ctx.state.get("claimed", {}).get(bid, [])
        if not shapes:
            continue
        points = np.array([[_xz(ctx, ll) for ll in pair] for pair in pairs])
        base = min(_ground(ctx, *p) for p in points.reshape(-1, 2))
        tiers = 13 if bid.startswith("38fe") else 11
        eave = base + 1.45 * tiers + 4.2
        modules = 0
        for start, end in zip(points[:-1], points[1:]):
            count = max(1, round(np.linalg.norm(end[0] - start[0]) / 14.0))
            edges = np.linspace(start, end, count + 1)
            for (a, d), (b, c) in zip(edges[:-1], edges[1:]):
                footprint = sgeom.Polygon([a, b, c, d])
                if not footprint.is_valid or footprint.intersects(corr):
                    continue
                ctx.occupy(footprint)
                # Order the leading edge so the risers and the seats face the track.
                if footprint.exterior.is_ccw:
                    a, b, c, d = b, a, d, c

                def at(p, y):
                    return np.array([p[0], y, p[1]])

                for i in range(tiers):
                    near, far = i / tiers, (i + 1) / tiers
                    p, q = a + (d-a) * near, b + (c-b) * near
                    r, t = b + (c-b) * far, a + (d-a) * far
                    y = base + 1.45 * (i+1)
                    lo = y - 1.45 if i else base - .5
                    concrete.add_quad(at(p, y), at(q, y), at(r, y), at(t, y))
                    concrete.add_quad(at(p, lo), at(q, lo), at(q, y), at(p, y))
                    for u, v in ((t, p), (q, r)):
                        concrete.add_quad(at(u, base-.5), at(v, base-.5), at(v, y), at(u, y))
                    span = float(np.linalg.norm(q-p)) / 14.0
                    seats.add_quad(at(p, y+.02), at(q, y+.02), at(r, y+1.40), at(t, y+1.40),
                                   (0, 0), (span, 0), (span, .22), (0, .22))
                concrete.add_quad(at(c, base-.5), at(d, base-.5), at(d, y), at(c, y))
                corners = [at(p, eave) for p in (a, b, c, d)]
                peak = at(.25 * (a+b+c+d), eave+4.8)
                for u, v in zip(corners, corners[1:] + corners[:1]):
                    membrane.add_quad(u, v, peak, peak)
                    membrane.add_quad(v, u, peak, peak)
                support = .5 * (c+d)
                concrete.add_cylinder(at(support, y-.3), at(support, eave), .28, .19, 8)
                modules += 1
        made[bid[:8]] = modules
    ctx.emit("Permanent_Yasmarina_CurvedCanopies", membrane, "StadiumRoof")
    return made


def claim_building(ctx: Any, poly: sgeom.Polygon, row: dict) -> bool:
    bid = str(row.get("id") or "")
    if bid in (HOTEL_ID, ROOF_ID) or bid in CURVED_STANDS:
        ctx.state.setdefault("claimed", {}).setdefault(bid, []).append(poly)
        return True
    if bid in (MAIN_STAND_ID, PIT_BUILDING_ID):
        ctx.state.setdefault("footprints", {}).setdefault(bid, []).append(poly)
    return False


def build(ctx: Any) -> None:
    tk = _Track(ctx)
    stats: dict[str, Any] = {}
    s_start = _s_of(ctx.track, _xz(ctx, START_LL))
    stats.update(_grid(ctx, s_start))
    stats.update(_gantry(ctx, s_start))
    stats["hotel"] = _hotel(ctx, tk)
    stats["pit_tunnel"] = _pit_tunnel(ctx, tk)
    stats["crossing_barriers"] = _close_crossing_barriers(ctx, tk)
    claimed = ctx.state.get("claimed", {})
    stats["red_roof"] = _red_roof(ctx, claimed.get(ROOF_ID, []))
    stats["sails"] = _sails(ctx, tk, ctx.state.get("footprints", {}))
    stats["curved_stands"] = _curved_stands(ctx, tk)
    stats["marina"] = _marina(ctx, tk)
    stats["kerb_band"] = _kerb_band(ctx, tk)
    ctx.state["stats"] = stats
    print(f"[venues.yasmarina] {json.dumps(stats, default=str)[:1500]}")


def extra_instances(ctx: Any, add: Any, rng: Any) -> None:
    """Palms along the OSM tree rows (natural=tree_row) around the circuit, every ~9 m (crc32 jitter)."""
    if not OSM_CACHE.is_file():
        return
    d = json.loads(OSM_CACHE.read_text())
    for wi, line in enumerate(d.get("tree_rows", [])):
        ll = np.asarray(line, dtype=np.float64)
        x, z = ctx.frame.lonlat_to_xz(ll[:, 0], ll[:, 1])
        P = np.c_[x, z]
        seg = np.hypot(*np.diff(P, axis=0).T)
        cum = np.r_[0.0, np.cumsum(seg)]
        for t in np.arange(2.0, cum[-1], 9.0):
            k = int(np.clip(np.searchsorted(cum, t, side="right") - 1, 0, len(seg) - 1))
            f = (t - cum[k]) / max(1e-9, seg[k])
            p = P[k] + (P[k + 1] - P[k]) * f
            yaw = 2 * math.pi * _u("yas_palm", wi, round(t, 1))
            sc = 0.85 + 0.35 * _u("yas_palm_s", wi, round(t, 1))
            add("Palm", float(p[0]), float(p[1]), yaw, sc)
