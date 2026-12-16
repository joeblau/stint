"""Las Vegas bespoke venue structures (W2-lasvegas, 2026-12-14).

Placed from data (OSM relation 16696508, Overture building footprints), never from lap fractions:

  * Start line, grid and gantry (LV-11 follow-up of the control-line roll): station 0 is the FIA control line
    (OSM node 13016217985 raceway=finish, just after T17). The start line is OSM node 13016217986
    (raceway=start), 92 m further on. The 22-slot grid (pole right, 8 m stagger) and a cantilever light gantry
    are placed from separate surveyed anchors.
  * Arena sphere (LV-01/02): high-tessellation truncated sphere, 157 m diameter, 112 m tall (centre 33.5 m above
    grade), at the Overture footprint centroid 579c1e8d (the footprint itself is excluded from the extrusion).
    Material 'SphereLED' includes the display's own light for the night race.
  * Half-scale lattice tower (LV-02): four curved lattice legs, base arches, two platforms and a spire at the
    Overture footprint c10ba3b7 (165 m, base square from its minimum rotated rectangle).
  * Balloon sign (LV-02): plain sphere on a pedestal at Overture be0bb166 (46 m). No lettering.
  * Observation wheel (LV-02): 158.5 m overall (cabin to cabin), 167.6 m top at the NAIP-measured hub (the attraction is only a
    land_use polygon in Overture): double rim truss, cable spokes, 28 spherical glass cabins outside the rim and
    an A-frame support on the east side. Wheel plane north-south (NAIP 2024 rim ellipse).
  * Lake balustrade (LV-12): stone balustrade (wall, cap rail, piers every 6 m) along the Strip-facing shore of
    the ornamental lake (Overture water d0adf310), the part within 60 m of the track.
  * Pit building roof cover: the NAIP orthophoto shows a painted series logo on the south-west half of the
    pit building roof (Overture 25539e2f); a plain membrane slab 6 cm above the generic roof cap hides it
    (red-paint pixels measured at -147..-3 m along the building axis from the footprint centroid).

Mesh names (new): Permanent_Lasvegas_Sphere, Permanent_Lasvegas_SpherePlinth, Permanent_Lasvegas_LatticeTower,
Permanent_Lasvegas_Balloon, Permanent_Lasvegas_PitRoofCover, Permanent_Lasvegas_Wheel, Permanent_Lasvegas_LakeBalustrade. The wheel cabins keep the wave-1 mesh name
Permanent_Lasvegas_Landmark_Accent (wave 1 used it for the misplaced generic landmark; landmarks[] is now empty).
Replaced shared buffers: Temporary_Track_StartGantry, Temporary_Track_StartLights.
Generic forms only: no names, logos or lettering.
"""
from __future__ import annotations

import json
import math
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import shapely
import shapely.geometry as sgeom
import shapely.wkb as wkb
from scipy.spatial import cKDTree

from ..coords import DATA_DIR
from ..environment import MeshBuf, _triangulate_polygon_xz

SPHERE_LL = (-115.1620674, 36.121244)           # Overture 579c1e8d centroid
SPHERE_R, SPHERE_TOP = 78.5, 112.0              # 157 m wide, 112 m tall
TOWER_LL = (-115.1721358, 36.1124674)           # Overture c10ba3b7 centroid
TOWER_H, TOWER_HALF, TOWER_ROT_DEG = 165.0, 27.5, 43.6   # footprint MRR 57.4 x 54.9 m at -136.4 deg
BALLOON_LL = (-115.1725334, 36.1114042)         # Overture be0bb166 centroid
BALLOON_TOP, BALLOON_R = 46.0, 10.5
LAKE_WATER_ID = "d0adf310-b7bb-31c1-94e9-ee847643396a"
WHEEL_LL = (-115.168211, 36.117700)              # hub ground point (NAIP 2024-05-16 support structure)
WHEEL_R, WHEEL_TOP, WHEEL_CABINS = 79.25, 167.6, 28
PIT_BUILDING_ID = "25539e2f-6515-4739-826f-f52e664c7f89"
PIT_BUILDING_H = 19.5                             # buildings.height_overrides
LOGO_ALONG_M = (-151.0, 2.0)                      # along the footprint long axis (towards NE) from its centroid

MATERIAL_OVERRIDES: dict[str, dict] = {}


