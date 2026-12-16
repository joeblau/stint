"""Miami bespoke venue structures (W2-miami, 2026-12-14).

Everything here is placed from data, never from fixed lap fractions or bbox guesses:

  * Hard Rock Stadium (MIA-01/11): built in the frame of the USGS 2024 LiDAR canopy (minimum rotated
    rectangle of the >32 m returns over the Overture footprint af51e223), open concourse facade, stepped
    seating bowl, canopy ring at the LiDAR height and the 4 masts at the LiDAR peaks (~108 m). Every
    element is dropped when it comes within the track envelope + 3 m or the pit corridor + 8 m.
  * Turnpike interchange (MIA-02/03): only the LiDAR-confirmed parts of Overture ``is_bridge`` ranges
    (linear-referenced ``between``) inside the interchange box are built. The parts over the track are the
    declared ``bridges.over_track`` road decks (generic builder); the venue continues each ramp from the
    generic deck end with the LiDAR deck height. Nothing of the venue ramps is built over the track.
  * Footbridges (MIA-07): steel truss sides, green roof and stair towers around the generic
    ``over_track`` footbridge decks (same span/axis maths as environment._overhead).
  * Start line, grid and gantry (MIA-14): station 0 is the replay origin. The 22-slot grid (pole left,
    8 m stagger, NAIP-measured) and a truss start gantry with 2 x 5 light pods are re-placed at the painted
    start line, 158 m after the control stripe.
  * 2026 marina (MIA-04): five-deck club, glazed lounges, pool and cabanas in the
    T6-T8 infield (searched inside the U formed by the lap between the T5 and T9 exits).
  * Trees (MIA-15): OSM natural=tree / tree_row and LiDAR x NAIP NDVI crown maxima
    (telemetry/reports/season-2026/data/miami/{osm-trees,ortho-trees}.json), not a fixed spacing.

Mesh names kept: Permanent_Miami_HardRockStadium_{Bowl,Roof,Spires}, Permanent_Miami_ElevatedHighways,
Permanent_Miami_HighwayPiers, Temporary_Miami_Marina{Water,Boardwalk}, Temporary_Miami_Marina{Glazing,Fascia}.
New: Permanent_Miami_FootbridgeTrusses, Temporary_Miami_MarinaClub.
Generic forms only: no names, logos or sponsor text.
"""
from __future__ import annotations

import json
import math
import zlib
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import shapely
import shapely.geometry as sgeom
import shapely.ops as sops
import shapely.wkb as wkb
from scipy.ndimage import gaussian_filter1d, median_filter
from scipy.spatial import cKDTree

from ..coords import DATA_DIR
from ..environment import MeshBuf

# Brighter subtropical water tint (legacy environment.py branch).
MATERIAL_OVERRIDES = {"Water": {"color": (0.04, 0.56, 0.68)},
                      "MiamiNavy": {"color": (0.025, 0.045, 0.135), "rough": 0.36}}

STADIUM_ID = "af51e223-462a-47ae-82c5-e715928e8c48"
# Painted start line (front of the grid). NAIP 2025-11-17 white band across the track 136.9 m after the
# replay origin; the start-light gantry beam stands 9.6 m further on (LiDAR returns 6.6 m above the road).
# Interchange box (local metres) for the elevated ramps
IX_BOX = (430.0, -330.0, 1150.0, 260.0)
# Marina search window (T6-T8 infield, local metres) and the reference site (audit MIA-04 / ref.geojson landmark)
MARINA_WIN = (-735.0, 195.0, -520.0, 345.0)
MARINA_REF_XZ = (-675.0, 272.0)
# Walking-deck width of the open T6/T8 footbridges (their generic box is a narrow spine girder)
OPEN_DECK_W = 4.0


def _u(*key: Any) -> float:
    return (zlib.crc32("|".join(str(k) for k in key).encode()) & 0xFFFFFFFF) / 4294967296.0


# ---------------------------------------------------------------------------------------------------------
# Track helpers
# ---------------------------------------------------------------------------------------------------------
class _Lap:
    def __init__(self, ctx: Any) -> None:
        T = ctx.track
        self.T = T
        self.c = np.asarray(T.center, dtype=np.float64)
        self.xz = self.c[:, [0, 2]]
        self.n = len(self.c)
        self.s = np.asarray(T.station_s, dtype=np.float64)
        self.lap = float(T.lap_length_m)
        rv = np.asarray(T.right_vec, dtype=np.float64)[:, [0, 2]]
        self.rv = rv / np.maximum(1e-9, np.linalg.norm(rv, axis=1))[:, None]
        self.t = np.asarray(T.tangent, dtype=np.float64)
        self.nm = np.asarray(T.normal, dtype=np.float64)
        self.hw_l = np.asarray(T.half_width_l, dtype=np.float64)
        self.hw_r = np.asarray(T.half_width_r, dtype=np.float64)
        self.le = np.asarray(T.left_edge, dtype=np.float64)
        self.re = np.asarray(T.right_edge, dtype=np.float64)
        self.road_top = np.maximum(self.c[:, 1], np.maximum(self.le[:, 1], self.re[:, 1]))
        self.tree = cKDTree(self.xz)
        self.hw_max = np.maximum(self.hw_l, self.hw_r)
        self._env: dict[float, Any] = {}
        P = np.asarray(T.pit_xyz, dtype=np.float64).reshape(-1, 3)
        self.pit = P
        self.pit_hw = 0.5 * float(getattr(T, "pit_width_m", 10.4) or 10.4)
        self.pit_line = sgeom.LineString(P[:, [0, 2]]) if len(P) >= 2 else None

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

        t, nm = L(self.t), L(self.nm)
        rv3 = np.asarray(self.T.right_vec, dtype=np.float64)
        rv = L(rv3)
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

    def range_mask(self, s0: float, s1: float) -> np.ndarray:
        a, b = s0 % self.lap, s1 % self.lap
        if a <= b:
            return (self.s >= a) & (self.s <= b)
        return (self.s >= a) | (self.s <= b)

    def envelope(self, margin: float) -> Any:
        key = round(float(margin), 2)
        if key not in self._env:
            Lp = self.xz - self.rv * (self.hw_l + margin)[:, None]
            Rp = self.xz + self.rv * (self.hw_r + margin)[:, None]
            k1 = (np.arange(self.n) + 1) % self.n
            quads = np.stack([Lp, Lp[k1], Rp[k1], Rp], axis=1)
            env = shapely.union_all(shapely.convex_hull(shapely.multipoints(quads)))
            shapely.prepare(env)
            self._env[key] = env
        return self._env[key]

    def pit_corr(self, margin: float) -> Any:
        if self.pit_line is None:
            return None
        g = self.pit_line.buffer(self.pit_hw + margin)
        shapely.prepare(g)
        return g

    def clear(self, geom: Any, track_margin: float, pit_margin: float | None = None) -> bool:
        if self.envelope(track_margin).intersects(geom):
            return False
        if pit_margin is not None:
            pc = self.pit_corr(pit_margin)
            if pc is not None and pc.intersects(geom):
                return False
        return True


def _lap(ctx: Any) -> _Lap:
    lp = ctx.state.get("_miami_lap")
    if lp is None:
        lp = _Lap(ctx)
        ctx.state["_miami_lap"] = lp
    return lp


def _ground(ctx: Any, x: Any, z: Any) -> np.ndarray:
    x = np.atleast_1d(np.asarray(x, dtype=np.float64))
    z = np.atleast_1d(np.asarray(z, dtype=np.float64))
    if ctx.terrain_y is not None:
        try:
            return np.asarray(ctx.terrain_y(x, z), dtype=np.float64).reshape(-1)
        except Exception:  # noqa: BLE001
            pass
    return np.asarray(ctx.elev.sample(x, z), dtype=np.float64).reshape(-1)


