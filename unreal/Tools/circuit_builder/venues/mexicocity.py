"""Mexico City (Autodromo Hermanos Rodriguez) bespoke venue structures (W2-mexicocity, 2026-12-14).

Everything is placed from data (Overture footprints, OSM nodes, the track), never from lap fractions.
Generic architectural forms only: no lettering, logos, sponsor names or signage.

  * Foro Sol stadium bowl (MEX-01): the C-shaped open-air stand the stadium section (T13-T15) runs
    through, built from its Overture footprints (fdfa64f6 north arm, 83a01435 west/south arm and
    2c167f87, the part over the track). Sections are cast from the infield centre of the C (the largest
    part of the footprint hull that is not stand); every section is a stepped orange seating rake (crowd
    risers, orange treads), a rear parapet and a concrete back facade with fins. Where the track passes
    under the west arm (the declared 'stadium stand passage' grandstand_wing deck, bridges.over_track)
    the rows lower than the deck top + 0.4 m are left out and the facade starts at the deck top; anywhere
    else every quad that comes within the track envelope + 3 m (or the pit corridor + 2 m) is dropped.
        Permanent_Mexicocity_Stadium_Seats   (Spectators: crowd risers, orange vertex tint)
        Permanent_Mexicocity_Stadium_Treads  (Concrete, orange seats)
        Permanent_Mexicocity_Stadium_Frame   (Concrete: facade, fins, parapet, end walls, portal fascia)
  * Tridente canopy (MEX-04): the white folded membrane roof over the baseball stadium main stand
    (Overture 7137dc13, class roof). Folds radiate from the home-plate box (Overture 793d5aa1); the
    canopy is clipped to stay outside the track envelope + 10 m (barrier 7 m + 3 m, MEX-02) and stands on
    three-pronged steel supports along its back edge.
        Permanent_Mexicocity_Landmark_Tridente, Permanent_Mexicocity_Landmark_TridenteSupports
  * Palacio de los Deportes dome (MEX-04): faceted copper dome on the Overture building part c6c92569
    (15 501 m2 -> 140 m diameter) with a glazed drum; Overture 9cb58594 (the hall) is claimed.
        Permanent_Mexicocity_Landmark_PalacioDome (CopperRoof), Permanent_Mexicocity_Landmark_PalacioDrum
  * Pit wall (MEX-03): the generic wall (environment._pit_lane) is rebuilt with the same geometry but only
    where both faces stay outside the track envelope + 1.05 m (the qa_geometry corridor is hw + 1 m); the
    OSM pit exit lane converges with the track inside the generic 16-84 % wall window.
  * Start grid (MEX-09): station 0 remains the original replay reference. The 22 slots and
    the start-light gantry are re-placed at the start line (OSM node 13826403209, relation role=start, the
    front of the painted slot marks on the Esri z19 imagery); the FIA control stripe precedes the start by 230 m.
Nothing is random: per-element variation uses crc32 of stable keys.
"""
from __future__ import annotations

import json
import math
import zlib
from typing import Any

import numpy as np
import shapely
import shapely.geometry as sgeom
from scipy.spatial import cKDTree

from ..environment import MeshBuf, _add_extruded_wall, _triangulate_polygon_xz

# Overture footprints
FORO_SOL_IDS = {
    "fdfa64f6-6bce-4f3b-9648-c9af1e70bb89",   # north arm (OSM way 377679562)
    "83a01435-c765-4198-a18e-4bdbaa877594",   # west / south arm (OSM way 1315400018)
    "2c167f87-116b-43f0-a17d-c00575e122d2",   # the stand over the track (passage)
}
TRIDENTE_ID = "7137dc13-3f01-4ff9-b409-811de0e13421"   # class roof, 15 737 m2
PALACIO_ID = "9cb58594-94dd-4379-81f9-fc9b3128980b"    # hall footprint, 31 131 m2
# Overture building_part c6c92569-4459-3a4d-a2cc-2269b5a0cb35 (the dome): centroid and area
PALACIO_DOME_LL = (-99.0997968, 19.4052886)
PALACIO_DOME_AREA_M2 = 15501.0
# Home-plate box (Overture 793d5aa1 'Palco Central' centroid): the Tridente folds radiate from it
HOME_PLATE_LL = (-99.085682, 19.404156)
# Declared 'stadium stand passage' (bridges.over_track grandstand_wing) and its deck
PASSAGE_LL = (-99.0964371, 19.4052037)
PASSAGE_HALF_ALONG_M = 20.0      # width_m 40 / 2
PASSAGE_DECK_TOP_M = 8.0         # clearance 6.0 + deck 2.0
# Start line: OSM node 13826403209 (relation 16251935 role=start)