class _Lap:
    def __init__(self, ctx: Any) -> None:
        T = ctx.track
        self.T = T
        self.c = np.asarray(T.center, dtype=np.float64)
        self.xz = self.c[:, [0, 2]]
        self.n = len(self.c)
        self.s = np.asarray(T.station_s, dtype=np.float64)
        self.lap = float(T.lap_length_m)
        self.t = np.asarray(T.tangent, dtype=np.float64)
        self.nm = np.asarray(T.normal, dtype=np.float64)
        self.rv3 = np.asarray(T.right_vec, dtype=np.float64)
        self.hw_l = np.asarray(T.half_width_l, dtype=np.float64)
        self.hw_r = np.asarray(T.half_width_r, dtype=np.float64)
        self.le = np.asarray(T.left_edge, dtype=np.float64)
        self.re = np.asarray(T.right_edge, dtype=np.float64)
        self.tree = cKDTree(self.xz)
        P = np.asarray(T.pit_xyz, dtype=np.float64).reshape(-1, 3)
        self.pit_line = sgeom.LineString(P[:, [0, 2]]) if len(P) >= 2 else None
        self.pit_hw = 0.5 * float(getattr(T, "pit_width_m", 10.0) or 10.0)

    def at(self, s_m: float) -> tuple[int, int, float]:
        s_m = float(s_m) % self.lap
        i = int(np.searchsorted(self.s, s_m, side="right") - 1) % self.n
        j = (i + 1) % self.n
        s1 = self.s[j] if j > 0 else self.lap
        f = float(np.clip((s_m - self.s[i]) / max(1e-9, s1 - self.s[i]), 0.0, 1.0))
        return i, j, f

    def frame_at(self, s_m: float) -> dict[str, Any]:
        i, j, f = self.at(s_m)

        def L(a: np.ndarray) -> Any:
            return a[i] * (1.0 - f) + a[j] * f

        t, nm, rv = L(self.t), L(self.nm), L(self.rv3)
        return {"i": i, "c": L(self.c), "t": t / max(1e-9, np.linalg.norm(t)), "rv": rv / max(1e-9, np.linalg.norm(rv)),
                "nm": nm / max(1e-9, np.linalg.norm(nm)), "hw_l": float(L(self.hw_l)), "hw_r": float(L(self.hw_r)),
                "yl": float(L(self.le[:, 1])), "yr": float(L(self.re[:, 1]))}

    @staticmethod
    def frame_y(fr: dict[str, Any], lat: float) -> float:
        cy = float(fr["c"][1])
        if lat < 0:
            return cy + (fr["yl"] - cy) * min(1.0, -lat / max(0.1, fr["hw_l"]))
        return cy + (fr["yr"] - cy) * min(1.0, lat / max(0.1, fr["hw_r"]))

    def s_of_xz(self, x: float, z: float) -> float:
        _, i = self.tree.query([x, z])
        i = int(i)
        best = None
        for a in ((i - 1) % self.n, i):
            b = (a + 1) % self.n
            p0, p1 = self.xz[a], self.xz[b]
            d = p1 - p0
            u = float(np.clip(np.dot(np.array([x, z]) - p0, d) / max(1e-9, float(np.dot(d, d))), 0.0, 1.0))
            q = p0 + d * u
            dist = float(np.hypot(*(np.array([x, z]) - q)))
            s1 = self.s[b] if b > 0 else self.lap
            sv = self.s[a] + u * (s1 - self.s[a])
            if best is None or dist < best[0]:
                best = (dist, sv)
        return float(best[1]) % self.lap

    def clearance(self, x: float, z: float) -> float:
        """Distance from (x, z) to the nearest track edge (negative = on the asphalt)."""
        d, i = self.tree.query([x, z])
        i = int(i)
        return float(d) - float(max(self.hw_l[i], self.hw_r[i]))


def _ground(ctx: Any, x: float, z: float) -> float:
    if ctx.terrain_y is not None:
        try:
            v = float(np.asarray(ctx.terrain_y(np.array([x]), np.array([z]))).reshape(-1)[0])
            if math.isfinite(v):
                return v
        except Exception:  # noqa: BLE001
            pass
    return float(np.asarray(ctx.elev.sample(np.array([x]), np.array([z]))).reshape(-1)[0])


def _beam(buf: MeshBuf, p0: Any, p1: Any, r: float, color, segs: int = 6) -> None:
    buf.add_cylinder(np.asarray(p0, dtype=np.float64), np.asarray(p1, dtype=np.float64), r, r, segs, color=color)