def _lidar_top(ctx: Any, x: np.ndarray, z: np.ndarray, r: int = 2, pct: float = 50.0) -> np.ndarray:
    """Median of the LiDAR top surface (max of roof_p90 and bridge_deck) in a (2r+1)^2 cell window, model Y."""
    L = ctx.lidar
    out = np.full(len(x), np.nan)
    if L is None:
        return out
    top = np.fmax(L.roof_p90, L.bridge_deck)
    ix = np.floor((np.asarray(x) - L.x_min) / L.cell_m).astype(int)
    iz = np.floor((np.asarray(z) - L.z_min) / L.cell_m).astype(int)
    for k in range(len(x)):
        a0, a1 = max(0, ix[k] - r), min(L.nx, ix[k] + r + 1)
        b0, b1 = max(0, iz[k] - r), min(L.nz, iz[k] + r + 1)
        if a1 <= a0 or b1 <= b0:
            continue
        v = top[b0:b1, a0:a1]
        v = v[np.isfinite(v)]
        if v.size >= 3:
            out[k] = float(np.percentile(v, pct)) - float(ctx.elev.base_offset_m)
    return out


def _quad2(buf: MeshBuf, a, b, c, d, color) -> None:
    """Double-sided quad."""
    buf.add_quad(a, b, c, d, color=color)
    buf.add_quad(a, d, c, b, color=color)


def _beam(buf: MeshBuf, p0: np.ndarray, p1: np.ndarray, r: float, color, segs: int = 6) -> None:
    buf.add_cylinder(np.asarray(p0, dtype=np.float64), np.asarray(p1, dtype=np.float64), r, r, segs, color=color)


# ---------------------------------------------------------------------------------------------------------
# Hard Rock Stadium (MIA-01, MIA-11)
# ---------------------------------------------------------------------------------------------------------
def _stadium_frame(ctx: Any, sp: sgeom.Polygon) -> dict[str, Any]:
    L = ctx.lidar
    cen = np.array([sp.centroid.x, sp.centroid.y])
    outer = np.asarray(sp.minimum_rotated_rectangle.exterior.coords)[:4]
    hole = None
    masts: list[tuple[float, float, float]] = []
    canopy_h = 49.0
    gy = float(_ground(ctx, cen[0], cen[1])[0])
    if L is not None:
        x0, z0, x1, z1 = sp.buffer(25.0).bounds
        a0, a1 = max(0, int((x0 - L.x_min) / L.cell_m)), min(L.nx, int((x1 - L.x_min) / L.cell_m) + 1)
        b0, b1 = max(0, int((z0 - L.z_min) / L.cell_m)), min(L.nz, int((z1 - L.z_min) / L.cell_m) + 1)
        top = np.fmax(L.roof_p90[b0:b1, a0:a1], L.bridge_deck[b0:b1, a0:a1]) - L.dtm[b0:b1, a0:a1]
        top = np.nan_to_num(top, nan=0.0)
        xs = L.x_min + (np.arange(a0, a1) + 0.5) * L.cell_m
        zs = L.z_min + (np.arange(b0, b1) + 0.5) * L.cell_m
        X, Z = np.meshgrid(xs, zs)
        foot = shapely.contains_xy(sp.buffer(20.0), X, Z)
        ring = (top > 32.0) & foot
        if ring.sum() > 5000:
            from scipy.ndimage import binary_fill_holes, label, maximum_filter
            lab, nl = label(ring)
            big = np.argmax(np.bincount(lab.ravel())[1:]) + 1
            ring = lab == big
            P = np.c_[X[ring], Z[ring]]
            outer = np.asarray(shapely.MultiPoint(P).minimum_rotated_rectangle.exterior.coords)[:4]
            canopy_h = float(np.median(top[ring]))
            filled = binary_fill_holes(ring)
            hl, nh = label(filled & ~ring)
            if nh:
                hk = np.argmax(np.bincount(hl.ravel())[1:]) + 1
                H = hl == hk
                if H.sum() > 1500:
                    PH = np.c_[X[H], Z[H]]
                    hole = np.asarray(shapely.MultiPoint(PH).minimum_rotated_rectangle.exterior.coords)[:4]
                    cen = PH.mean(axis=0)
            pk = (maximum_filter(top, size=25) == top) & (top > canopy_h + 30.0) & foot
            for iz, ix in zip(*np.nonzero(pk)):
                masts.append((float(X[iz, ix]), float(Z[iz, ix]), float(top[iz, ix])))
    e0, e1 = outer[1] - outer[0], outer[2] - outer[1]
    if np.hypot(*e0) >= np.hypot(*e1):
        u = e0 / np.hypot(*e0)
        A, B = 0.5 * float(np.hypot(*e0)), 0.5 * float(np.hypot(*e1))
    else:
        u = e1 / np.hypot(*e1)
        A, B = 0.5 * float(np.hypot(*e1)), 0.5 * float(np.hypot(*e0))
    v = np.array([-u[1], u[0]])
    oc = outer.mean(axis=0)
    if hole is not None:
        hu = np.abs((hole - cen) @ u).max()
        hv = np.abs((hole - cen) @ v).max()
    else:
        hu, hv = 0.27 * A * 2, 0.16 * B * 2
    if len(masts) != 4:
        # USGS 2024 LiDAR peaks (107-109 m above ground), fallback when the cache is missing
        masts = [(-185.8, 10.7, 107.5), (-25.8, 108.7, 109.1), (-270.8, 148.7, 109.0), (-110.8, 246.7, 107.5)]
    masts.sort(key=lambda m: math.atan2(m[1] - cen[1], m[0] - cen[0]))
    return {"c": oc, "hc": cen, "u": u, "v": v, "A": A, "B": B, "hA": float(hu), "hB": float(hv),
            "canopy_h": float(np.clip(canopy_h, 38.0, 62.0)), "gy": gy, "masts": masts}


def _sq(A: float, B: float, n: int, p: float = 5.0) -> np.ndarray:
    """Superellipse |x/A|^p + |y/B|^p = 1 sampled at n angles (counter-clockwise in (u, v))."""
    th = np.linspace(0.0, 2.0 * math.pi, n, endpoint=False)
    c, s = np.cos(th), np.sin(th)
    x = A * np.sign(c) * np.abs(c) ** (2.0 / p)
    y = B * np.sign(s) * np.abs(s) ** (2.0 / p)
    return np.c_[x, y]