ORANGE = (0.93, 0.46, 0.20, 1.0)
ORANGE_DARK = (0.80, 0.38, 0.17, 1.0)
CROWD_TINT = (1.0, 0.80, 0.66, 1.0)
CONC = (0.80, 0.79, 0.76, 1.0)
CONC_DARK = (0.55, 0.55, 0.54, 1.0)
WHITE = (0.97, 0.97, 0.98, 1.0)
UNDER = (0.80, 0.82, 0.85, 1.0)
STEEL_WHITE = (0.90, 0.91, 0.92, 1.0)

MATERIAL_OVERRIDES = {
    "CopperRoof": {"color": (0.50, 0.27, 0.16), "rough": 0.46, "metal": 0.55},
}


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
        rv = L(np.asarray(self.T.right_vec, dtype=np.float64))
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


def _lap(ctx: Any) -> _Lap:
    lp = ctx.state.get("_mex_lap")
    if lp is None:
        lp = _Lap(ctx)
        ctx.state["_mex_lap"] = lp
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


def _xz(ctx: Any, ll: tuple[float, float]) -> np.ndarray:
    x, z = ctx.frame.lonlat_to_xz(np.array([ll[0]]), np.array([ll[1]]))
    return np.array([float(np.asarray(x).reshape(-1)[0]), float(np.asarray(z).reshape(-1)[0])])


def _quad2(buf: MeshBuf, a, b, c, d, color, uv=None) -> None:
    """Double-sided quad."""
    if uv is None:
        buf.add_quad(a, b, c, d, color=color)
        buf.add_quad(a, d, c, b, color=color)
    else:
        buf.add_quad(a, b, c, d, uv[0], uv[1], uv[2], uv[3], color=color)
        buf.add_quad(a, d, c, b, uv[0], uv[3], uv[2], uv[1], color=color)


def _flat_tris(buf: MeshBuf, P: np.ndarray, idx: np.ndarray, color, flip: bool = False, uv_scale: float = 0.08) -> None:
    """Add indexed triangles as flat-shaded triangles (own vertices and normals)."""
    if len(idx) == 0:
        return
    tri = P[idx.reshape(-1, 3)]
    if flip:
        tri = tri[:, [0, 2, 1]]
    nrm = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    ln = np.linalg.norm(nrm, axis=1)
    keep = ln > 1e-6
    tri, nrm = tri[keep], nrm[keep] / ln[keep][:, None]
    p = tri.reshape(-1, 3)
    n = np.repeat(nrm, 3, axis=0)
    uv = p[:, [0, 2]] * uv_scale
    col = np.repeat(np.asarray([color], dtype=np.float32), len(p), axis=0)
    buf.add(p, n, uv, np.arange(len(p), dtype=np.uint32), col)


# ---------------------------------------------------------------------------------------------------------
# Foro Sol bowl (MEX-01)
# ---------------------------------------------------------------------------------------------------------
def _ray_hits(poly: Any, c: np.ndarray, ang: float, R: float = 420.0) -> tuple[float, float] | None:
    d = np.array([math.cos(ang), math.sin(ang)])
    seg = sgeom.LineString([tuple(c), tuple(c + d * R)])
    hit = poly.intersection(seg)
    if hit.is_empty:
        return None
    pts = []
    for g in getattr(hit, "geoms", [hit]):
        if g.geom_type == "LineString":
            pts.extend(np.asarray(g.coords))
        elif g.geom_type == "Point":
            pts.append(np.asarray(g.coords)[0])
    if not pts:
        return None
    r = np.hypot(*(np.asarray(pts) - c).T)
    return float(r.min()), float(r.max())