# ---------------------------------------------------------------------------------------------------------
# Start line, grid and cantilever gantry
# ---------------------------------------------------------------------------------------------------------
def _build_start(ctx: Any, lp: _Lap) -> dict[str, Any]:
    if "Permanent_Track_StartGrid" not in ctx.bufs:
        return {"skipped": "no generic grid buffer"}
    mk = ctx.overrides["markings"]
    # Share the painted start and gantry stations with grid paint, film QA and provenance.
    s_start = ctx.builder.start_line_s
    s_gantry = ctx.builder.gantry_s
    first = float(mk["first_slot_m"])
    nslots = int(mk["grid_slots"])
    pitch = float(mk["grid_pitch_m"])
    gantry, lights = MeshBuf(), MeshBuf()
    s_g = s_gantry
    fr = lp.frame_at(s_g)
    t2 = fr["t"][[0, 2]] / max(1e-9, float(np.hypot(fr["t"][0], fr["t"][2])))
    r2 = fr["rv"][[0, 2]] / max(1e-9, float(np.hypot(fr["rv"][0], fr["rv"][2])))
    c2 = fr["c"][[0, 2]]
    setback = max(1.5, float(mk.get("gantry_setback_m", 3.75)))
    leg = c2 + r2 * (fr["hw_r"] + setback + 0.45)
    tip = c2 - r2 * (fr["hw_l"] - 0.8)
    ybar = max(fr["yl"], fr["yr"], float(fr["c"][1]))
    beam_lo, beam_hi = ybar + 6.2, ybar + 7.5
    yawg = math.atan2(t2[0], t2[1])
    steel = (0.16, 0.17, 0.19, 1)
    g0 = _ground(ctx, leg[0], leg[1]) - 0.3
    for cx_, cz_ in ((-0.55, -0.55), (0.55, -0.55), (0.55, 0.55), (-0.55, 0.55)):
        q = leg + r2 * cx_ + t2 * cz_
        gantry.add_box(np.array([q[0], 0.5 * (g0 + beam_hi), q[1]]), 0.22, beam_hi - g0, 0.22, yawg, color=steel)
    yy = g0 + 1.2
    while yy < beam_hi - 0.3:
        for ea, eb in (((-0.55, -0.55), (0.55, -0.55)), ((-0.55, 0.55), (0.55, 0.55)), ((-0.55, -0.55), (-0.55, 0.55)), ((0.55, -0.55), (0.55, 0.55))):
            qa, qb = leg + r2 * ea[0] + t2 * ea[1], leg + r2 * eb[0] + t2 * eb[1]
            _beam(gantry, [qa[0], yy, qa[1]], [qb[0], yy + 0.6, qb[1]], 0.05, steel, segs=4)
        yy += 1.2
    span = float(np.hypot(*(leg - tip)))
    bc = 0.5 * (leg + tip)
    for dy in (beam_lo + 0.08, beam_hi - 0.08):
        for dt in (-0.6, 0.6):
            q = bc + t2 * dt
            gantry.add_box(np.array([q[0], dy, q[1]]), 0.18, 0.18, span + 0.8, math.atan2(r2[0], r2[1]), color=steel)
    npan = max(4, int(round(span / 1.6)))
    for k in range(npan + 1):
        p = tip + (leg - tip) * (k / npan)
        for dt in (-0.6, 0.6):
            q = p + t2 * dt
            _beam(gantry, [q[0], beam_lo + 0.08, q[1]], [q[0], beam_hi - 0.08, q[1]], 0.05, steel, segs=4)
            if k < npan:
                q2 = tip + (leg - tip) * ((k + 1) / npan) + t2 * dt
                lo, hi = (q, q2) if k % 2 == 0 else (q2, q)
                _beam(gantry, [lo[0], beam_lo + 0.08, lo[1]], [hi[0], beam_hi - 0.08, hi[1]], 0.04, steel, segs=4)
    panel_c = c2 - t2 * 0.95
    gantry.add_box(np.array([panel_c[0], 0.5 * (beam_lo + beam_hi), panel_c[1]]), 5.6, beam_hi - beam_lo, 0.3, yawg, color=(0.04, 0.04, 0.05, 1))
    for row_y in (beam_lo + 0.40, beam_lo + 0.95):
        for p_i in range(-2, 3):
            q = panel_c + r2 * (p_i * 1.05) - t2 * 0.2
            lights.add_box(np.array([q[0], row_y, q[1]]), 0.42, 0.42, 0.12, yawg, color=(0.95, 0.12, 0.10, 1))
    ctx.bufs["Temporary_Track_StartGantry"] = gantry
    ctx.bufs["Temporary_Track_StartLights"] = lights
    return {"s_start_m": round(s_start, 2), "s_gantry_m": round(s_g % lp.lap, 2), "gantry_span_m": round(span, 2),
            "beam_bottom_above_road_m": round(beam_lo - ybar, 2), "grid_last_slot_s_m": round((s_start - first - (nslots - 1) * pitch) % lp.lap, 1)}