def _build_stadium(ctx: Any, sp: sgeom.Polygon) -> dict[str, Any]:
    lp = _lap(ctx)
    F = _stadium_frame(ctx, sp)
    c, hc, u, v, A, B = F["c"], F["hc"], F["u"], F["v"], F["A"], F["B"]
    gy = F["gy"]

    def W(uv: np.ndarray) -> np.ndarray:
        uv = np.atleast_2d(uv)
        return c[None, :] + uv[:, :1] * u[None, :] + uv[:, 1:2] * v[None, :]

    bowl, roof, steel = MeshBuf(), MeshBuf(), MeshBuf()
    stats = {"dropped": 0}
    env_ok = lp.envelope(3.0)
    pit_ok = lp.pit_corr(8.0)

    def ok(pts2: np.ndarray) -> bool:
        g = shapely.MultiPoint(np.atleast_2d(pts2)).convex_hull.buffer(0.6)
        if env_ok.intersects(g) or (pit_ok is not None and pit_ok.intersects(g)):
            stats["dropped"] += 1
            return False
        return True

    N = 112
    face_h = 33.0
    o_out = _sq(A - 5.0, B - 5.0, N)          # facade line (canopy overhangs it by ~5 m)
    o_in = _sq(A - 11.0, B - 11.0, N)         # back of the upper seating
    fld = _sq(F["hA"] * 0.80, F["hB"] * 0.78, N, p=4.0)   # field edge
    mid = 0.55 * fld + 0.45 * o_in
    wo, wi, wf, wm = W(o_out), W(o_in), W(fld), W(mid)
    gr = _ground(ctx, wo[:, 0], wo[:, 1])
    concrete = (0.80, 0.80, 0.78, 1)
    dark = (0.30, 0.31, 0.33, 1)
    seat_lo, seat_hi = (0.06, 0.48, 0.52, 1), (0.92, 0.47, 0.13, 1)
    for k in range(N):
        k1 = (k + 1) % N
        quadxz = np.vstack([wo[k], wo[k1], wi[k1], wi[k]])
        if not ok(quadxz):
            continue
        g0, g1 = gr[k] - 0.3, gr[k1] - 0.3
        a, b = wo[k], wo[k1]
        # recessed inner wall (dark), concourse slabs every 8.2 m, columns at every other vertex
        ai, bi = a + (wi[k] - a) * 0.35, b + (wi[k1] - b) * 0.35
        _quad2(bowl, [bi[0], g1, bi[1]], [ai[0], g0, ai[1]], [ai[0], gy + face_h, ai[1]], [bi[0], gy + face_h, bi[1]], dark)
        for lvl in range(5):
            y = gy + 0.5 + lvl * 8.2
            y1 = y + (0.9 if lvl < 4 else 1.6)
            band = concrete if lvl % 2 == 0 else (0.88, 0.89, 0.90, 1)
            _quad2(bowl, [b[0], y, b[1]], [a[0], y, a[1]], [a[0], y1, a[1]], [b[0], y1, b[1]], band)
            _quad2(bowl, [a[0], y1, a[1]], [ai[0], y1, ai[1]], [bi[0], y1, bi[1]], [b[0], y1, b[1]], band)
            _quad2(bowl, [a[0], y, a[1]], [b[0], y, b[1]], [bi[0], y, bi[1]], [ai[0], y, ai[1]], band)
        if k % 2 == 0:
            d = (wi[k] - a) / max(1e-6, float(np.hypot(*(wi[k] - a))))
            pc = a + d * 0.6
            yaw = math.atan2(d[0], d[1])
            bowl.add_box(np.array([pc[0], 0.5 * (g0 + gy + face_h), pc[1]]), 1.2, gy + face_h - g0, 1.2, yaw, color=concrete)
        # seating: lower bowl (field edge -> mid ring) and upper bowl (mid ring -> rim), stepped look by bands
        for (p_lo, p_hi, y_lo, y_hi, col) in ((wf, wm, gy + 1.2, gy + 13.0, seat_lo), (wm, wi, gy + 15.5, gy + face_h - 1.0, seat_hi)):
            steps = 6
            for st in range(steps):
                f0, f1 = st / steps, (st + 1) / steps
                q0 = p_lo[k] + (p_hi[k] - p_lo[k]) * f0
                q1 = p_lo[k1] + (p_hi[k1] - p_lo[k1]) * f0
                r0 = p_lo[k] + (p_hi[k] - p_lo[k]) * f1
                r1 = p_lo[k1] + (p_hi[k1] - p_lo[k1]) * f1
                y0, y1 = y_lo + (y_hi - y_lo) * f0, y_lo + (y_hi - y_lo) * f1
                rc = col if st % 2 == 0 else tuple(min(1.0, ch * 0.86) for ch in col[:3]) + (1,)
                # riser (vertical) then tread (flat)
                _quad2(bowl, [q0[0], y0, q0[1]], [q1[0], y0, q1[1]], [q1[0], y1, q1[1]], [q0[0], y1, q0[1]], rc)
                _quad2(bowl, [q0[0], y1, q0[1]], [q1[0], y1, q1[1]], [r1[0], y1, r1[1]], [r0[0], y1, r0[1]], rc)
        # concourse riser between the two bowls
        _quad2(bowl, [wm[k][0], gy + 13.0, wm[k][1]], [wm[k1][0], gy + 13.0, wm[k1][1]],
               [wm[k1][0], gy + 15.5, wm[k1][1]], [wm[k][0], gy + 15.5, wm[k][1]], concrete)

    # Canopy ring at the LiDAR height between the outer rectangle and the field opening
    NR = 6
    rings = [W(_sq((A + 1.0) * (1 - f) + F["hA"] * f, (B + 1.0) * (1 - f) + F["hB"] * f, N, p=5.0 * (1 - f) + 3.5 * f))
             for f in np.linspace(0.0, 1.0, NR)]
    Y = np.zeros((NR, N))
    for r_i, R in enumerate(rings):
        yl = _lidar_top(ctx, R[:, 0], R[:, 1], r=2, pct=60.0)
        yl = np.where(np.isfinite(yl), yl, gy + F["canopy_h"])
        yl = np.clip(yl, gy + 38.0, gy + 66.0)
        Y[r_i] = gaussian_filter1d(median_filter(yl, size=5, mode="wrap"), 1.5, mode="wrap")
    white = (0.95, 0.96, 0.97, 1)
    under = (0.70, 0.72, 0.76, 1)
    for r_i in range(NR - 1):
        for k in range(N):
            k1 = (k + 1) % N
            pts = np.vstack([rings[r_i][k], rings[r_i][k1], rings[r_i + 1][k1], rings[r_i + 1][k]])
            if not ok(pts):
                continue
            P = [np.array([p[0], Y[ri][kk], p[1]]) for p, ri, kk in ((pts[0], r_i, k), (pts[1], r_i, k1), (pts[2], r_i + 1, k1), (pts[3], r_i + 1, k))]
            roof.add_quad(P[0], P[3], P[2], P[1], color=white)
            off = np.array([0.0, -1.4, 0.0])
            roof.add_quad(P[0] + off, P[1] + off, P[2] + off, P[3] + off, color=under)
    # outer fascia of the canopy
    R0 = rings[0]
    for k in range(N):
        k1 = (k + 1) % N
        if not ok(np.vstack([R0[k], R0[k1]])):
            continue
        a = np.array([R0[k][0], Y[0][k], R0[k][1]])
        b = np.array([R0[k1][0], Y[0][k1], R0[k1][1]])
        _quad2(roof, a + [0, -2.6, 0], b + [0, -2.6, 0], b, a, white)
        # canopy support struts from the facade top to the canopy edge (every 4th vertex)
        if k % 4 == 0:
            fo = wo[k]
            _beam(steel, np.array([fo[0], gy + face_h, fo[1]]), a + [0, -1.4, 0], 0.35, (0.88, 0.89, 0.91, 1))

    # Four masts (LiDAR peaks) with stay cables to the canopy inner ring and outer edge
    inner = rings[-1]
    for m_i, (mx, mz, mh) in enumerate(F["masts"]):
        if not ok(np.array([[mx, mz]])):
            continue
        g0 = float(_ground(ctx, mx, mz)[0])
        top_y = g0 + float(np.clip(mh, 70.0, 115.0))
        base = np.array([mx, g0 - 0.5, mz])
        tip = np.array([mx, top_y, mz])
        steel.add_cylinder(base, tip, 2.0, 0.7, segs=12, color=(0.93, 0.94, 0.95, 1))
        steel.add_cylinder(tip, tip + [0, 4.0, 0], 0.7, 0.15, segs=8, color=(0.93, 0.94, 0.95, 1))
        d_in = np.hypot(inner[:, 0] - mx, inner[:, 1] - mz)
        d_out = np.hypot(R0[:, 0] - mx, R0[:, 1] - mz)
        for kk in list(np.argsort(d_in)[:5:2]) + list(np.argsort(d_out)[:3:2]):
            ring_pts = inner if kk in np.argsort(d_in)[:5:2] else R0
            ri = NR - 1 if ring_pts is inner else 0
            q = np.array([ring_pts[kk][0], Y[ri][kk] + 0.2, ring_pts[kk][1]])
            _beam(steel, tip - [0, 6.0, 0], q, 0.16, (0.86, 0.88, 0.90, 1), segs=5)
    for name, buf, mat in (
        ("Permanent_Miami_HardRockStadium_Bowl", bowl, "Concrete"),
        ("Permanent_Miami_HardRockStadium_Roof", roof, "StadiumRoof"),
        ("Permanent_Miami_HardRockStadium_Spires", steel, "Steel"),
    ):
        ctx.emit(name, buf, mat)
    return {"frame_u_deg": round(math.degrees(math.atan2(u[1], u[0])), 1), "half_m": [round(A, 1), round(B, 1)],
            "opening_half_m": [round(F["hA"], 1), round(F["hB"], 1)], "canopy_h_m": round(F["canopy_h"], 1),
            "masts": [[round(m[0], 1), round(m[1], 1), round(m[2], 1)] for m in F["masts"]], "dropped_parts": stats["dropped"]}