def _build_bowl(ctx: Any) -> dict[str, Any]:
    parts = ctx.state.get("mex_foro_sol") or []
    if not parts:
        return {"built": False}
    lp = _lap(ctx)
    poly = shapely.union_all([p.buffer(2.0) for p in parts]).buffer(-2.0)
    if poly.geom_type != "Polygon":
        poly = max(getattr(poly, "geoms", [poly]), key=lambda g: g.area)
    hull = poly.convex_hull
    inner = hull.difference(poly.buffer(1.0))
    inner = max(getattr(inner, "geoms", [inner]), key=lambda g: g.area)
    cen = np.array([inner.centroid.x, inner.centroid.y])

    # Passage: the declared grandstand_wing deck (bridges.over_track) where the track runs under the west arm
    pxz = _xz(ctx, PASSAGE_LL)
    s_pass = lp.s_of_xz(float(pxz[0]), float(pxz[1]))
    i_pass = lp.at(s_pass)[0]
    y_deck = float(lp.road_top[i_pass]) + PASSAGE_DECK_TOP_M
    env3 = lp.envelope(3.0)
    pitc = lp.pit_corr(2.0)

    def zone(pts2: np.ndarray) -> str:
        pts2 = np.atleast_2d(pts2)
        g = shapely.MultiPoint(pts2).convex_hull.buffer(0.3)
        if not (env3.intersects(g) or (pitc is not None and pitc.intersects(g))):
            return "free"
        for x, z in pts2:
            ds = abs(((lp.s_of_xz(float(x), float(z)) - s_pass) + 0.5 * lp.lap) % lp.lap - 0.5 * lp.lap)
            if ds > PASSAGE_HALF_ALONG_M - 1.0:
                return "drop"
        return "over"

    N = 288
    angs = np.linspace(0.0, 2.0 * math.pi, N, endpoint=False)
    hits = [_ray_hits(poly, cen, a) for a in angs]
    ok = np.array([h is not None and (h[1] - h[0]) >= 9.0 for h in hits])
    rin = np.array([h[0] if h else 0.0 for h in hits])
    rout = np.array([h[1] if h else 0.0 for h in hits])
    dirs = np.c_[np.cos(angs), np.sin(angs)]
    I = cen[None, :] + dirs * rin[:, None]
    O = cen[None, :] + dirs * rout[:, None]
    D = rout - rin
    gy_all = np.minimum(_ground(ctx, I[:, 0], I[:, 1]), _ground(ctx, O[:, 0], O[:, 1]))
    seats, treads, frame = MeshBuf(), MeshBuf(), MeshBuf()
    st = {"sections": 0, "quads_dropped": 0, "quads_over_track": 0, "rows_left_out_over_track": 0}
    H_FRONT, TIER_D = 2.6, 2.3
    back_f = 0.94           # last row at 94 % of the depth; the rest is the rear walkway

    def rake(k: int) -> tuple[float, int]:
        H = float(np.clip(3.0 + 0.5 * D[k], 10.0, 22.0))
        return H, max(3, int(round(back_f * D[k] / TIER_D)))

    for k in range(N):
        k1 = (k + 1) % N
        if not (ok[k] and ok[k1]):
            continue
        if abs(D[k] - D[k1]) > 12.0:
            continue
        gy = float(min(gy_all[k], gy_all[k1]))
        Hk, nk = rake(k)
        Hk1, nk1 = rake(k1)
        nt = max(nk, nk1)
        st["sections"] += 1
        L = float(np.hypot(*(I[k1] - I[k])))
        Lo = float(np.hypot(*(O[k1] - O[k])))
        rise_a, rise_b = (Hk - H_FRONT) / nt, (Hk1 - H_FRONT) / nt
        first_kept = None
        for t in range(nt):
            f0, f1 = back_f * t / nt, back_f * (t + 1) / nt
            a0 = I[k] + (O[k] - I[k]) * f0
            b0 = I[k1] + (O[k1] - I[k1]) * f0
            a1 = I[k] + (O[k] - I[k]) * f1
            b1 = I[k1] + (O[k1] - I[k1]) * f1
            ya0 = gy + H_FRONT + rise_a * t
            yb0 = gy + H_FRONT + rise_b * t
            r_lo_a, r_lo_b = ya0 - rise_a, yb0 - rise_b
            zq = zone(np.vstack([a0, b0, b1, a1]))
            if zq == "drop":
                st["quads_dropped"] += 1
                continue
            if zq == "over":
                if min(r_lo_a, r_lo_b) < y_deck + 0.2:
                    st["rows_left_out_over_track"] += 1
                    continue
                st["quads_over_track"] += 1
            if first_kept is None:
                first_kept = (t, a0, b0, r_lo_a, r_lo_b)
            # riser (crowd, faces the infield) from the previous tread to this tread
            col = CROWD_TINT if _u("mex_row", k // 6, t) > 0.12 else (0.85, 0.62, 0.48, 1.0)
            vv = 0.125 * (1 + (t % 7))
            seats.add_quad([a0[0], r_lo_a, a0[1]], [b0[0], r_lo_b, b0[1]], [b0[0], yb0, b0[1]], [a0[0], ya0, a0[1]],
                           (0.0, vv), (L / 22.0, vv), (L / 22.0, vv - 0.125), (0.0, vv - 0.125), color=col)
            seats.add_quad([a0[0], r_lo_a, a0[1]], [a0[0], ya0, a0[1]], [b0[0], yb0, b0[1]], [b0[0], r_lo_b, b0[1]],
                           (0.0, vv), (0.0, vv - 0.125), (L / 22.0, vv - 0.125), (L / 22.0, vv), color=col)
            tc = ORANGE if (t + k // 12) % 9 else ORANGE_DARK
            _quad2(treads, [a0[0], ya0, a0[1]], [b0[0], yb0, b0[1]], [b1[0], yb0, b1[1]], [a1[0], ya0, a1[1]], tc)
        # front podium wall / portal fascia below the first kept row
        if first_kept is not None:
            t0, a0, b0, lo_a, lo_b = first_kept
            zf = zone(np.vstack([a0, b0]))
            if zf != "drop":
                lo = y_deck if zf == "over" else gy - 0.3
                if min(lo_a, lo_b) > lo + 0.05:
                    _quad2(frame, [a0[0], lo, a0[1]], [b0[0], lo, b0[1]], [b0[0], lo_b, b0[1]], [a0[0], lo_a, a0[1]],
                           CONC_DARK if zf == "over" else CONC)
        # rear walkway, parapet and back facade with fins
        wa = I[k] + (O[k] - I[k]) * back_f
        wb = I[k1] + (O[k1] - I[k1]) * back_f
        zw = zone(np.vstack([wa, wb, O[k], O[k1]]))
        if zw == "drop":
            st["quads_dropped"] += 1
            continue
        _quad2(frame, [wa[0], Hk + gy, wa[1]], [wb[0], Hk1 + gy, wb[1]], [O[k1][0], Hk1 + gy, O[k1][1]], [O[k][0], Hk + gy, O[k][1]], CONC)
        _quad2(frame, [O[k][0], Hk + gy, O[k][1]], [O[k1][0], Hk1 + gy, O[k1][1]],
               [O[k1][0], Hk1 + gy + 1.2, O[k1][1]], [O[k][0], Hk + gy + 1.2, O[k][1]], CONC)
        zo = zone(np.vstack([O[k], O[k1]]))
        f_lo = y_deck if zo == "over" else gy - 0.3
        _quad2(frame, [O[k][0], f_lo, O[k][1]], [O[k1][0], f_lo, O[k1][1]],
               [O[k1][0], Hk1 + gy, O[k1][1]], [O[k][0], Hk + gy, O[k][1]], CONC_DARK if k % 2 else CONC,
               uv=((0, 0), (Lo / 4.0, 0), (Lo / 4.0, Hk / 4.0), (0, Hk / 4.0)))
        if k % 3 == 0 and zo == "free":
            dvec = (O[k] - I[k]) / max(1e-6, float(np.hypot(*(O[k] - I[k]))))
            fc = O[k] + dvec * 0.5
            if zone(np.vstack([fc - 0.6, fc + 0.6])) == "free":
                frame.add_box(np.array([fc[0], 0.5 * (gy - 0.3 + gy + Hk + 1.6), fc[1]]), 0.9, Hk + 1.9, 1.0,
                              math.atan2(dvec[0], dvec[1]), color=CONC)
    # end walls where the bowl stops (arm ends)
    for k in range(N):
        kp, kn = (k - 1) % N, (k + 1) % N
        if not ok[k] or (ok[kp] and ok[kn]):
            continue
        if zone(np.vstack([I[k], O[k]])) != "free":
            continue
        gy = float(gy_all[k])
        Hk, _ = rake(k)
        prof = [(0.0, gy + H_FRONT), (back_f, gy + Hk), (1.0, gy + Hk + 1.2)]
        pts = [I[k] + (O[k] - I[k]) * f for f, _ in prof]
        for (fa, ya), (fb, yb), pa, pb in zip(prof[:-1], prof[1:], pts[:-1], pts[1:]):
            _quad2(frame, [pa[0], gy - 0.3, pa[1]], [pb[0], gy - 0.3, pb[1]], [pb[0], yb, pb[1]], [pa[0], ya, pa[1]], CONC)
    ctx.emit("Permanent_Mexicocity_Stadium_Seats", seats, "Spectators")
    ctx.emit("Permanent_Mexicocity_Stadium_Treads", treads, "Concrete")
    ctx.emit("Permanent_Mexicocity_Stadium_Frame", frame, "Concrete")
    st.update(built=True, centre_xz=[round(float(cen[0]), 1), round(float(cen[1]), 1)], footprint_m2=round(poly.area),
              depth_m=[round(float(D[ok].min()), 1), round(float(D[ok].max()), 1)], passage_s_m=round(s_pass, 1),
              deck_top_y=round(y_deck, 2), section_count=int(ok.sum()))
    return st


# ---------------------------------------------------------------------------------------------------------
# Tridente canopy (MEX-04)
# ---------------------------------------------------------------------------------------------------------
def _build_tridente(ctx: Any) -> dict[str, Any]:
    parts = ctx.state.get("mex_tridente") or []
    if not parts:
        return {"built": False}
    lp = _lap(ctx)
    poly = shapely.union_all(parts)
    poly = poly.difference(lp.envelope(10.0))
    pc = lp.pit_corr(4.0)
    if pc is not None:
        poly = poly.difference(pc)
    polys = [g for g in getattr(poly, "geoms", [poly]) if g.geom_type == "Polygon" and g.area > 40.0]
    if not polys:
        return {"built": False}
    foc = _xz(ctx, HOME_PLATE_LL)
    allp = shapely.union_all(polys)
    gy = float(np.min(_ground(ctx, np.asarray(allp.exterior.coords)[:, 0] if allp.geom_type == "Polygon" else [foc[0]],
                              np.asarray(allp.exterior.coords)[:, 1] if allp.geom_type == "Polygon" else [foc[1]])))
    co = np.vstack([np.asarray(p.exterior.coords) for p in polys])
    rr = np.hypot(*(co - foc).T)
    r_max = float(rr.max())
    H0, AMP = 24.0, 2.2
    dth = 0.135                 # angular fold width (~10 m at 75 m)

    def fold_y(x: Any, z: Any) -> Any:
        x = np.asarray(x, dtype=np.float64)
        z = np.asarray(z, dtype=np.float64)
        th = np.arctan2(z - foc[1], x - foc[0])
        r = np.hypot(x - foc[0], z - foc[1])
        ph = (th / dth) % 2.0
        tri = np.where(ph < 1.0, ph, 2.0 - ph)       # 0..1 zig-zag
        lift = 0.035 * np.clip(r_max - r, 0.0, 80.0)  # rises slightly toward the field
        return gy + H0 + lift + AMP * (2.0 * tri - 1.0)

    roof, sup = MeshBuf(), MeshBuf()
    n_w = int(math.ceil(2.0 * math.pi / dth))
    wedge_R = r_max + 20.0
    nfaces = 0
    for w in range(n_w):
        a0, a1 = w * dth, (w + 1) * dth
        if a0 >= 2.0 * math.pi:
            break
        a1 = min(a1, 2.0 * math.pi)
        wedge = sgeom.Polygon([tuple(foc), tuple(foc + wedge_R * np.array([math.cos(a0), math.sin(a0)])),
                               tuple(foc + wedge_R * np.array([math.cos(0.5 * (a0 + a1)), math.sin(0.5 * (a0 + a1))]) / math.cos(0.5 * dth)),
                               tuple(foc + wedge_R * np.array([math.cos(a1), math.sin(a1)]))])
        for p in polys:
            piece = p.intersection(wedge)
            for q in getattr(piece, "geoms", [piece]):
                if q.geom_type != "Polygon" or q.area < 1.0:
                    continue
                q = sgeom.Polygon(q.exterior.coords)
                pos, _uv, idx = _triangulate_polygon_xz(q, lambda x, z: float(fold_y(x, z)))
                if len(idx) == 0:
                    continue
                _flat_tris(roof, pos, idx.reshape(-1), WHITE)
                _flat_tris(roof, pos - np.array([0.0, 0.35, 0.0]), idx.reshape(-1), UNDER, flip=True)
                nfaces += len(idx)
    # fascia along the outline
    for p in polys:
        ring = np.asarray(p.exterior.coords)
        for a, b in zip(ring[:-1], ring[1:]):
            if float(np.hypot(*(b - a))) < 0.2:
                continue
            ya, yb = float(fold_y(a[0], a[1])), float(fold_y(b[0], b[1]))
            _quad2(roof, [a[0], ya - 0.8, a[1]], [b[0], yb - 0.8, b[1]], [b[0], yb + 0.05, b[1]], [a[0], ya + 0.05, a[1]], WHITE)
    # three-pronged supports on the back edge (farthest third of the canopy from home plate)
    nsup = 0
    angs = np.arctan2(co[:, 1] - foc[1], co[:, 0] - foc[0])
    for k, a in enumerate(np.linspace(angs.min(), angs.max(), 7)):
        d = np.array([math.cos(a), math.sin(a)])
        ray = sgeom.LineString([tuple(foc), tuple(foc + d * wedge_R)])
        hit = allp.intersection(ray)
        if hit.is_empty:
            continue
        pts = np.vstack([np.asarray(g.coords) for g in getattr(hit, "geoms", [hit]) if g.geom_type == "LineString"] or [np.zeros((0, 2))])
        if len(pts) < 2:
            continue
        rmax = float(np.hypot(*(pts - foc).T).max())
        base = foc + d * (rmax - 7.0)
        if lp.envelope(4.0).contains(sgeom.Point(*base)):
            continue
        g0 = float(_ground(ctx, base[0], base[1])[0]) - 0.3
        top_y = float(fold_y(base[0], base[1])) - 0.4
        knot = np.array([base[0], g0 + 0.62 * (top_y - g0), base[1]])
        sup.add_cylinder(np.array([base[0], g0, base[1]]), knot, 0.75, 0.6, 12, color=STEEL_WHITE)
        tdir = np.array([-d[1], d[0]])
        for off in (-7.0, 0.0, 7.0):
            tp = base + tdir * off - d * (4.0 if off == 0.0 else 1.0)
            y_t = float(fold_y(tp[0], tp[1])) - 0.4
            sup.add_cylinder(knot, np.array([tp[0], y_t, tp[1]]), 0.42, 0.3, 10, color=STEEL_WHITE)
        nsup += 1
    ctx.emit("Permanent_Mexicocity_Landmark_Tridente", roof, "StadiumRoof")
    ctx.emit("Permanent_Mexicocity_Landmark_TridenteSupports", sup, "Steel")
    return {"built": True, "area_m2": round(allp.area), "faces": int(nfaces), "supports": nsup,
            "height_m": [H0 - AMP, round(H0 + AMP + 0.035 * 80.0, 1)]}


# ---------------------------------------------------------------------------------------------------------
# Palacio de los Deportes dome (MEX-04)
# ---------------------------------------------------------------------------------------------------------
def _build_palacio(ctx: Any) -> dict[str, Any]:
    lp = _lap(ctx)
    c = _xz(ctx, PALACIO_DOME_LL)
    R = math.sqrt(PALACIO_DOME_AREA_M2 / math.pi)
    if lp.envelope(20.0).intersects(sgeom.Point(*c).buffer(R + 2.0)):
        return {"built": False, "reason": "too close to the track"}
    ring_pts = c[None, :] + R * np.c_[np.cos(np.linspace(0, 2 * math.pi, 48, endpoint=False)), np.sin(np.linspace(0, 2 * math.pi, 48, endpoint=False))]
    gy = float(np.min(_ground(ctx, ring_pts[:, 0], ring_pts[:, 1])))
    drum_h, cap_h = 7.0, 27.0
    dome, drum = MeshBuf(), MeshBuf()
    NS, NR = 36, 9
    # spherical cap through the drum top ring
    Rs = (R * R + cap_h * cap_h) / (2.0 * cap_h)
    y0 = gy + drum_h + cap_h - Rs
    phi_max = math.asin(min(1.0, R / Rs))

    def P(ri: int, si: int) -> np.ndarray:
        ph = phi_max * (1.0 - ri / NR)
        th = 2.0 * math.pi * si / NS + (0.5 * math.pi / NS if ri % 2 else 0.0)
        r = Rs * math.sin(ph)
        return np.array([c[0] + r * math.cos(th), y0 + Rs * math.cos(ph), c[1] + r * math.sin(th)])

    for ri in range(NR):
        for si in range(NS):
            a, b = P(ri, si), P(ri, si + 1)
            cc, d = P(ri + 1, si + 1), P(ri + 1, si)
            sh = 0.80 + 0.2 * _u("palacio", ri, si)
            col = (sh, sh * 0.97, sh * 0.94, 1.0)
            # each quad panel as two triangles with their own facet normals (hypar-like look)
            for tri in ((a, cc, b), (a, d, cc)):
                tp = np.asarray(tri)
                nrm = np.cross(tp[1] - tp[0], tp[2] - tp[0])
                if nrm[1] < 0:
                    tp = tp[[0, 2, 1]]
                    nrm = -nrm
                ln = float(np.linalg.norm(nrm))
                if ln < 1e-6:
                    continue
                dome.add(tp, np.repeat((nrm / ln)[None, :], 3, axis=0), tp[:, [0, 2]] * 0.05, np.array([0, 1, 2]),
                         np.repeat(np.asarray([col]), 3, axis=0))
    # drum: concrete base band, dark glazing band, concrete ring beam
    NSd = 72
    th = np.linspace(0.0, 2.0 * math.pi, NSd + 1)
    for k in range(NSd):
        p0 = c + R * np.array([math.cos(th[k]), math.sin(th[k])])
        p1 = c + R * np.array([math.cos(th[k + 1]), math.sin(th[k + 1])])
        for (ya, yb, col) in ((gy - 0.3, gy + 2.2, CONC), (gy + 2.2, gy + drum_h - 1.4, (0.16, 0.20, 0.24, 1.0)), (gy + drum_h - 1.4, gy + drum_h + 0.1, CONC)):
            drum.add_quad([p1[0], ya, p1[1]], [p0[0], ya, p0[1]], [p0[0], yb, p0[1]], [p1[0], yb, p1[1]], color=col)
            drum.add_quad([p0[0], ya, p0[1]], [p1[0], ya, p1[1]], [p1[0], yb, p1[1]], [p0[0], yb, p0[1]], color=col)
        if k % 3 == 0:
            q = c + (R + 0.6) * np.array([math.cos(th[k]), math.sin(th[k])])
            drum.add_box(np.array([q[0], gy + 0.5 * drum_h, q[1]]), 0.7, drum_h + 0.6, 0.7, float(th[k]), color=CONC)
    ctx.emit("Permanent_Mexicocity_Landmark_PalacioDome", dome, "CopperRoof")
    ctx.emit("Permanent_Mexicocity_Landmark_PalacioDrum", drum, "Concrete")
    d_track = float(lp.tree.query(c)[0])
    return {"built": True, "diameter_m": round(2 * R, 1), "top_above_ground_m": drum_h + cap_h, "centre_to_track_m": round(d_track, 1)}


# ---------------------------------------------------------------------------------------------------------
# Pit wall (MEX-03): same wall as environment._pit_lane, clear of the qa corridor envelope
# ---------------------------------------------------------------------------------------------------------
def _rebuild_pit_wall(ctx: Any) -> dict[str, Any]:
    lp = _lap(ctx)
    P = lp.pit
    M = len(P)
    if M < 8 or "Permanent_Track_PitWall" not in ctx.bufs:
        return {}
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
    far = wpts + pright * (w_sign * 0.42)
    env = lp.envelope(1.05)
    ok = ~shapely.contains_xy(env, wpts[:, 0], wpts[:, 2]) & ~shapely.contains_xy(env, far[:, 0], far[:, 2])
    pt = np.asarray(getattr(ctx.track, "pit_tunnel", np.zeros(0, dtype=bool)), dtype=bool).reshape(-1)
    if len(pt) == M:
        ok &= ~pt
    wall = MeshBuf()
    built = 0.0
    skipped = 0.0
    for k in range(i0, i1 - 1):
        if not (ok[k] and ok[k + 1]):
            skipped += float(ps[k + 1] - ps[k])
            continue
        _add_extruded_wall(wall, wpts[k], wpts[k + 1], 0.0, 1.15, 0.42, pright[k] * w_sign, 0.25, ps[k], ps[k + 1])
        built += float(ps[k + 1] - ps[k])
    ctx.bufs["Permanent_Track_PitWall"] = wall
    return {"built_m": round(built, 1), "left_open_m": round(skipped, 1)}


# ---------------------------------------------------------------------------------------------------------
# Start grid and gantry at the start line (MEX-09)
# ---------------------------------------------------------------------------------------------------------
def _beam(buf: MeshBuf, p0: np.ndarray, p1: np.ndarray, r: float, color, segs: int = 6) -> None:
    buf.add_cylinder(np.asarray(p0, dtype=np.float64), np.asarray(p1, dtype=np.float64), r, r, segs, color=color)


def _build_start(ctx: Any) -> dict[str, Any]:
    lp = _lap(ctx)
    mk = ctx.overrides["markings"]
    # Share the painted start and gantry stations with grid paint, film QA and provenance.
    s_start = ctx.builder.start_line_s
    s_gantry = ctx.builder.gantry_s
    first = float(mk["first_slot_m"])
    nslots = int(mk["grid_slots"])
    pitch = float(mk["grid_pitch_m"])
    gantry, lights = MeshBuf(), MeshBuf()
    fr = lp.frame_at(s_gantry)
    t2 = fr["t"][[0, 2]] / max(1e-9, float(np.hypot(fr["t"][0], fr["t"][2])))
    r2 = fr["rv"][[0, 2]] / max(1e-9, float(np.hypot(fr["rv"][0], fr["rv"][2])))
    c2 = fr["c"][[0, 2]]
    setback = max(1.5, float(mk.get("gantry_setback_m", 3.75)))
    legs = {}
    pit_c = lp.pit_corr(1.3)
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
    panel_c = c2 - t2 * 0.85
    gantry.add_box(np.array([panel_c[0], 0.5 * (beam_lo + beam_hi), panel_c[1]]), 5.6, beam_hi - beam_lo, 0.3, yawg, color=(0.05, 0.05, 0.06, 1))
    for row_y in (beam_lo + 0.40, beam_lo + 0.95):
        for p_i in range(-2, 3):
            q = panel_c + r2 * (p_i * 1.05) - t2 * 0.2
            lights.add_box(np.array([q[0], row_y, q[1]]), 0.42, 0.42, 0.12, yawg, color=(0.95, 0.12, 0.10, 1))
    for sgn in (-1.0, 1.0):
        q = bc - t2 * 0.85 + r2 * (sgn * 0.5 * span * 0.62)
        gantry.add_box(np.array([q[0], 0.5 * (beam_lo + beam_hi), q[1]]), 3.2, beam_hi - beam_lo - 0.2, 0.2, yawg, color=(0.10, 0.11, 0.13, 1))
    ctx.bufs["Temporary_Track_StartGantry"] = gantry
    ctx.bufs["Temporary_Track_StartLights"] = lights
    return {"s_start_m": round(s_start, 2), "pole_slot_s_m": round(s_start - first, 2),
            "last_slot_s_m": round(s_start - first - (nslots - 1) * pitch, 2), "gantry_span_m": round(span, 2)}


# ---------------------------------------------------------------------------------------------------------
# Hooks
# ---------------------------------------------------------------------------------------------------------
def claim_building(ctx: Any, poly: sgeom.Polygon, row: dict) -> bool:
    bid = str(row.get("id") or "")
    if bid in FORO_SOL_IDS:
        ctx.state.setdefault("mex_foro_sol", []).append(poly)
        return True
    if bid == TRIDENTE_ID:
        ctx.state.setdefault("mex_tridente", []).append(poly)
        return True
    if bid == PALACIO_ID:
        ctx.state.setdefault("mex_palacio", []).append(poly)
        return True
    return False


def build(ctx: Any) -> None:
    rep: dict[str, Any] = {}
    rep["foro_sol"] = _build_bowl(ctx)
    rep["tridente"] = _build_tridente(ctx)
    rep["palacio"] = _build_palacio(ctx)
    rep["pit_wall"] = _rebuild_pit_wall(ctx)
    rep["start"] = _build_start(ctx)
    ctx.state["mexicocity_report"] = rep
    print("[venue.mexicocity] " + json.dumps(rep, default=float))