# ---------------------------------------------------------------------------------------------------------
# Arena sphere
# ---------------------------------------------------------------------------------------------------------
def _build_sphere(ctx: Any, lp: _Lap) -> dict[str, Any]:
    x, z = ctx.frame.lonlat_to_xz(*SPHERE_LL)
    x, z = float(x), float(z)
    gy = _ground(ctx, x, z)
    r = SPHERE_R
    ch = SPHERE_TOP - r                                   # 33.5 m: centre above grade
    phi0 = math.asin(max(-1.0, (-ch - 0.6) / r))          # ring 0.6 m below grade: no gap at the base
    nlat, nlon = 44, 160
    phis = np.linspace(phi0, math.pi / 2, nlat + 1)
    ths = np.linspace(0.0, 2 * math.pi, nlon + 1)
    P, N, UV, C = [], [], [], []
    for a, ph in enumerate(phis):
        for b, th in enumerate(ths):
            nx, ny, nz = math.cos(ph) * math.cos(th), math.sin(ph), math.cos(ph) * math.sin(th)
            P.append((x + r * nx, gy + ch + r * ny, z + r * nz))
            N.append((nx, ny, nz))
            UV.append((b / nlon * 8.0, a / nlat * 3.0))
            # generic LED graphic: deep blue to violet gradient with a lit equatorial band (vertex colour only)
            band = math.exp(-((ph - 0.25) / 0.12) ** 2)
            C.append((0.10 + 0.35 * band + 0.18 * max(0.0, ny), 0.16 + 0.30 * band, 0.55 + 0.25 * band, 1.0))
    P, N = np.asarray(P), np.asarray(N)
    idx = []
    w = nlon + 1
    for a in range(nlat):
        for b in range(nlon):
            i0, i1, i2, i3 = a * w + b, a * w + b + 1, (a + 1) * w + b + 1, (a + 1) * w + b
            idx += [i0, i2, i1, i0, i3, i2]
    idx = np.asarray(idx, dtype=np.uint32)
    # outward winding check
    tri = idx.reshape(-1, 3)
    fn = np.cross(P[tri[:, 1]] - P[tri[:, 0]], P[tri[:, 2]] - P[tri[:, 0]])
    if float(np.einsum("ij,ij->i", fn, N[tri[:, 0]]).mean()) < 0:
        idx = tri[:, [0, 2, 1]].reshape(-1)
    buf = MeshBuf()
    buf.add(P, N, np.asarray(UV), idx, np.asarray(C))
    # base plinth ring (the bowl entrance level), 2.5 m high, just outside the sphere at grade
    ring = MeshBuf()
    rr = r * math.cos(math.asin(max(-1.0, -ch / r))) + 1.5
    segs = 96
    for k in range(segs):
        a0, a1 = 2 * math.pi * k / segs, 2 * math.pi * (k + 1) / segs
        p0 = np.array([x + rr * math.cos(a0), gy - 0.5, z + rr * math.sin(a0)])
        p1 = np.array([x + rr * math.cos(a1), gy - 0.5, z + rr * math.sin(a1)])
        up = np.array([0.0, 3.0, 0.0])
        ring.add_quad(p0, p0 + up, p1 + up, p1, color=(0.30, 0.31, 0.34, 1))
    ctx.glb.mat("SphereLED", color=(0.16, 0.30, 0.78), rough=0.28)
    # The race-week Exosphere is an active display. Preserve the original
    # non-branded vertex pattern and a low, blue emissive floor in shadow.
    led = ctx.glb.doc["materials"][ctx.glb.materials["SphereLED"]]
    led["emissiveFactor"] = [0.038, 0.095, 0.32]
    ctx.emit("Permanent_Lasvegas_Sphere", buf, "SphereLED")
    ctx.emit("Permanent_Lasvegas_SpherePlinth", ring, "Concrete")
    _, i = lp.tree.query([x, z])
    return {"xz": [round(x, 2), round(z, 2)], "ground_y": round(gy, 2), "diameter_m": round(2 * r, 1), "height_m": SPHERE_TOP,
            "centre_y_above_grade_m": round(ch, 2), "base_ring_m_below_grade": 0.6,
            "nearest_track_edge_m": round(lp.clearance(x, z) - r, 1), "tris": int(len(idx) // 3)}


# ---------------------------------------------------------------------------------------------------------
# Half-scale lattice tower
# ---------------------------------------------------------------------------------------------------------
def _build_lattice_tower(ctx: Any, lp: _Lap) -> dict[str, Any]:
    x, z = ctx.frame.lonlat_to_xz(*TOWER_LL)
    x, z = float(x), float(z)
    gy = _ground(ctx, x, z) - 0.3
    H, B = TOWER_H, TOWER_HALF
    rot = math.radians(TOWER_ROT_DEG)
    ca, sa = math.cos(rot), math.sin(rot)

    def W(lx: float, y: float, lz: float) -> np.ndarray:   # local (square frame) -> world
        return np.array([x + lx * ca - lz * sa, gy + y, z + lx * sa + lz * ca])

    def half(y: float) -> float:                         # leg centreline half-width (concave flare like the original)
        t = min(1.0, y / (0.86 * H))
        return 1.6 + (B - 1.6) * (1.0 - t) ** 2.15

    def leg_r(y: float) -> float:                        # leg box-section half size
        return 0.6 + 4.2 * (1.0 - min(1.0, y / (0.86 * H))) ** 1.6

    steel = MeshBuf()
    col = (0.52, 0.40, 0.26, 1)
    ys = np.concatenate([np.linspace(0.0, 0.355 * H, 9), np.linspace(0.355 * H, 0.86 * H, 11)[1:]])
    corners = [(1, 1), (-1, 1), (-1, -1), (1, -1)]
    for sx, sz in corners:
        for k in range(len(ys) - 1):
            y0, y1 = float(ys[k]), float(ys[k + 1])
            h0, h1, r0, r1 = half(y0), half(y1), leg_r(y0), leg_r(y1)
            ch0 = [W(sx * h0 + ex * r0, y0, sz * h0 + ez * r0) for ex, ez in corners]
            ch1 = [W(sx * h1 + ex * r1, y1, sz * h1 + ez * r1) for ex, ez in corners]
            for m in range(4):
                _beam(steel, ch0[m], ch1[m], 0.28 if y0 < 0.355 * H else 0.18, col, segs=5)
                _beam(steel, ch0[m], ch1[(m + 1) % 4], 0.10, col, segs=4)      # face diagonal
            for m in range(4):
                _beam(steel, ch1[m], ch1[(m + 1) % 4], 0.10, col, segs=4)
    # base arches between neighbouring legs (semi-ellipse, crown at 0.135 H) and the two platforms
    for (ax_, az_), (bx_, bz_) in zip(corners, corners[1:] + corners[:1]):
        pts = []
        for k in range(17):
            u = k / 16.0
            y = 0.135 * H * math.sin(math.pi * u) + 0.02 * H
            hh = half(y)
            lx = (ax_ + (bx_ - ax_) * u) * hh * (0.92 if 0 < k < 16 else 1.0)
            lz = (az_ + (bz_ - az_) * u) * hh * (0.92 if 0 < k < 16 else 1.0)
            pts.append(W(lx, y, lz))
        for p0, p1 in zip(pts[:-1], pts[1:]):
            _beam(steel, p0, p1, 0.45, col, segs=6)
    for yp, extra, depth in ((0.176 * H, 3.0, 3.2), (0.355 * H, 1.6, 2.4)):
        hh = half(yp) + extra
        c = W(0.0, yp, 0.0)
        steel.add_box(c, 2 * hh, depth, 2 * hh, rot, color=(0.46, 0.36, 0.24, 1))
    # observation cabin, top section and spire
    yc = 0.86 * H
    steel.add_box(W(0.0, yc + 1.8, 0.0), 6.0, 3.6, 6.0, rot, color=(0.44, 0.35, 0.24, 1))
    _beam(steel, W(0.0, yc + 3.6, 0.0), W(0.0, H - 6.0, 0.0), 1.2, col, segs=8)
    steel.add_cylinder(W(0.0, H - 6.0, 0.0), W(0.0, H, 0.0), 0.8, 0.12, 8, color=col)
    ctx.emit("Permanent_Lasvegas_LatticeTower", steel, "Steel")
    return {"xz": [round(x, 2), round(z, 2)], "height_m": H, "base_half_m": B,
            "nearest_track_edge_m": round(lp.clearance(x, z) - B - 4.8, 1)}


def _build_balloon(ctx: Any, lp: _Lap) -> dict[str, Any]:
    x, z = ctx.frame.lonlat_to_xz(*BALLOON_LL)
    x, z = float(x), float(z)
    gy = _ground(ctx, x, z) - 0.3
    buf = MeshBuf()
    cy = gy + BALLOON_TOP - BALLOON_R
    nlat, nlon = 18, 36
    P, N, UV, C = [], [], [], []
    for a in range(nlat + 1):
        ph = -math.pi / 2 + math.pi * a / nlat
        for b in range(nlon + 1):
            th = 2 * math.pi * b / nlon
            nx, ny, nz = math.cos(ph) * math.cos(th), math.sin(ph), math.cos(ph) * math.sin(th)
            sq = 1.0 - 0.18 * max(0.0, -ny)                      # slightly tapered bottom
            P.append((x + BALLOON_R * nx * sq, cy + BALLOON_R * ny, z + BALLOON_R * nz * sq))
            N.append((nx, ny, nz))
            UV.append((b / nlon, a / nlat))
            stripe = 1.0 if (b // 3) % 2 == 0 else 0.0
            C.append((0.92, 0.80 - 0.45 * stripe, 0.72 - 0.42 * stripe, 1.0))
    idx = []
    w = nlon + 1
    for a in range(nlat):
        for b in range(nlon):
            i0, i1, i2, i3 = a * w + b, a * w + b + 1, (a + 1) * w + b + 1, (a + 1) * w + b
            idx += [i0, i2, i1, i0, i3, i2]
    P, N = np.asarray(P), np.asarray(N)
    tri = np.asarray(idx, dtype=np.uint32).reshape(-1, 3)
    fn = np.cross(P[tri[:, 1]] - P[tri[:, 0]], P[tri[:, 2]] - P[tri[:, 0]])
    if float(np.einsum("ij,ij->i", fn, N[tri[:, 0]]).mean()) < 0:
        tri = tri[:, [0, 2, 1]]
    buf.add(P, N, np.asarray(UV), tri.reshape(-1), np.asarray(C))
    buf.add_cylinder(np.array([x, gy, z]), np.array([x, gy + 9.0, z]), 8.5, 7.5, 24, color=(0.70, 0.62, 0.50, 1))
    buf.add_cylinder(np.array([x, gy + 9.0, z]), np.array([x, cy - BALLOON_R * 0.85, z]), 4.2, 2.6, 16, color=(0.86, 0.80, 0.66, 1))
    ctx.glb.mat("BalloonSkin", color=(0.90, 0.62, 0.52), rough=0.45)
    ctx.emit("Permanent_Lasvegas_Balloon", buf, "BalloonSkin")
    return {"xz": [round(x, 2), round(z, 2)], "top_m": BALLOON_TOP, "radius_m": BALLOON_R,
            "nearest_track_edge_m": round(lp.clearance(x, z) - BALLOON_R, 1)}


def _build_wheel(ctx: Any, lp: _Lap) -> dict[str, Any]:
    x, z = ctx.frame.lonlat_to_xz(*WHEEL_LL)
    x, z = float(x), float(z)
    gy = _ground(ctx, x, z) - 0.3
    rc = 3.4                                                    # spherical cabins, ~6.8 m across
    R_out = WHEEL_R                                             # 158.5 m overall, cabin to cabin
    R = R_out - 2 * rc - 0.8                                    # rim radius
    hub_y = gy + 0.3 + WHEEL_TOP - R_out                        # top cabin at 167.6 m, bottom cabin 9.1 m above grade
    ax = np.array([1.0, 0.0, 0.0])                             # axle east-west: wheel plane north-south
    pl = np.array([0.0, 0.0, 1.0])
    up = np.array([0.0, 1.0, 0.0])
    hub = np.array([x, hub_y, z])
    steel = MeshBuf()
    white = (0.90, 0.91, 0.93, 1)
    nseg = 112
    rings = {}
    for side in (-1.0, 1.0):
        pts = [hub + ax * (side * 3.2) + (pl * math.cos(2 * math.pi * k / nseg) + up * math.sin(2 * math.pi * k / nseg)) * R
               for k in range(nseg + 1)]
        rings[side] = pts
        for p0, p1 in zip(pts[:-1], pts[1:]):
            _beam(steel, p0, p1, 0.75, white, segs=8)
    inner = [hub + (pl * math.cos(2 * math.pi * k / nseg) + up * math.sin(2 * math.pi * k / nseg)) * (R - 2.6) for k in range(nseg + 1)]
    for p0, p1 in zip(inner[:-1], inner[1:]):
        _beam(steel, p0, p1, 0.45, white, segs=6)
    for k in range(0, nseg, 2):                                  # truss bracing between the three chords
        for side in (-1.0, 1.0):
            _beam(steel, rings[side][k], inner[k], 0.18, white, segs=4)
            _beam(steel, rings[side][k], inner[k + 1], 0.14, white, segs=4)
        _beam(steel, rings[-1.0][k], rings[1.0][k], 0.18, white, segs=4)
    # hub and cable spokes (fanned to both rim chords)
    steel.add_cylinder(hub - ax * 7.0, hub + ax * 7.0, 3.6, 3.6, 20, color=(0.82, 0.83, 0.86, 1))
    nsp = 56
    for k in range(nsp):
        a = 2 * math.pi * (k + 0.5) / nsp
        rp = (pl * math.cos(a) + up * math.sin(a)) * R
        side = 1.0 if k % 2 else -1.0
        _beam(steel, hub + ax * (side * 6.5), hub + ax * (side * 3.2) + rp, 0.10, (0.75, 0.76, 0.78, 1), segs=4)
    # A-frame support east of the wheel: two legs from the axle end down to ground, splayed along the wheel plane
    top = hub + ax * 7.5
    for sz in (-1.0, 1.0):
        foot = np.array([x + 42.0, gy, z + sz * 30.0])
        foot[1] = _ground(ctx, foot[0], foot[2]) - 0.3
        steel.add_cylinder(foot, top, 2.4, 1.5, 14, color=white)
    stay = np.array([x - 2.0, gy, z])
    steel.add_cylinder(stay, hub - ax * 7.0, 1.6, 1.2, 12, color=white)
    # 28 spherical glass cabins outside the rim
    cab = MeshBuf()
    nlat, nlon = 10, 20
    for k in range(WHEEL_CABINS):
        a = 2 * math.pi * k / WHEEL_CABINS
        c = hub + (pl * math.cos(a) + up * math.sin(a)) * (R + rc + 0.8)
        P, N, UV = [], [], []
        for i in range(nlat + 1):
            ph = -math.pi / 2 + math.pi * i / nlat
            for j in range(nlon + 1):
                th = 2 * math.pi * j / nlon
                n_ = np.array([math.cos(ph) * math.cos(th), math.sin(ph), math.cos(ph) * math.sin(th)])
                P.append(c + n_ * rc)
                N.append(n_)
                UV.append((j / nlon, i / nlat))
        idx = []
        w = nlon + 1
        for i in range(nlat):
            for j in range(nlon):
                i0, i1, i2, i3 = i * w + j, i * w + j + 1, (i + 1) * w + j + 1, (i + 1) * w + j
                idx += [i0, i2, i1, i0, i3, i2]
        P, N = np.asarray(P), np.asarray(N)
        tri = np.asarray(idx, dtype=np.uint32).reshape(-1, 3)
        fn = np.cross(P[tri[:, 1]] - P[tri[:, 0]], P[tri[:, 2]] - P[tri[:, 0]])
        if float(np.einsum("ij,ij->i", fn, N[tri[:, 0]]).mean()) < 0:
            tri = tri[:, [0, 2, 1]]
        cab.add(P, N, np.asarray(UV), tri.reshape(-1), np.tile(np.array([[0.55, 0.70, 0.86, 1.0]]), (len(P), 1)))
        _beam(steel, c - (pl * math.cos(a) + up * math.sin(a)) * (rc + 0.8) + ax * 0.0, c, 0.5, white, segs=6)
    ctx.emit("Permanent_Lasvegas_Wheel", steel, "Steel")
    ctx.emit("Permanent_Lasvegas_Landmark_Accent", cab, "GlassDark")   # wave-1 mesh name kept (binary contract)
    return {"xz": [round(x, 2), round(z, 2)], "hub_above_grade_m": round(hub_y - gy - 0.3, 2), "top_above_grade_m": round(hub_y + R_out - gy - 0.3, 2),
            "overall_diameter_m": round(2 * R_out, 1), "rim_diameter_m": round(2 * R, 1), "nearest_track_edge_m": round(lp.clearance(x, z) - R_out, 1)}


def _build_lake_balustrade(ctx: Any, lp: _Lap) -> dict[str, Any]:
    path = DATA_DIR / ctx.cid / "water.parquet"
    if not path.is_file():
        return {"skipped": "no water.parquet"}
    row = next((r for r in pq.read_table(path, columns=["id", "geometry"]).to_pylist() if r["id"] == LAKE_WATER_ID), None)
    if row is None:
        return {"skipped": "lake polygon not found"}
    g = wkb.loads(row["geometry"])
    g = max(getattr(g, "geoms", [g]), key=lambda q: q.area)
    ll = np.asarray(g.exterior.coords, dtype=np.float64)[:, :2]
    x, z = ctx.frame.lonlat_to_xz(ll[:, 0], ll[:, 1])
    ring = sgeom.LineString(np.c_[x, z])
    n = max(2, int(ring.length / 1.5))
    pts = np.array([ring.interpolate(k * ring.length / n).coords[0] for k in range(n + 1)])
    d, i = lp.tree.query(pts)
    edge = d - np.maximum(lp.hw_l[i], lp.hw_r[i])
    keep = (d < 60.0) & (edge > 4.5)
    buf = MeshBuf()
    stone, cap = (0.86, 0.82, 0.74, 1), (0.92, 0.89, 0.82, 1)
    built, last_pier = 0.0, -1e9
    acc = 0.0
    for k in range(n):
        if not (keep[k] and keep[k + 1]):
            continue
        p0, p1 = pts[k], pts[k + 1]
        seg = float(np.hypot(*(p1 - p0)))
        if seg < 0.05:
            continue
        y0 = _ground(ctx, p0[0], p0[1]) - 0.15
        y1 = _ground(ctx, p1[0], p1[1]) - 0.15
        yaw = math.atan2(p1[0] - p0[0], p1[1] - p0[1])
        mid = 0.5 * (p0 + p1)
        ym = 0.5 * (y0 + y1)
        buf.add_box(np.array([mid[0], ym + 0.35, mid[1]]), 0.45, 0.70, seg + 0.05, yaw, color=stone)
        buf.add_box(np.array([mid[0], ym + 1.0, mid[1]]), 0.55, 0.12, seg + 0.05, yaw, color=cap)
        for f in (0.25, 0.75):                                       # balusters
            q = p0 + (p1 - p0) * f
            buf.add_box(np.array([q[0], ym + 0.82, q[1]]), 0.22, 0.24, 0.22, yaw, color=stone)
        acc += seg
        if acc - last_pier >= 6.0:
            buf.add_box(np.array([p0[0], y0 + 0.62, p0[1]]), 0.7, 1.24, 0.7, yaw, color=cap)
            last_pier = acc
        built += seg
    if built <= 0:
        return {"skipped": "no shore within 60 m of the track"}
    ctx.emit("Permanent_Lasvegas_LakeBalustrade", buf, "Concrete")
    return {"length_m": round(built, 1), "min_edge_clear_m": round(float(edge[keep].min()), 2)}


def _cover_pit_roof_logo(ctx: Any) -> dict[str, Any]:
    path = DATA_DIR / ctx.cid / "building.parquet"
    if not path.is_file():
        return {"skipped": "no building.parquet"}
    tbl = pq.read_table(path, columns=["id", "geometry"]).to_pylist()
    row = next((r for r in tbl if r["id"] == PIT_BUILDING_ID), None)
    if row is None:
        return {"skipped": "pit building footprint not found"}
    g = wkb.loads(row["geometry"])
    g = max(getattr(g, "geoms", [g]), key=lambda q: q.area)
    ll = np.asarray(g.exterior.coords, dtype=np.float64)[:, :2]
    x, z = ctx.frame.lonlat_to_xz(ll[:, 0], ll[:, 1])
    poly = sgeom.Polygon(np.c_[x, z]).buffer(0)
    ring = np.asarray(poly.exterior.coords, dtype=np.float64)
    e = np.asarray(ctx.elev.sample(ring[:, 0], ring[:, 1]), dtype=np.float64)
    tg = np.asarray(ctx.terrain_y(ring[:, 0], ring[:, 1]), dtype=np.float64) if ctx.terrain_y is not None else e
    roof = float(min(np.min(e), np.min(tg))) - 0.5 + PIT_BUILDING_H     # = environment roof_abs_y for this footprint
    mrr = np.asarray(poly.minimum_rotated_rectangle.exterior.coords)[:4]
    e0, e1 = mrr[1] - mrr[0], mrr[2] - mrr[1]
    u = e0 if np.linalg.norm(e0) > np.linalg.norm(e1) else e1
    u = u / np.linalg.norm(u)
    if u[0] < 0:                                                         # point towards the north-east end
        u = -u
    c = np.asarray(poly.centroid.coords[0])
    v = np.array([-u[1], u[0]])
    a0, a1 = LOGO_ALONG_M
    band = sgeom.Polygon([c + u * a0 - v * 200, c + u * a1 - v * 200, c + u * a1 + v * 200, c + u * a0 + v * 200])
    cover = poly.intersection(band)
    P = np.asarray(ctx.track.pit_xyz, dtype=np.float64).reshape(-1, 3)
    if len(P) >= 2:                                                      # the generic footprint is clipped there too
        pit_hw = 0.5 * float(getattr(ctx.track, "pit_width_m", 10.0) or 10.0)
        cover = cover.difference(sgeom.LineString(P[:, [0, 2]]).buffer(pit_hw + 1.6))
    cover = cover.buffer(-0.3)
    cover = max(getattr(cover, "geoms", [cover]), key=lambda q: q.area) if not cover.is_empty else cover
    if cover.is_empty or cover.area < 50.0:
        return {"skipped": "empty cover"}
    pos, uv, tris = _triangulate_polygon_xz(cover, lambda xx, zz, yy=roof + 0.06: yy, ortho=None)
    if not len(pos):
        return {"skipped": "triangulation failed"}
    buf = MeshBuf()
    buf.add(pos, np.tile(np.array([0.0, 1.0, 0.0], dtype=np.float32), (len(pos), 1)), np.asarray(uv) * 0.1, np.asarray(tris).reshape(-1))
    ctx.glb.mat("RoofMembrane", color=(0.74, 0.74, 0.72), rough=0.86)
    ctx.emit("Permanent_Lasvegas_PitRoofCover", buf, "RoofMembrane")
    return {"roof_y": round(roof, 2), "cover_area_m2": round(float(cover.area), 1)}


def build(ctx: Any) -> None:
    lp = _Lap(ctx)
    rep: dict[str, Any] = {}
    rep["start"] = _build_start(ctx, lp)
    rep["sphere"] = _build_sphere(ctx, lp)
    rep["lattice_tower"] = _build_lattice_tower(ctx, lp)
    rep["balloon"] = _build_balloon(ctx, lp)
    rep["pit_roof_cover"] = _cover_pit_roof_logo(ctx)
    rep["wheel"] = _build_wheel(ctx, lp)
    rep["lake_balustrade"] = _build_lake_balustrade(ctx, lp)
    ctx.state["lasvegas_report"] = rep
    print("[venue.lasvegas] " + json.dumps(rep, default=float))