# ---------------------------------------------------------------------------------------------------------
# Generic over_track geometry (replicates environment._overhead so overlays line up)
# ---------------------------------------------------------------------------------------------------------
def _over_track(ctx: Any) -> list[dict[str, Any]]:
    lp = _lap(ctx)
    bc = ctx.overrides.get("barriers") or {}
    off = {-1.0: float(bc.get("offset_left_m", 3.6)), 1.0: float(bc.get("offset_right_m", 3.6))}
    from ..track import OVERPASS_DEFAULTS
    out = []
    for o in getattr(ctx.track, "overpasses", None) or []:
        if o.get("confirmed") is False or o.get("source") not in (None, "override"):
            continue
        kind = str(o.get("kind", "road"))
        clr_d, depth_d, width_d = OVERPASS_DEFAULTS.get(kind, (5.5, 1.4, 10.0))
        clr = float(o.get("clearance_m") or clr_d)
        depth = float(o.get("deck_depth_m") or depth_d)
        width = float(o.get("width_m") or width_d)
        fr = lp.frame_at(float(o["s"]))
        rv2 = fr["rv"][[0, 2]] / max(1e-9, float(np.hypot(fr["rv"][0], fr["rv"][2])))
        yd = o.get("yaw_deg")
        if yd is None or o.get("yaw") == "track":
            ax = rv2
        else:
            ax = np.array([math.cos(math.radians(float(yd))), math.sin(math.radians(float(yd)))])
            if float(np.dot(ax, rv2)) < 0:
                ax = -ax
        cosang = max(0.25, abs(float(np.dot(ax, rv2))))
        half = {}
        for sd in (-1.0, 1.0):
            hw = fr["hw_r"] if sd > 0 else fr["hw_l"]
            half[sd] = (hw + off[sd] + 1.5) / cosang
            if o.get("span_m"):
                half[sd] = max(half[sd], 0.5 * float(o["span_m"]))
        c2 = fr["c"][[0, 2]]
        i_lo = np.flatnonzero(lp.range_mask(float(o["s"]) - 0.5 * width - 2.0, float(o["s"]) + 0.5 * width + 2.0))
        road_y = float(lp.road_top[i_lo].max()) if len(i_lo) else float(fr["c"][1])
        under = road_y + clr
        along = np.array([ax[1], -ax[0]])
        pL, pR = c2 - ax * half[-1.0], c2 + ax * half[1.0]
        span = float(np.hypot(*(pR - pL)))
        out.append({"kind": kind, "s": float(o["s"]), "label": o.get("label"), "ax": ax, "along": along, "pL": pL, "pR": pR,
                    "mid": 0.5 * (pL + pR), "span": span, "under": under, "depth": depth, "width": width, "road_y": road_y,
                    "full": span + 24.0, "clearance": clr})
    return out


def _soffit(buf: MeshBuf, c: np.ndarray, ax: np.ndarray, along: np.ndarray, length: float, width: float, y: float, color) -> None:
    """Horizontal double-sided quad (length along ax, width along `along`) at height y."""
    a, b = ax * (0.5 * length), along * (0.5 * width)
    q = [c - a - b, c + a - b, c + a + b, c - a + b]
    _quad2(buf, *(np.array([v[0], y, v[1]]) for v in q), color)


def _build_footbridges(ctx: Any, ots: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Dress each generic footbridge box.

    Enclosed bridges (7): the generic Temporary_PedestrianBridges deck box IS the enclosed walkway body
    (deck_depth_m 2.65 = LiDAR soffit-to-roof height); here: Warren-truss sides, a glazing band, a roof cap
    and stair towers. Film/Season/bake.py hangs its display boards centred on that body, so they stay
    above the declared clearance.
    Open-deck bridges (T6/T8, LiDAR shows a thin deck): the generic box is a 1.1 m wide spine girder
    (narrow enough that bake.py's bridge_trim skips it); the 4 m walking deck and open truss railings are
    drawn here.
    """
    lp = _lap(ctx)
    buf = MeshBuf()
    steel = (0.90, 0.91, 0.92, 1)
    green = (0.16, 0.40, 0.24, 1)
    glass = (0.30, 0.38, 0.42, 1)
    deckc = (0.78, 0.79, 0.80, 1)
    info = []
    env = lp.envelope(1.6)
    for o in ots:
        if o["kind"] != "footbridge":
            continue
        ax, along, pL, pR = o["ax"], o["along"], o["pL"], o["pR"]
        under, depth = o["under"], o["depth"]
        open_deck = "open deck" in str(o.get("label") or "")
        a_end, b_end = pL - ax * 0.7, pR + ax * 0.7
        L = float(np.hypot(*(b_end - a_end)))
        npan = max(2, int(round(L / 3.2)))
        yaw = math.atan2(along[0], along[1])
        cmid = 0.5 * (a_end + b_end)
        # (the generic deck box now has its own soffit: MeshBuf.add_box(bottom=True), blocker MIA add_box)
        if open_deck:
            w2 = 0.5 * OPEN_DECK_W
            ylo = under + depth + 0.01                      # walking surface (top of the venue deck slab)
            buf.add_box(np.array([cmid[0], under + 0.1 + 0.5 * (ylo - under - 0.1), cmid[1]]), L, ylo - under - 0.1,
                        OPEN_DECK_W, yaw, color=deckc)
            _soffit(buf, cmid, ax, along, L, OPEN_DECK_W, under + 0.1, deckc)
            yhi = ylo + 1.15                                # open railing truss
            top_y = ylo
        else:
            w2 = 0.5 * max(2.6, o["width"]) + 0.06
            ylo, yhi = under + 0.05, under + depth - 0.05
            top_y = under + depth + 0.05
        for sgn in (-1.0, 1.0):
            off = along * (sgn * w2)
            A0, B0 = a_end + off, b_end + off
            for yy in (ylo + 0.08, yhi):
                _beam(buf, np.array([A0[0], yy, A0[1]]), np.array([B0[0], yy, B0[1]]), 0.11, steel)
            for k in range(npan + 1):
                pnt = A0 + (B0 - A0) * (k / npan)
                _beam(buf, np.array([pnt[0], ylo + 0.08, pnt[1]]), np.array([pnt[0], yhi, pnt[1]]), 0.08, steel, segs=4)
                if k < npan:
                    q = A0 + (B0 - A0) * ((k + 1) / npan)
                    lo, hi = (pnt, q) if k % 2 == 0 else (q, pnt)
                    _beam(buf, np.array([lo[0], ylo + 0.08, lo[1]]), np.array([hi[0], yhi, hi[1]]), 0.06, steel, segs=4)
            if not open_deck:
                # glazing band on the body side, just outside the generic box face
                g0 = A0 - along * (sgn * 0.03)
                g1 = B0 - along * (sgn * 0.03)
                _quad2(buf, np.array([g0[0], under + 0.95, g0[1]]), np.array([g1[0], under + 0.95, g1[1]]),
                       np.array([g1[0], under + depth - 0.4, g1[1]]), np.array([g0[0], under + depth - 0.4, g0[1]]), glass)
        if not open_deck:
            # roof cap with a small overhang
            buf.add_box(np.array([cmid[0], under + depth + 0.025, cmid[1]]), L + 0.6, 0.05, 2 * w2 + 0.6, yaw, color=green)
            _soffit(buf, cmid, ax, along, L + 0.6, 2 * w2 + 0.6, under + depth + 0.001, green)
        # stair towers beyond each pier (only where they clear the track envelope + barrier margin and the pit)
        towers = 0
        t_top = (ylo + 1.15) if open_deck else (under + depth)
        for end, pp in ((-1.0, pL), (1.0, pR)):
            tc = pp + ax * (end * 3.4)
            fp = sgeom.Polygon([tc + ax * 2.6 + along * 3.2, tc - ax * 2.6 + along * 3.2, tc - ax * 2.6 - along * 3.2, tc + ax * 2.6 - along * 3.2])
            if env.intersects(fp) or not lp.clear(fp, 1.6, 0.6):
                continue
            gy = float(_ground(ctx, tc[0], tc[1])[0]) - 0.3
            buf.add_box(np.array([tc[0], 0.5 * (gy + t_top), tc[1]]), 5.2, t_top - gy, 6.4, yaw, color=(0.84, 0.85, 0.86, 1))
            buf.add_box(np.array([tc[0], t_top + 0.15, tc[1]]), 5.8, 0.3, 7.0, yaw, color=green)
            towers += 1
        info.append({"s": round(o["s"], 1), "open_deck": open_deck, "soffit_y": round(under, 2), "top_y": round(top_y, 2),
                     "towers": towers, "clearance_m": round(under - o["road_y"], 2)})
    ctx.emit("Permanent_Miami_FootbridgeTrusses", buf, "Steel")
    return info


# ---------------------------------------------------------------------------------------------------------
# Turnpike interchange ramps (MIA-02, MIA-03)
# ---------------------------------------------------------------------------------------------------------
def _build_interchange(ctx: Any, ots: list[dict[str, Any]]) -> dict[str, Any]:
    lp = _lap(ctx)
    deck, piers = MeshBuf(), MeshBuf()
    frame = ctx.track.frame
    seg_path = DATA_DIR / "miami/segment.parquet"
    stats = {"pieces": 0, "length_m": 0.0, "piers": 0, "dropped_over_track_m": 0.0}
    if not seg_path.is_file() or ctx.lidar is None:
        return stats
    roads = [o for o in ots if o["kind"] == "road"]
    # (generic crossing decks now close their slab and girders from below: MeshBuf.add_box(bottom=True))
    # generic crossing deck footprints (+3 m) and their end points
    boxes = []
    for o in roads:
        ax, along, mid, full, w = o["ax"], o["along"], o["mid"], o["full"], o["width"]
        q = [mid + ax * (0.5 * full + 0.5) + along * (0.5 * w + 2.0), mid - ax * (0.5 * full + 0.5) + along * (0.5 * w + 2.0),
             mid - ax * (0.5 * full + 0.5) - along * (0.5 * w + 2.0), mid + ax * (0.5 * full + 0.5) - along * (0.5 * w + 2.0)]
        boxes.append((sgeom.Polygon(q), o))
    env = lp.envelope(6.0)
    pit_c = lp.pit_corr(3.0)
    x0, z0, x1, z1 = IX_BOX
    rows = pq.read_table(seg_path, columns=["id", "class", "road_flags", "geometry"]).to_pylist()
    piece_lines = []
    for row in rows:
        cls = str(row.get("class") or "").lower()
        if cls not in ("motorway", "trunk", "primary", "secondary", "tertiary", "unclassified"):
            continue
        rngs = [f.get("between") or [0.0, 1.0] for f in (row.get("road_flags") or [])
                if isinstance(f, dict) and "is_bridge" in (f.get("values") or [])]
        if not rngs:
            continue
        g = wkb.loads(row["geometry"])
        if g.geom_type != "LineString":
            continue
        co = np.asarray(g.coords, dtype=np.float64)
        lx, lz = frame.lonlat_to_xz(co[:, 0], co[:, 1])
        ln = sgeom.LineString(np.c_[lx, lz])
        for a0, a1 in rngs:
            sub = sops.substring(ln, float(a0) * ln.length, float(a1) * ln.length)
            if sub.geom_type != "LineString" or sub.length < 15.0:
                continue
            bx = sub.bounds
            if bx[2] < x0 or bx[0] > x1 or bx[3] < z0 or bx[1] > z1:
                continue
            piece_lines.append((str(row["id"]), cls, sub))
    for sid, cls, sub in piece_lines:
        n = max(2, int(math.ceil(sub.length / 3.0)) + 1)
        P = np.array([sub.interpolate(d).coords[0] for d in np.linspace(0.0, sub.length, n)])
        gy = _ground(ctx, P[:, 0], P[:, 1])
        ly = _lidar_top(ctx, P[:, 0], P[:, 1], r=1, pct=50.0)
        h = ly - gy
        conf = np.isfinite(h) & (h > 3.5) & (h < 26.0)
        if conf.mean() < 0.4:
            continue
        # keep the confirmed run(s), fill small holes, smooth the deck profile
        y = np.where(conf, ly, np.nan)
        idx = np.arange(n)
        if (~conf).any():
            y = np.interp(idx, idx[conf], y[conf])
        y = gaussian_filter1d(median_filter(y, size=5, mode="nearest"), 2.0, mode="nearest")
        keep = conf.copy()
        # drop the part inside a generic crossing deck footprint; snap the neighbour to the deck end height
        inbox = np.zeros(n, dtype=bool)
        for poly, o in boxes:
            m = shapely.contains_xy(poly, P[:, 0], P[:, 1])
            if m.any():
                inbox |= m
                top = o["under"] + o["depth"]
                rel = P - o["mid"][None, :]
                d_end = np.abs(rel @ o["ax"]) - 0.5 * o["full"]
                near = (np.abs(rel @ o["along"]) < 0.5 * o["width"] + 10.0) & (d_end > -1.0)
                blend = np.clip(1.0 - d_end / 30.0, 0.0, 1.0) * (~m) * near
                y = y * (1 - blend) + top * blend
        over = shapely.contains_xy(env, P[:, 0], P[:, 1]) & ~inbox
        stats["dropped_over_track_m"] += float(over.sum() * sub.length / max(1, n - 1))
        keep &= ~inbox & ~over
        if pit_c is not None:
            keep &= ~shapely.contains_xy(pit_c, P[:, 0], P[:, 1])
        hw = 6.0 if cls == "motorway" else 5.0
        runs = []
        k = 0
        while k < n:
            if keep[k]:
                j = k
                while j + 1 < n and keep[j + 1]:
                    j += 1
                if j - k >= 2:
                    runs.append((k, j))
                k = j + 1
            else:
                k += 1
        for a, b in runs:
            Q = P[a: b + 1]
            Yd = y[a: b + 1]
            # weld the run ends to an adjacent generic crossing deck end (no gap at the joint)
            for end in (0, -1):
                pe = Q[end]
                for poly, o in boxes:
                    if poly.distance(sgeom.Point(pe[0], pe[1])) > 7.0:
                        continue
                    rel = pe - o["mid"]
                    sgn = 1.0 if float(rel @ o["ax"]) >= 0 else -1.0
                    lat_a = float(np.clip(rel @ o["along"], -0.5 * o["width"], 0.5 * o["width"]))
                    pj = o["mid"] + o["ax"] * (sgn * 0.5 * o["full"]) + o["along"] * lat_a
                    yj = o["under"] + o["depth"]
                    if end == 0:
                        Q, Yd = np.vstack([pj[None, :], Q]), np.r_[yj, Yd]
                    else:
                        Q, Yd = np.vstack([Q, pj[None, :]]), np.r_[Yd, yj]
                    stats.setdefault("welds", 0)
                    stats["welds"] = stats["welds"] + 1
                    break
            tg = np.gradient(Q, axis=0)
            tg /= np.maximum(1e-6, np.linalg.norm(tg, axis=1))[:, None]
            rv = np.c_[-tg[:, 1], tg[:, 0]]
            Lp = np.c_[Q[:, 0] - rv[:, 0] * hw, Yd, Q[:, 1] - rv[:, 1] * hw]
            Rp = np.c_[Q[:, 0] + rv[:, 0] * hw, Yd, Q[:, 1] + rv[:, 1] * hw]
            # ribbon edges must stay off the track envelope as well
            bad = shapely.contains_xy(env, Lp[:, 0], Lp[:, 2]) | shapely.contains_xy(env, Rp[:, 0], Rp[:, 2])
            if bad.any():
                good = ~bad
                if good.sum() < 3:
                    continue
                Q, Yd, Lp, Rp, rv = Q[good], Yd[good], Lp[good], Rp[good], rv[good]
            sv = np.r_[0.0, np.cumsum(np.hypot(*np.diff(Q, axis=0).T))]
            if sv[-1] < 6.0:
                continue
            deck.add_ribbon(Lp, Rp, sv, v_scale=0.08)
            depth = 1.5
            drop = np.array([0.0, -depth, 0.0])
            for E, sgn in ((Lp, -1.0), (Rp, 1.0)):
                for kk in range(len(E) - 1):
                    a3, b3 = E[kk], E[kk + 1]
                    if sgn > 0:
                        piers.add_quad(a3 + drop, b3 + drop, b3 + [0, 1.0, 0], a3 + [0, 1.0, 0], color=(0.78, 0.78, 0.76, 1))
                    else:
                        piers.add_quad(b3 + drop, a3 + drop, a3 + [0, 1.0, 0], b3 + [0, 1.0, 0], color=(0.78, 0.78, 0.76, 1))
            # soffit
            Ls, Rs = Lp + drop, Rp + drop
            piers.add_ribbon(Rs, Ls, sv, v_scale=0.08, force_up=False)
            # piers every ~32 m (two columns), ground to soffit, never in the track envelope + 3 m / pit corridor
            nxt = 12.0
            for kk in range(len(Q)):
                if sv[kk] < nxt:
                    continue
                nxt = sv[kk] + 32.0
                for sg in (-1.0, 1.0):
                    pc = Q[kk] + rv[kk] * (sg * (hw - 1.6))
                    fp = sgeom.Point(pc[0], pc[1]).buffer(1.2)
                    if not lp.clear(fp, 3.0, 2.0):
                        continue
                    g0 = float(_ground(ctx, pc[0], pc[1])[0]) - 0.5
                    top = float(Yd[kk]) - depth
                    if top - g0 < 2.0:
                        continue
                    piers.add_cylinder(np.array([pc[0], g0, pc[1]]), np.array([pc[0], top, pc[1]]), 0.85, 0.8, 10, color=(0.74, 0.74, 0.72, 1))
                    stats["piers"] += 1
            stats["pieces"] += 1
            stats["length_m"] += float(sv[-1])
    ctx.emit("Permanent_Miami_ElevatedHighways", deck, "AsphaltMain")
    ctx.emit("Permanent_Miami_HighwayPiers", piers, "Concrete")
    stats["length_m"] = round(stats["length_m"], 1)
    stats["dropped_over_track_m"] = round(stats["dropped_over_track_m"], 1)
    return stats


# ---------------------------------------------------------------------------------------------------------
# Start line, grid and gantry (MIA-14)
# ---------------------------------------------------------------------------------------------------------
def _build_start(ctx: Any) -> dict[str, Any]:
    lp = _lap(ctx)
    mk = ctx.overrides["markings"]
    # Share the painted start and gantry stations with grid paint, film QA and provenance.
    s_start = ctx.builder.start_line_s
    s_gantry = ctx.builder.gantry_s
    gantry, lights = MeshBuf(), MeshBuf()
    fr = lp.frame_at(s_gantry)
    t2 = fr["t"][[0, 2]] / max(1e-9, float(np.hypot(fr["t"][0], fr["t"][2])))
    r2 = fr["rv"][[0, 2]] / max(1e-9, float(np.hypot(fr["rv"][0], fr["rv"][2])))
    c2 = fr["c"][[0, 2]]
    setback = max(1.5, float(mk.get("gantry_setback_m", 3.75)))
    legs = {}
    pit_c = lp.pit_corr(0.5 + 0.8)
    for sd in (-1.0, 1.0):
        hw = fr["hw_r"] if sd > 0 else fr["hw_l"]
        d = hw + setback + 0.45
        for _ in range(80):
            p = c2 + r2 * (sd * d)
            if pit_c is None or not pit_c.intersects(sgeom.Point(p[0], p[1]).buffer(0.5)):
                break
            d += 0.5
        legs[sd] = c2 + r2 * (sd * d)
    ybar = 0.5 * (fr["yl"] + fr["yr"])
    beam_lo, beam_hi = ybar + 5.75, ybar + 7.05
    yawg = math.atan2(t2[0], t2[1])
    steel = (0.20, 0.22, 0.25, 1)
    for sd, p in legs.items():
        g0 = float(_ground(ctx, p[0], p[1])[0]) - 0.3
        for cx_, cz_ in ((-0.4, -0.4), (0.4, -0.4), (0.4, 0.4), (-0.4, 0.4)):
            q = p + r2 * cx_ + t2 * cz_
            gantry.add_box(np.array([q[0], 0.5 * (g0 + beam_hi), q[1]]), 0.16, beam_hi - g0, 0.16, yawg, color=steel)
        yy = g0 + 1.2
        while yy < beam_hi - 0.3:
            for (ea, eb) in (((-0.4, -0.4), (0.4, -0.4)), ((-0.4, 0.4), (0.4, 0.4)), ((-0.4, -0.4), (-0.4, 0.4)), ((0.4, -0.4), (0.4, 0.4))):
                qa, qb = p + r2 * ea[0] + t2 * ea[1], p + r2 * eb[0] + t2 * eb[1]
                _beam(gantry, np.array([qa[0], yy, qa[1]]), np.array([qb[0], yy + 0.6, qb[1]]), 0.05, steel, segs=4)
            yy += 1.2
    pL, pR = legs[-1.0], legs[1.0]
    span = float(np.hypot(*(pR - pL)))
    bc = 0.5 * (pL + pR)
    for dy in (beam_lo + 0.08, beam_hi - 0.08):
        for dt in (-0.55, 0.55):
            q = bc + t2 * dt
            gantry.add_box(np.array([q[0], dy, q[1]]), 0.16, 0.16, span + 0.8, math.atan2(r2[0], r2[1]), color=steel)
    npan = max(4, int(round(span / 1.6)))
    for k in range(npan + 1):
        f = k / npan
        p = pL + (pR - pL) * f
        for dt in (-0.55, 0.55):
            q = p + t2 * dt
            _beam(gantry, np.array([q[0], beam_lo + 0.08, q[1]]), np.array([q[0], beam_hi - 0.08, q[1]]), 0.05, steel, segs=4)
            if k < npan:
                q2 = pL + (pR - pL) * ((k + 1) / npan) + t2 * dt
                lo, hi = (q, q2) if k % 2 == 0 else (q2, q)
                _beam(gantry, np.array([lo[0], beam_lo + 0.08, lo[1]]), np.array([hi[0], beam_hi - 0.08, hi[1]]), 0.04, steel, segs=4)
    # light panel facing the grid (upstream), 2 rows x 5 pods, plus two blank timing boards
    face = bc - t2 * 0.85
    panel_c = c2 - t2 * 0.85
    gantry.add_box(np.array([panel_c[0], 0.5 * (beam_lo + beam_hi), panel_c[1]]), 5.6, beam_hi - beam_lo, 0.3, yawg, color=(0.05, 0.05, 0.06, 1))
    for row_y in (beam_lo + 0.40, beam_lo + 0.95):
        for p_i in range(-2, 3):
            q = panel_c + r2 * (p_i * 1.05) - t2 * 0.2
            lights.add_box(np.array([q[0], row_y, q[1]]), 0.42, 0.42, 0.12, yawg, color=(0.95, 0.12, 0.10, 1))
    for sgn in (-1.0, 1.0):
        q = face + r2 * (sgn * 0.5 * span * 0.62)
        gantry.add_box(np.array([q[0], 0.5 * (beam_lo + beam_hi), q[1]]), 3.2, beam_hi - beam_lo - 0.2, 0.2, yawg, color=(0.10, 0.11, 0.13, 1))
    ctx.bufs["Temporary_Track_StartGantry"] = gantry
    ctx.bufs["Temporary_Track_StartLights"] = lights
    return {"s_start_m": round(s_start, 2), "s_gantry_m": round(s_gantry, 2), "gantry_span_m": round(span, 2),
            "beam_bottom_above_road_m": round(beam_lo - ybar, 2)}


# ---------------------------------------------------------------------------------------------------------
# 2026 five-deck marina hospitality structure. MSC's 29 Jan release supplies
# overall dimensions and an aerial design view, not survey-grade corner positions.
def _build_marina(ctx: Any) -> dict[str, Any]:
    lp = _lap(ctx)
    x0, z0, x1, z1 = MARINA_WIN
    env = lp.envelope(12.2)
    length, breadth, height = 264 * .3048, 96 * .3048, 50 * .3048
    # The bow faces the west hairpin. Reserve an apron on each side of the hull.
    hx, hz = length / 2 + 3, breadth / 2 + 6
    candidates = sorted((math.hypot(x - MARINA_REF_XZ[0], z - MARINA_REF_XZ[1]), x, z)
                        for x in np.arange(x0, x1, 2.0) for z in np.arange(z0, z1, 2.0))
    for distance, cx, cz in candidates:
        fp = sgeom.box(cx - hx, cz - hz, cx + hx, cz + hz)
        if not env.intersects(fp):
            break
    else:
        raise ValueError("Miami marina has no clear site in the T6–T8 infield")
    ctx.state["marina_poly"] = fp
    x, z = np.asarray(fp.exterior.coords).T
    ground = _ground(ctx, x, z)
    gy = float(ground.max()) + 0.12
    origin = np.array([cx, gy, cz])
    white = MeshBuf()
    navy = MeshBuf()
    deck = MeshBuf()
    glass = MeshBuf()
    water = MeshBuf()
    spectators = ctx.B("Temporary_Spectators", "Spectators")

    def box(buf, x, y, z, length, high, width):
        buf.add_box(origin + [x, y, z], length, high, width, bottom=True)

    # Long tapered decks with a radiused bow and a flat stern. Each cross
    # section contains the full beam so no fan triangle crosses a concave edge.
    def slab(buf, nose, stern, half_width, base, high):
        stations = [(nose + d, half_width * scale) for d, scale in
                    [(0, .09), (.8, .32), (2.2, .59), (4.5, .82), (7.5, .96), (10.5, 1)]]
        stations += [(stern - 1.2, half_width), (stern, half_width - .9)]
        for i, ((x0, w0), (x1, w1)) in enumerate(zip(stations, stations[1:])):
            a, b = origin + [x0, base, -w0], origin + [x0, base, w0]
            c, d = origin + [x1, base, w1], origin + [x1, base, -w1]
            up = np.array([0, high, 0])
            buf.add_quad(a + up, b + up, c + up, d + up)
            buf.add_quad(a, d, c, b)
            for p, q in [(b, c), (d, a)] + ([(a, b)] if i == 0 else []) + ([(c, d)] if i == len(stations) - 2 else []):
                buf.add_quad(p, q, q + up, p + up)

    depth = gy - float(ground.min()) + .45
    box(deck, 0, -depth / 2, 0, 2 * hx, depth, 2 * hz)
    slab(navy, -length / 2, length / 2, breadth / 2, -.1, 1.05)
    slab(white, -length / 2, length / 2, breadth / 2, .95, .5)

    # Pool and open cabanas along the front deck.
    box(white, -24, 1.62, 0, 12.0, .34, 10.4)
    box(water, -24, 1.80, 0, 11.4, .06, 9.8)
    for side in (-1, 1):
        for x in np.arange(-26, 29, 6):
            box(white, x, 2.9, side * 16.9, 5.6, .18, 4.2)
            for dx in (-2.6, 2.6):
                for dz in (-1.9, 1.9):
                    box(white, x + dx, 1.4, side * (16.9 + dz), .11, 2.8, .11)
            box(navy, x, .49, side * 16.9, 4.7, .98, 1.7)
        for x in (-29, -24, -19):
            p = origin + [x, 1.45, side * 8]
            _beam(white, p, p + [0, 2.5, 0], .055, (1, 1, 1, 1))
            white.add_cylinder(p + [0, 2.38, 0], p + [0, 2.83, 0], 1.85, .2, 12)

    # Four progressively inset terraces above the open pool deck.
    for tier in range(4):
        y = 1.45 + tier * 3.05
        front, rear, half = -15 + tier * 5, 36 - tier * 3, 13.5 - tier * 1.65
        mid = (front + rear) / 2
        span = rear - front
        box(glass, mid, y + 1.32, 0, span - 4, 2.64, 2 * (half - 3))
        for side in (-1, 1):
            rail_z = side * (half - .14)
            for x in np.linspace(front + 1, rear - 1, int(span / 3.5)):
                box(white, x, y + 1.36, rail_z, .15, 2.72, .17)
            box(white, mid, y + 1.03, rail_z, span - 2, .07, .09)
            box(navy, mid, y + .34, rail_z, span - 2, .6, .1)
            a = origin + [front + 1, y + .17, rail_z - side * .35]
            b = a + [span - 2, 0, 0]
            rise = np.array([0, 1.25, -side * 1.65])
            spectators.add_quad(a, b, b + rise, a + rise, (0, 0), (span / 14, 0),
                                (span / 14, .22), (0, .22))
        slab(white, front - 2, rear + .6, half + .45, y + 2.63, .25)
        slab(navy, front - 2, rear + .6, half + .45, y + 2.88, .17)
    box(navy, 10, 14.18, 0, 9, 1.06, 6)
    for x in (7.6, 10, 12.4):
        _beam(white, origin + [x, 14.71, 0], origin + [x, height, 0], .74, (1, 1, 1, 1), 12)
    for name, buf, mat in (
        ("Temporary_Miami_MarinaWater", water, "Water"),
        ("Temporary_Miami_MarinaBoardwalk", deck, "TeakDeck"),
        ("Temporary_Miami_MarinaClub", white, "YachtWhite"),
        ("Temporary_Miami_MarinaGlazing", glass, "GlassDark"),
        ("Temporary_Miami_MarinaFascia", navy, "MiamiNavy"),
    ):
        ctx.emit(name, buf, mat)
    lon, lat = ctx.frame.xz_to_lonlat(cx, cz)
    return {"placed": True, "decks": 5, "centre_xz": [float(cx), float(cz)],
            "centre_ll": [round(float(lon), 7), round(float(lat), 7)],
            "dist_to_ref_site_m": round(distance, 1), "size_m": [length, breadth, height],
            "dist_to_centreline_m": round(float(lp.tree.query([cx, cz])[0]), 1)}


# ---------------------------------------------------------------------------------------------------------
# Pit wall along the entry and exit lanes (generic wall covers 16-84 % of the pit samples only)
# ---------------------------------------------------------------------------------------------------------
def _extend_pit_wall(ctx: Any) -> dict[str, Any]:
    from ..environment import _add_extruded_wall
    lp = _lap(ctx)
    P = lp.pit
    M = len(P)
    if M < 8 or "Permanent_Track_PitWall" not in ctx.bufs:
        return {}
    wall = ctx.bufs["Permanent_Track_PitWall"]
    hw = lp.pit_hw
    pfwd = np.gradient(P, axis=0)
    pfwd /= np.maximum(1e-6, np.linalg.norm(pfwd, axis=1))[:, None]
    pright = np.column_stack([-pfwd[:, 2], np.zeros(M), pfwd[:, 0]])
    ps = np.concatenate([[0.0], np.cumsum(np.linalg.norm(np.diff(P, axis=0), axis=1))])
    i0, i1 = int(M * 0.16), int(M * 0.84)
    _, j = lp.tree.query(P[:, [0, 2]])
    to_track = lp.xz[j] - P[:, [0, 2]]
    side_k = np.sign(to_track[:, 0] * pright[:, 0] + to_track[:, 1] * pright[:, 2])
    w_sign = 1.0 if float(np.median(side_k[i0:i1])) >= 0 else -1.0
    wpts = P + pright * (w_sign * (hw + 0.35))
    env = lp.envelope(0.3)
    ok = ~shapely.contains_xy(env, wpts[:, 0], wpts[:, 2])
    pt = np.asarray(getattr(ctx.track, "pit_tunnel", np.zeros(0, dtype=bool)), dtype=bool).reshape(-1)
    if len(pt) == M:
        ok &= ~pt
    added = 0.0
    for k in list(range(0, i0)) + list(range(i1 - 1, M - 1)):
        if not (ok[k] and ok[k + 1]):
            continue
        _add_extruded_wall(wall, wpts[k], wpts[k + 1], 0.0, 1.15, 0.42, pright[k] * w_sign, 0.25, ps[k], ps[k + 1])
        added += float(ps[k + 1] - ps[k])
    return {"added_m": round(added, 1)}


# ---------------------------------------------------------------------------------------------------------
# Hooks
# ---------------------------------------------------------------------------------------------------------
def claim_building(ctx: Any, sp: sgeom.Polygon, row: dict[str, Any]) -> bool:
    """Take the Hard Rock Stadium footprint out of the generic building generator."""
    if str(row.get("id")) == STADIUM_ID or (sp.area > 30000.0 and row.get("class") == "stadium"):
        prev = ctx.state.get("stadium_poly")
        ctx.state["stadium_poly"] = sp if prev is None else prev.union(sp)
        return True
    return False


def build(ctx: Any) -> None:
    rep: dict[str, Any] = {}
    sp = ctx.state.get("stadium_poly")
    if sp is not None:
        if sp.geom_type != "Polygon":
            sp = max(getattr(sp, "geoms", [sp]), key=lambda g: g.area)
        rep["stadium"] = _build_stadium(ctx, sp)
    ots = _over_track(ctx)
    rep["footbridges"] = _build_footbridges(ctx, ots)
    rep["interchange"] = _build_interchange(ctx, ots)
    rep["start"] = _build_start(ctx)
    rep["pit_wall"] = _extend_pit_wall(ctx)
    rep["marina"] = _build_marina(ctx)
    ctx.state["miami_report"] = rep
    print("[venue.miami] " + json.dumps(rep, default=float))


def extra_instances(ctx: Any, add: Any, rng: np.random.Generator) -> None:
    """Trees from OSM natural=tree/tree_row and the LiDAR x NAIP crown file (nearest the track first)."""
    lp = _lap(ctx)
    frame = ctx.track.frame
    cands: list[tuple[float, str, float, float, float]] = []   # (priority dist, kind, x, z, height)
    p_osm = DATA_DIR / "miami/osm-trees.json"
    p_lid = DATA_DIR / "miami/ortho-trees.json"
    pts_osm = []
    if p_osm.is_file():
        for lon, lat, leaf, _kind, _id in json.loads(p_osm.read_text())["trees"]:
            x, z = frame.lonlat_to_xz(float(lon), float(lat))
            pts_osm.append((float(x), float(z), "Island" if leaf == "broadleaved" else "Palm"))
    lid = []
    if p_lid.is_file():
        for lon, lat, h, kind, _d in json.loads(p_lid.read_text())["trees"]:
            x, z = frame.lonlat_to_xz(float(lon), float(lat))
            lid.append((float(x), float(z), "Palm" if kind == "palm" else "Island", float(h)))
    osm_tree = cKDTree(np.array([[p[0], p[1]] for p in pts_osm])) if pts_osm else None
    for x, z, kind in pts_osm:
        d = float(lp.tree.query([x, z])[0])
        cands.append((d - 40.0, kind, x, z, 9.0))     # OSM-mapped trees first
    for x, z, kind, h in lid:
        if osm_tree is not None and osm_tree.query([x, z])[0] < 4.0:
            continue
        d = float(lp.tree.query([x, z])[0])
        cands.append((d, kind, x, z, h))
    cands.sort(key=lambda c: (round(c[0], 3), c[2], c[3]))
    marina = ctx.state.get("marina_poly")
    budget = {"Palm": 372, "Island": 372}
    for d, kind, x, z, h in cands:
        if budget[kind] <= 0:
            continue
        _, i = lp.tree.query([x, z])
        if float(np.hypot(x - lp.xz[int(i), 0], z - lp.xz[int(i), 1])) < lp.hw_max[int(i)] + 4.5:
            continue
        if marina is not None and marina.contains(sgeom.Point(x, z)):
            continue
        yaw = (2.0 * _u("miami", "tree", round(x, 1), round(z, 1)) - 1.0) * math.pi
        if kind == "Palm":
            sc = float(np.clip(h / 11.0, 0.7, 1.6))
        else:
            sc = float(np.clip(h / 8.5, 0.55, 1.85))
        add(kind, x, z, yaw, sc)
        budget[kind] -= 1
