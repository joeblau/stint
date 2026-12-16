"""Monaco bespoke venue structures (W2-monaco).

* Tunnel Louis II: a shell that follows the declared tunnels.spans entry (circuits/monaco.json) station by
  station: hillside wall on the right, seaward wall on the left (closed under the hotel, open arcades only near the
  exit where the ground outside is below the road), roof slab, portal headwalls, two continuous LED strips and a
  cable tray. The terrain the generic generator cut out around the shell (shell half width + 1 m plus the 12 m portal
  mouths, on the coarse terrain grid) is re-covered: ground pieces outside the shell at the emitted terrain height, a
  garden/roof cover over the slab, retaining wing walls along the portal approaches. Nothing is placed inside the
  carriageway envelope; the bore stays clear from the road to the ceiling.
* Seaward light well: Overture footprints that reach into the open light well behind the seaward arcades (the
  residential block and the auditorium on the seaward side of the exit section) are claimed (claim_building) and
  rebuilt exactly like the generic building generator does (corridor clip, over-tunnel lift, height chain, facade
  style and tint), minus the light-well strip (road edge + inner wall offset + wall + well + 0.5 m) along the arcade
  window. Without this their ground-floor facades stood 2.4 m from the road edge, i.e. in the arcade openings,
  and the onboard view showed balconied apartment fronts at road level inside the tunnel.
* Generic landmark forms (no names, logos or signage) on the real footprints: the casino's copper mansard crown,
  twin corner pavilions and cupola, the corner rotunda of the grand hotel on the square, the harbour-side kiosk at
  Tabac, the chapel bell gable at Sainte-Devote. Heights come from the IGN LiDAR roof returns.
* The swimming-pool basin and deck, the Port Hercule berths and the 2026 narrowed T10 guardrail wing.

Mesh names kept (matched by StintLook.cpp, bake-cinema.py and Film/Season/bake.py):
    Permanent_Monaco_Tunnel, Permanent_Monaco_TunnelLights, Permanent_Monaco_SwimmingPool,
    Permanent_Monaco_SwimmingPoolDeck, Temporary_Monaco_Superyachts_{Hull,Deck,Glass}.
New mesh names: Permanent_Monaco_TunnelCover (OrthoGround), Permanent_Monaco_Landmarks (Facade_BelleEpoque),
    Permanent_Monaco_LandmarkRoofs (CopperRoof), Permanent_Monaco_LandmarkSlate (SlateRoof).
The quayside uses surveyed local XZ metres. Other anchors use lon/lat or the track and override data.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import shapely
import shapely.geometry as sgeom
import shapely.wkb as wkb
from scipy.spatial import cKDTree

from .. import city
from ..coords import DATA_DIR
from ..environment import MeshBuf, _add_extruded_wall, _add_superyacht, _cyclic_runs

MATERIAL_OVERRIDES: dict[str, dict[str, Any]] = {
    "PortLimestone": {"color": (0.83, 0.78, 0.66), "rough": 0.61, "metal": 0.03},
    "PortRail": {"color": (0.19, 0.105, 0.062), "rough": 0.39, "metal": 0.22},
    "CopperRoof": {"color": (0.36, 0.58, 0.50), "rough": 0.62, "metal": 0.35},
    "SlateRoof": {"color": (0.30, 0.32, 0.36), "rough": 0.70, "metal": 0.05},
}

# Tunnel section (metres). Barriers (barriers.segments, offset 1.6 m) end 2.08 m outside the edge.
CEIL_H = 6.0        # ceiling underside above the road top
SLAB = 0.8          # roof slab thickness
WALL_OFF = 2.2      # road edge -> inner wall face
WALL_T = 0.6        # wall thickness
LIGHT_LAT = 2.4     # LED strips at +-2.4 m from the centreline
OPEN_FROM_EXIT_M = (15.0, 115.0)   # seaward arcades only in this window before the exit portal
LIGHTWELL_W = 3.5                   # open-sky light well behind the seaward arcades (terraces above are LiDAR ground)
LIGHTWELL_KEEPOUT_M = 0.5           # buildings stay this far beyond the light-well wall along the arcade window
PORTAL_APPROACH_ST = 14             # stations each side of the shell whose road corridor stays open


def join_centerline(center_xz: np.ndarray) -> None:
    """Join the tunnel survey to Boulevard Louis II on the straight.

    The nearest point on the reference line is offset from the route at the
    splice. The short cross-street link generated two sharp bends, projected
    the edge markings back on themselves and triggered two spurious kerbs.
    Keep both measured end tangents and the station count.
    """
    x, z = center_xz.T
    run = np.flatnonzero((x > 514.) & (x < 546.) & (abs(z + 325.65 + .477*(x - 549.)) < 4.))
    if len(run) < 6 or np.any(np.diff(run) != 1):
        raise ValueError("Missing contiguous Louis II portal survey")
    a, b = run[0], run[-1]
    p, q = center_xz[a].copy(), center_xz[b].copy()
    start, end = p - center_xz[a-1], center_xz[b+1] - q
    length = np.linalg.norm(q-p)
    t = np.linspace(0., 1., len(run))[:, None]
    center_xz[run] = (p + t*t*(3-2*t)*(q-p)
                      + length*t*(1-t)*((1-t)*start/np.linalg.norm(start) - t*end/np.linalg.norm(end)))

# Landmark anchors (lon, lat). Generic forms only.
CASINO_LL = (7.42856, 43.73933)           # casino footprint (copper-roofed hall on the square)
HAIRPIN_ISLAND = (670.2, -603.4)          # centre of the Fairmont hairpin planter, local east/south metres
GRAND_HOTEL_LL = (7.4274682, 43.7390094)  # grand hotel on the square (corner rotunda)
KIOSK_LL = (7.4216753, 43.7366435)        # harbour-side kiosk at Tabac
CHAPEL_LL = (7.420924, 43.737526)         # chapel at Sainte-Devote
POOL_LL = (7.4220261, 43.734592)          # Stade nautique basin centre (Overture footprint centre)
T10_WING_LL = ((7.4260912, 43.7373460), (7.4257933, 43.7373100))  # 2026 narrowed T10 approach guardrail wing


# ---------------------------------------------------------------------------------------------
# small geometry helpers
# ---------------------------------------------------------------------------------------------
def _quad(buf: MeshBuf, a, b, c, d, want, color=(1, 1, 1, 1), uv=None) -> None:
    """Quad a-b-c-d whose face normal points along `want` (vertex order flipped when needed)."""
    a, b, c, d = (np.asarray(p, dtype=np.float64) for p in (a, b, c, d))
    n = np.cross(b - a, c - a)
    if float(np.dot(n, want)) < 0:
        a, b, c, d = a, d, c, b
    if uv is None:
        w = float(np.linalg.norm(b - a)) * 0.25
        h = float(np.linalg.norm(d - a)) * 0.25
        uv = ((0, 0), (w, 0), (w, h), (0, h))
    buf.add_quad(a, b, c, d, *uv, color=color)


def _tri_buf(buf: MeshBuf, P: np.ndarray, uv: np.ndarray | None = None, color=(1, 1, 1, 1)) -> None:
    """Triangles (k, 3, 3) with +Y facing winding and flat normals."""
    if len(P) == 0:
        return
    P = np.asarray(P, dtype=np.float64)
    n = np.cross(P[:, 1] - P[:, 0], P[:, 2] - P[:, 0])
    flip = n[:, 1] < 0
    P[flip] = P[flip][:, [0, 2, 1]]
    if uv is not None:
        uv = np.asarray(uv, dtype=np.float64).copy()
        uv[flip] = uv[flip][:, [0, 2, 1]]
    n = np.cross(P[:, 1] - P[:, 0], P[:, 2] - P[:, 0])
    ln = np.linalg.norm(n, axis=1)
    ok = ln > 1e-6
    P, n = P[ok], n[ok] / ln[ok, None]
    if not len(P):
        return
    pos = P.reshape(-1, 3)
    nor = np.repeat(n, 3, axis=0)
    if uv is None:
        uvs = pos[:, [0, 2]] * 0.1
    else:
        uvs = uv[ok].reshape(-1, 2)
    col = np.tile(np.asarray(color, dtype=np.float32), (len(pos), 1))
    buf.add(pos, nor, uvs, np.arange(len(pos), dtype=np.uint32), col)


def _triangulate(poly: Any) -> list[np.ndarray]:
    """Constrained Delaunay triangles (xz, 3x2 arrays) of a (multi)polygon; no simplification."""
    out: list[np.ndarray] = []
    for p in ([poly] if poly.geom_type == "Polygon" else list(getattr(poly, "geoms", []))):
        if p.geom_type != "Polygon" or p.is_empty or p.area < 1e-3:
            continue
        try:
            tg = shapely.constrained_delaunay_triangles(p)
        except Exception:  # noqa: BLE001
            continue
        for t in getattr(tg, "geoms", [tg]):
            if t.is_empty or t.geom_type != "Polygon" or t.area < 1e-4:
                continue
            out.append(np.asarray(t.exterior.coords, dtype=np.float64)[:3])
    return out


def _ll_xz(frame: Any, ll: tuple[float, float]) -> np.ndarray:
    x, z = frame.lonlat_to_xz(float(ll[0]), float(ll[1]))
    return np.array([float(x), float(z)])


def _ordered_run(mask: np.ndarray) -> np.ndarray | None:
    runs = _cyclic_runs(mask)
    if not runs:
        return None
    return max(runs, key=len)


# ---------------------------------------------------------------------------------------------
# Tunnel Louis II
# ---------------------------------------------------------------------------------------------
def _shell_spans(track: Any) -> list[dict[str, Any]]:
    s = np.asarray(track.station_s, dtype=np.float64)
    lap = float(track.lap_length_m)
    out = []
    for sp in getattr(track, "tunnel_spans", None) or []:
        if not sp.get("explicit") or not sp.get("shell", True):
            continue
        s0, s1 = float(sp["s0"]), float(sp["s1"])
        length = (s1 - s0) % lap
        a, b = s0 % lap, s1 % lap
        m = ((s >= a) & (s <= b)) if a <= b else ((s >= a) | (s <= b))
        if length <= 0 or not m.any():
            continue
        hw = float(sp.get("shell_half_width_m") or (max(np.max(track.half_width_l[m]), np.max(track.half_width_r[m])) + 1.5))
        out.append({"s0": s0, "s1": s1, "mask": m, "hw": hw, "name": sp.get("name", "tunnel")})
    return out


def _build_tunnel(ctx: Any) -> dict[str, Any]:
    track = ctx.track
    stats: dict[str, Any] = {}
    spans = _shell_spans(track)
    if not spans:
        return {"tunnel": "no explicit shell span"}
    C = np.asarray(track.center, dtype=np.float64)
    R = np.asarray(track.right_vec, dtype=np.float64).copy()
    R[:, 1] = 0.0
    R /= np.maximum(1e-9, np.linalg.norm(R, axis=1))[:, None]
    hl = np.asarray(track.half_width_l, dtype=np.float64)
    hr = np.asarray(track.half_width_r, dtype=np.float64)
    le = np.asarray(track.left_edge, dtype=np.float64)
    re = np.asarray(track.right_edge, dtype=np.float64)
    s = np.asarray(track.station_s, dtype=np.float64)
    lap = float(track.lap_length_m)
    n = len(C)
    road_top = np.maximum(C[:, 1], np.maximum(le[:, 1], re[:, 1]))
    UP = np.array([0.0, 1.0, 0.0])
    ty = ctx.terrain_y if ctx.terrain_y is not None else (lambda x, z: ctx.elev.sample(np.atleast_1d(x), np.atleast_1d(z)))

    def tY(p: np.ndarray) -> float:
        return float(np.atleast_1d(ty(np.array([p[0]]), np.array([p[2] if len(p) == 3 else p[1]])))[0])

    tun = MeshBuf()
    lights = MeshBuf()
    cover = MeshBuf()
    wall_col = (0.86, 0.86, 0.84, 1)
    band_col = (0.36, 0.37, 0.38, 1)
    slab_col = (0.62, 0.62, 0.60, 1)
    tray_col = (0.55, 0.57, 0.60, 1)
    foot_polys = []
    well_polys = []
    approach_polys = []
    shell_st: list[np.ndarray] = []
    for sp in spans:
        run = _ordered_run(sp["mask"])
        if run is None or len(run) < 3:
            continue
        shell_st.append(run)
        yb = C[run, 1] - 0.4
        yc = road_top[run] + CEIL_H
        yt = yc + SLAB
        offl = hl[run] + WALL_OFF
        offr = hr[run] + WALL_OFF
        Li = C[run] - R[run] * offl[:, None]
        Lo = C[run] - R[run] * (offl + WALL_T)[:, None]
        Ri = C[run] + R[run] * offr[:, None]
        Ro = C[run] + R[run] * (offr + WALL_T)[:, None]
        foot = sgeom.Polygon(np.vstack([Lo[:, [0, 2]], Ro[::-1][:, [0, 2]]])).buffer(0)
        foot_polys.append(foot)
        # seaward (left) arcades: only in the window before the exit portal; behind them an open light well
        to_exit = (float(sp["s1"]) - s[run]) % lap
        open_l = (to_exit >= OPEN_FROM_EXIT_M[0]) & (to_exit <= OPEN_FROM_EXIT_M[1])
        Lw = C[run] - R[run] * (offl + WALL_T + LIGHTWELL_W)[:, None]
        if open_l.any():
            ow = np.flatnonzero(open_l)
            seg_poly = sgeom.Polygon(np.vstack([Lo[ow][:, [0, 2]], Lw[ow][::-1][:, [0, 2]]])).buffer(0)
            well_polys.append(seg_poly)
        stats["seaward_open_m"] = round(float(np.sum(np.hypot(*(np.diff(C[run][:, [0, 2]], axis=0)).T)[open_l[:-1]])), 1)
        stats["shell_stations"] = int(len(run))
        for q in range(len(run) - 1):
            k0, k1 = run[q], run[q + 1]
            fwd = C[k1] - C[k0]
            fwd[1] = 0.0
            fwd /= max(1e-9, float(np.linalg.norm(fwd)))
            rr = 0.5 * (R[k0] + R[k1])
            # --- right (hillside) wall: inner face (tiles + dark dado), outer face down/up to the ground
            for side, I, O, sgn in ((1, Ri, Ro, 1.0), (-1, Li, Lo, -1.0)):
                inward = -sgn * rr
                if side == -1 and open_l[q] and open_l[q + 1]:
                    # arcade: parapet, lintel, a pier every third station
                    for y0a, y1a, y0b, y1b in ((yb[q], C[k0, 1] + 1.1, yb[q + 1], C[k1, 1] + 1.1),
                                               (yc[q] - 1.0, yc[q], yc[q + 1] - 1.0, yc[q + 1])):
                        _quad(tun, I[q] * [1, 0, 1] + [0, y0a, 0], I[q + 1] * [1, 0, 1] + [0, y0b, 0],
                              I[q + 1] * [1, 0, 1] + [0, y1b, 0], I[q] * [1, 0, 1] + [0, y1a, 0], inward, wall_col)
                        _quad(tun, O[q] * [1, 0, 1] + [0, y0a, 0], O[q + 1] * [1, 0, 1] + [0, y0b, 0],
                              O[q + 1] * [1, 0, 1] + [0, y1b, 0], O[q] * [1, 0, 1] + [0, y1a, 0], -inward, wall_col)
                    # parapet cap and lintel soffit
                    _quad(tun, I[q] * [1, 0, 1] + [0, C[k0, 1] + 1.1, 0], I[q + 1] * [1, 0, 1] + [0, C[k1, 1] + 1.1, 0],
                          O[q + 1] * [1, 0, 1] + [0, C[k1, 1] + 1.1, 0], O[q] * [1, 0, 1] + [0, C[k0, 1] + 1.1, 0], UP, wall_col)
                    _quad(tun, I[q] * [1, 0, 1] + [0, yc[q] - 1.0, 0], I[q + 1] * [1, 0, 1] + [0, yc[q + 1] - 1.0, 0],
                          O[q + 1] * [1, 0, 1] + [0, yc[q + 1] - 1.0, 0], O[q] * [1, 0, 1] + [0, yc[q] - 1.0, 0], -UP, wall_col)
                    if q % 3 == 0:
                        mid = 0.5 * (I[q] + O[q])
                        h = (yc[q] - 1.0) - (C[k0, 1] + 1.1)
                        yaw = math.atan2(fwd[0], fwd[2])
                        tun.add_box(np.array([mid[0], C[k0, 1] + 1.1 + 0.5 * h, mid[2]]), WALL_T, h, 1.2, yaw, color=wall_col)
                else:
                    dado = 1.2
                    _quad(tun, I[q] * [1, 0, 1] + [0, yb[q], 0], I[q + 1] * [1, 0, 1] + [0, yb[q + 1], 0],
                          I[q + 1] * [1, 0, 1] + [0, C[k1, 1] + dado, 0], I[q] * [1, 0, 1] + [0, C[k0, 1] + dado, 0], inward, band_col)
                    _quad(tun, I[q] * [1, 0, 1] + [0, C[k0, 1] + dado, 0], I[q + 1] * [1, 0, 1] + [0, C[k1, 1] + dado, 0],
                          I[q + 1] * [1, 0, 1] + [0, yc[q + 1], 0], I[q] * [1, 0, 1] + [0, yc[q], 0], inward, wall_col)
                # outer face: from the lower of (wall foot, outside ground) to the higher of (roof top, ground)
                g0 = tY(O[q] - sgn * rr * 0.3)
                g1 = tY(O[q + 1] - sgn * rr * 0.3)
                i0 = max(yt[q], tY(O[q] + sgn * rr * 0.3))
                i1 = max(yt[q + 1], tY(O[q + 1] + sgn * rr * 0.3))
                lo0, lo1 = min(yb[q], g0) - 0.3, min(yb[q + 1], g1) - 0.3
                hi0, hi1 = max(i0, g0), max(i1, g1)
                if not (side == -1 and open_l[q] and open_l[q + 1]):
                    _quad(tun, O[q] * [1, 0, 1] + [0, lo0, 0], O[q + 1] * [1, 0, 1] + [0, lo1, 0],
                          O[q + 1] * [1, 0, 1] + [0, hi1, 0], O[q] * [1, 0, 1] + [0, hi0, 0], -inward, slab_col)
                else:
                    # below the parapet and above the lintel only
                    _quad(tun, O[q] * [1, 0, 1] + [0, lo0, 0], O[q + 1] * [1, 0, 1] + [0, lo1, 0],
                          O[q + 1] * [1, 0, 1] + [0, yb[q + 1], 0], O[q] * [1, 0, 1] + [0, yb[q], 0], -inward, slab_col)
                    _quad(tun, O[q] * [1, 0, 1] + [0, yc[q], 0], O[q + 1] * [1, 0, 1] + [0, yc[q + 1], 0],
                          O[q + 1] * [1, 0, 1] + [0, hi1, 0], O[q] * [1, 0, 1] + [0, hi0, 0], -inward, slab_col)
            if open_l[q] and open_l[q + 1]:
                lw0, lw1 = Lw[q], Lw[q + 1]
                _quad(tun, Lo[q] * [1, 0, 1] + [0, yb[q] + 0.35, 0], Lo[q + 1] * [1, 0, 1] + [0, yb[q + 1] + 0.35, 0],
                      lw1 * [1, 0, 1] + [0, yb[q + 1] + 0.35, 0], lw0 * [1, 0, 1] + [0, yb[q] + 0.35, 0], UP, band_col)
                b0 = max(yt[q], tY(lw0 - rr * 0.4))
                b1 = max(yt[q + 1], tY(lw1 - rr * 0.4))
                _quad(tun, lw0 * [1, 0, 1] + [0, yb[q], 0], lw1 * [1, 0, 1] + [0, yb[q + 1], 0],
                      lw1 * [1, 0, 1] + [0, b1, 0], lw0 * [1, 0, 1] + [0, b0, 0], rr, wall_col)
            for qe, qn in ((q, q - 1), (q + 1, q + 2)):
                if open_l[qe] and (qn < 0 or qn >= len(run) or not open_l[qn]) and open_l[q] and open_l[q + 1]:
                    he = max(yt[qe], tY(Lw[qe] - rr * 0.4))
                    fw = fwd if qe == q else -fwd
                    _quad(tun, Lo[qe] * [1, 0, 1] + [0, yb[qe], 0], Lw[qe] * [1, 0, 1] + [0, yb[qe], 0],
                          Lw[qe] * [1, 0, 1] + [0, he, 0], Lo[qe] * [1, 0, 1] + [0, he, 0], fw, wall_col)
            # ceiling soffit and roof top
            _quad(tun, Li[q] * [1, 0, 1] + [0, yc[q], 0], Ri[q] * [1, 0, 1] + [0, yc[q], 0],
                  Ri[q + 1] * [1, 0, 1] + [0, yc[q + 1], 0], Li[q + 1] * [1, 0, 1] + [0, yc[q + 1], 0], -UP, slab_col)
            _quad(tun, Lo[q] * [1, 0, 1] + [0, yt[q], 0], Ro[q] * [1, 0, 1] + [0, yt[q], 0],
                  Ro[q + 1] * [1, 0, 1] + [0, yt[q + 1], 0], Lo[q + 1] * [1, 0, 1] + [0, yt[q + 1], 0], UP, slab_col)
            # LED strips (continuous) and the cable tray on the hillside wall
            yaw = math.atan2(fwd[0], fwd[2])
            seg = float(np.hypot(*(C[k1, [0, 2]] - C[k0, [0, 2]]))) + 0.05
            for lat in (-LIGHT_LAT, LIGHT_LAT):
                m0 = 0.5 * (C[k0] + C[k1]) + rr * lat
                lights.add_box(np.array([m0[0], 0.5 * (yc[q] + yc[q + 1]) - 0.06, m0[2]]), 0.32, 0.08, seg, yaw, color=(1.0, 0.95, 0.85, 1))
            mt = 0.5 * (Ri[q] + Ri[q + 1]) - rr * 0.3
            tun.add_box(np.array([mt[0], 0.5 * (C[k0, 1] + C[k1, 1]) + 4.4, mt[2]]), 0.5, 0.12, seg, yaw, color=tray_col)
        # portal faces: slab front, headwall up to the cover above, wall ends
        for q, sgn in ((0, -1.0), (len(run) - 1, 1.0)):
            k = run[q]
            fwd = C[run[min(q + 1, len(run) - 1)]] - C[run[max(q - 1, 0)]]
            fwd[1] = 0.0
            fwd = fwd / max(1e-9, float(np.linalg.norm(fwd))) * sgn
            m = 9
            line = [Lo[q] + (Ro[q] - Lo[q]) * (t / (m - 1)) for t in range(m)]
            inside = [max(yt[q], tY(p - fwd * 0.4)) for p in line]
            outside = [tY(p + fwd * 0.4) for p in line]
            for t in range(m - 1):
                a, b = line[t], line[t + 1]
                top_a, top_b = max(inside[t], outside[t]), max(inside[t + 1], outside[t + 1])
                _quad(tun, a * [1, 0, 1] + [0, yc[q], 0], b * [1, 0, 1] + [0, yc[q], 0],
                      b * [1, 0, 1] + [0, top_b, 0], a * [1, 0, 1] + [0, top_a, 0], fwd, slab_col)
            for I, O in ((Li, Lo), (Ri, Ro)):
                _quad(tun, I[q] * [1, 0, 1] + [0, yb[q], 0], O[q] * [1, 0, 1] + [0, yb[q], 0],
                      O[q] * [1, 0, 1] + [0, yc[q], 0], I[q] * [1, 0, 1] + [0, yc[q], 0], fwd, slab_col)
        # open approach corridors beyond each portal (road + aprons + barriers stay clear of the cover)
        for idx in (np.arange(run[0] - PORTAL_APPROACH_ST, run[0] + 1) % n, np.arange(run[-1], run[-1] + PORTAL_APPROACH_ST + 1) % n):
            L = C[idx] - R[idx] * (hl[idx] + WALL_OFF)[:, None]
            Rr = C[idx] + R[idx] * (hr[idx] + WALL_OFF)[:, None]
            approach_polys.append((idx, sgeom.Polygon(np.vstack([L[:, [0, 2]], Rr[::-1][:, [0, 2]]])).buffer(0)))
    if not foot_polys:
        return {"tunnel": "no shell run"}
    foot_u = shapely.union_all(foot_polys)
    appr_u = shapely.union_all([p for _, p in approach_polys] + well_polys) if (approach_polys or well_polys) else sgeom.Polygon()
    shapely.prepare(foot_u)

    # --- terrain re-cover over the cut quads ------------------------------------------------------
    T = ctx.terrain_y
    shell_idx = np.concatenate(shell_st)
    shell_tree = cKDTree(C[shell_idx][:, [0, 2]])
    roof_top = road_top + CEIL_H + SLAB

    def cover_y(px: np.ndarray, pz: np.ndarray, inside: bool) -> np.ndarray:
        g = np.asarray(ty(px, pz), dtype=np.float64)
        if not inside:
            return g
        _, j = shell_tree.query(np.c_[px, pz])
        return np.maximum(g, roof_top[shell_idx[j]] + 0.03)

    n_cover = 0
    if T is not None and hasattr(T, "Y"):
        gn = int(T.gn)
        gx = T.x0 + T.dx * np.arange(gn)
        gz = T.z0 + T.dz * np.arange(gn)
        geoms = []
        for sp in spans:
            for run in _cyclic_runs(sp["mask"]):
                pts = C[run][:, [0, 2]]
                if len(pts) < 2:
                    continue
                t0 = pts[0] - pts[1]
                t1 = pts[-1] - pts[-2]
                pts = np.vstack([pts[0] + t0 / max(1e-6, np.hypot(*t0)) * 12.0, pts, pts[-1] + t1 / max(1e-6, np.hypot(*t1)) * 12.0])
                geoms.append(sgeom.LineString(pts).buffer(sp["hw"] + 1.0, cap_style="flat"))
        band = shapely.union_all(geoms)
        bx0, bz0, bx1, bz1 = band.bounds
        i0 = max(0, int(np.searchsorted(gx, bx0)) - 2)
        i1 = min(gn - 1, int(np.searchsorted(gx, bx1)) + 2)
        j0 = max(0, int(np.searchsorted(gz, bz0)) - 2)
        j1 = min(gn - 1, int(np.searchsorted(gz, bz1)) + 2)
        jj, ii = np.meshgrid(np.arange(j0, j1), np.arange(i0, i1), indexing="ij")
        jj, ii = jj.ravel(), ii.ravel()
        hit = shapely.intersects(band, shapely.box(gx[ii], gz[jj], gx[ii + 1], gz[jj + 1]))
        tris_out: list[np.ndarray] = []
        tris_in: list[np.ndarray] = []
        for j, i in zip(jj[hit], ii[hit]):
            xa, xb, za, zb = gx[i], gx[i + 1], gz[j], gz[j + 1]
            for tri in (sgeom.Polygon([(xa, za), (xa, zb), (xb, zb)]), sgeom.Polygon([(xa, za), (xb, zb), (xb, za)])):
                outp = tri.difference(foot_u).difference(appr_u)
                inp = tri.intersection(foot_u)
                tris_out.extend(_triangulate(outp))
                tris_in.extend(_triangulate(inp))
        for tris, inside in ((tris_out, False), (tris_in, True)):
            if not tris:
                continue
            A = np.asarray(tris, dtype=np.float64)              # (k, 3, 2)
            yy = cover_y(A[:, :, 0].ravel(), A[:, :, 1].ravel(), inside).reshape(len(A), 3)
            P = np.stack([A[:, :, 0], yy, A[:, :, 1]], axis=2)
            uv = None
            if getattr(ctx, "ortho", None) is not None and hasattr(ctx.ortho, "project_uv"):
                uv = np.asarray(ctx.ortho.project_uv(P.reshape(-1, 3).astype(np.float32)), dtype=np.float64).reshape(len(A), 3, 2)
            _tri_buf(cover, P, uv)
            n_cover += len(A)
        # retaining wing walls along the open approach corridors where the cover stands above the road
        band_p = band
        shapely.prepare(band_p)
        n_wing = 0
        for idx, _ in approach_polys:
            for sgn, hw in ((-1.0, hl), (1.0, hr)):
                for q in range(len(idx) - 1):
                    k0, k1 = idx[q], idx[q + 1]
                    p0 = C[k0] + R[k0] * sgn * (hw[k0] + WALL_OFF)
                    p1 = C[k1] + R[k1] * sgn * (hw[k1] + WALL_OFF)
                    mid = 0.5 * (p0 + p1)
                    if not shapely.contains_xy(band_p, mid[0], mid[2]) or foot_u.contains(sgeom.Point(mid[0], mid[2])):
                        continue
                    o0 = p0 + R[k0] * sgn * 0.3
                    o1 = p1 + R[k1] * sgn * 0.3
                    h0, h1 = tY(o0), tY(o1)
                    if max(h0 - C[k0, 1], h1 - C[k1, 1]) < 0.4:
                        continue
                    want = -sgn * 0.5 * (R[k0] + R[k1])
                    _quad(tun, p0 * [1, 0, 1] + [0, C[k0, 1] - 0.4, 0], p1 * [1, 0, 1] + [0, C[k1, 1] - 0.4, 0],
                          p1 * [1, 0, 1] + [0, max(h1, C[k1, 1] + 0.4), 0], p0 * [1, 0, 1] + [0, max(h0, C[k0, 1] + 0.4), 0], want, slab_col)
                    n_wing += 1
        stats["wing_wall_segments"] = n_wing
    stats["cover_tris"] = n_cover
    _louis_ii_retaining_wall(tun)
    for name, buf, mat in (
        ("Permanent_Monaco_Tunnel", tun, "Concrete"),
        ("Permanent_Monaco_TunnelLights", lights, "TunnelLight"),
        ("Permanent_Monaco_TunnelCover", cover, "OrthoGround"),
    ):
        ctx.emit(name, buf, mat)
    return stats


# ---------------------------------------------------------------------------------------------
# Seaward light well: keep the generic buildings out of it
# ---------------------------------------------------------------------------------------------
def _lightwell_zone(ctx: Any) -> Any:
    """Local-XZ polygon from the centreline to the light-well wall + LIGHTWELL_KEEPOUT_M on the seaward (left)
    side, over the arcade window of every explicit shell span (one station of margin at both ends). Cached."""
    st = ctx.state.setdefault("monaco_lightwell", {})
    if "zone" in st:
        return st["zone"]
    zone = sgeom.Polygon()
    track = ctx.track
    try:
        spans = _shell_spans(track)
        C = np.asarray(track.center, dtype=np.float64)
        R = np.asarray(track.right_vec, dtype=np.float64).copy()
        R[:, 1] = 0.0
        R /= np.maximum(1e-9, np.linalg.norm(R, axis=1))[:, None]
        hl = np.asarray(track.half_width_l, dtype=np.float64)
        s = np.asarray(track.station_s, dtype=np.float64)
        lap = float(track.lap_length_m)
        polys = []
        for sp in spans:
            run = _ordered_run(sp["mask"])
            if run is None or len(run) < 3:
                continue
            to_exit = (float(sp["s1"]) - s[run]) % lap
            idx = np.flatnonzero((to_exit >= OPEN_FROM_EXIT_M[0]) & (to_exit <= OPEN_FROM_EXIT_M[1]))
            if len(idx) < 2:
                continue
            k = run[max(0, int(idx[0]) - 1): min(len(run) - 1, int(idx[-1]) + 1) + 1]
            outer = C[k] - R[k] * (hl[k] + WALL_OFF + WALL_T + LIGHTWELL_W + LIGHTWELL_KEEPOUT_M)[:, None]
            p = sgeom.Polygon(np.vstack([C[k][:, [0, 2]], outer[::-1][:, [0, 2]]])).buffer(0)
            if not p.is_empty:
                polys.append(p)
        if polys:
            zone = shapely.union_all(polys)
    except Exception as exc:  # noqa: BLE001 - never break the venue over the light-well keep-out
        st["zone_error"] = repr(exc)
        zone = sgeom.Polygon()
    st["zone"] = zone
    return zone


# Overture 2026 outline IDs. Each entry replaces the generic extrusion.
QUAY_BLOCKS = {
    "da9e14d0-5f73-470c-98e9-72c6dce79925": "Chicane",
    "b6ce7914-aa23-4911-84ee-5035142d5217": "QuayWest",
    "8b0efa5a-cbe5-4e37-aa3f-d026b5c85ced": "Kennedy",
    "9962d8dc-8d58-4038-85fb-70416b272328": "Port",
    "f5822db8-6e4b-4ee7-982d-cf6eae92a60c": "YachtClub",
}


# IGN was flown while Mareterra was under construction. Its classified
# returns cover just the first floors. Use the final mapped outlines and
# architect's as-built height instead of baking the construction site.
RENZO_WINGS = {
    "4be648d7-f5e9-4f4e-b862-a1e00620d98c": "North",
    "478b02c3-44b9-4b0c-abe6-efddcbb4eacf": "South",
}
FAIRMONT = "a4865ff2-9c14-4dd2-8396-c94059d1353b"
MIRABEAU = "33283ef3-6c89-4dad-8c06-1af90dc61f81"


def claim_building(ctx: Any, poly: sgeom.Polygon, row: dict[str, Any]) -> bool:
    """Reserve the waterfront and light well so each volume is emitted only once."""
    bid = row.get("id")
    # The surveyed opera block already has its own hall and mansard. A
    # second office shell would also acquire balconies over the clock.
    if ctx.builder is not None and bid == "33ce33b5-4184-430d-a533-4ce3dbf38b5b":
        ctx.builder.occupied.append(poly)
        return True
    if ctx.builder is not None and bid in RENZO_WINGS:
        ctx.state.setdefault("_renzo", []).append((bid, poly))
        ctx.builder.occupied.append(poly)
        return True
    if bid in (FAIRMONT, MIRABEAU):
        # Let the main generator own the tunnel split and the solid walls.
        ctx.state.setdefault("_terraces", []).append((bid, poly))
    block = QUAY_BLOCKS.get(row.get("id"))
    if block and ctx.builder is not None:
        ctx.state.setdefault("_quay", []).append((block, poly))
        ctx.builder.occupied.append(poly)
        return True
    zone = _lightwell_zone(ctx)
    if zone.is_empty or not poly.intersects(zone) or poly.intersection(zone).area < 1.0:
        return False
    bid = str(row.get("id") or "")
    if not bid:
        return False                       # generic fallback ids use the row index: leave those to the generator
    from .. import environment as env      # noqa: PLC0415 - already imported (it imports this module)
    ov = ctx.overrides or {}
    bc = ov.get("buildings") or {}
    if bc.get("height_fallback", "class") == "median":
        return False                       # venue-median heights depend on the generator's selection set
    if bid in {str(g.get("footprint_id")) for g in (ov.get("grandstands") or []) if g.get("footprint_id")}:
        return False
    if env._ARCH_BY_CLASS.get(str(row.get("class") or "").lower()) in ("grandstand", "canopy", "pit_building"):
        return False
    b = ctx.builder
    g = getattr(b, "garage", None) if b is not None else None
    if g is not None and g.get("strip") is not None and poly.intersects(g["strip"]):
        return False                       # pit-building styling stays with the generator
    pj = 0
    try:
        cen = poly.centroid
        for j, p in enumerate(env._polys_of(wkb.loads(row["geometry"]))):
            co = np.asarray(p.exterior.coords, dtype=np.float64)
            x, z = ctx.frame.lonlat_to_xz(co[:, 0], co[:, 1])
            q = sgeom.Polygon(np.column_stack([x, z]))
            q = q if q.is_valid else q.buffer(0)
            if not q.is_empty and q.centroid.distance(cen) < 0.05:
                pj = j
                break
    except Exception:  # noqa: BLE001
        pj = 0
    ctx.state.setdefault("monaco_lightwell", {}).setdefault("claimed", []).append((bid, pj, poly, row))
    return True


def _rebuild_lightwell_buildings(ctx: Any) -> dict[str, Any]:
    """Rebuild the claimed footprints with the generic generator's rules (environment._buildings), minus the
    light-well zone for the pieces standing on the ground."""
    st = ctx.state.get("monaco_lightwell", {})
    claimed = st.get("claimed", [])
    if not claimed:
        return {"claimed": 0}
    b = ctx.builder
    if b is None:
        return {"claimed": len(claimed), "rebuilt": 0, "note": "no environment builder"}
    from .. import environment as env      # noqa: PLC0415
    zone = st["zone"]
    cid = ctx.cid
    ov = ctx.overrides or {}
    bc = ov.get("buildings") or {}
    over_clr = float(bc.get("over_tunnel_clearance_m", 6.0))
    min_ov_h = float(bc.get("min_overture_height_m", 2.5))
    h_by_id = {str(o["id"]): float(o["height_m"]) for o in (bc.get("height_overrides") or []) if "id" in o}
    h_by_pt = []
    for o in bc.get("height_overrides") or []:
        if "ll" in o:
            x, z = ctx.frame.lonlat_to_xz(float(o["ll"][0]), float(o["ll"][1]))
            h_by_pt.append((sgeom.Point(float(x), float(z)), float(o["height_m"])))
    arch_by_id = {str(a["id"]): a["archetype"] for a in (bc.get("archetypes") or []) if "id" in a}
    arch_by_poly = [(p, a["archetype"]) for a in (bc.get("archetypes") or []) if "polygon_ll" in a
                    for p in [env._ll_poly(ctx.frame, a["polygon_ll"])] if p is not None]
    out: dict[str, Any] = {"claimed": len(claimed), "rebuilt": 0, "pieces": 0, "over_tunnel": 0, "cut_m2": 0.0, "ids": []}
    for bid, pj, sp, row in claimed:
        key = f"{bid}:{pj}"
        cls = str(row.get("class") or "").lower()
        arche = arch_by_id.get(bid)
        if arche is None:
            cen = sp.centroid
            arche = next((a for p, a in arch_by_poly if p.contains(cen)), None)
        if arche is None:
            arche = env._ARCH_BY_CLASS.get(cls) or env._ARCH_BY_SUBTYPE.get(str(row.get("subtype") or "").lower())
        # corridor clip and over-tunnel lift, as the generator does
        ground = sp
        over_pieces: list[tuple[sgeom.Polygon, float]] = []
        if b.corr_all is not None and b.corr_all.intersects(sp):
            ground = sp.difference(b.corr_all)
            if b.corr_tun is not None and b.corr_tun.intersects(sp):
                over = sp.intersection(b.corr_tun)
                if b.corr_open is not None:
                    over = over.difference(b.corr_open)
                for q in env._polys_of(over):
                    if q.area >= 18.0:
                        over_pieces.append((q, b._over_tunnel_base(q, over_clr)))
        cut = ground.difference(zone)
        out["cut_m2"] += float(ground.area - cut.area)
        pieces: list[tuple[sgeom.Polygon, float | None]] = [(q, None) for q in env._polys_of(cut) if q.area >= 18.0]
        pieces += over_pieces
        if not pieces:
            out["ids"].append({"id": bid, "pieces": 0})
            continue
        # height priority: overrides > Overture height > floors * 3.2 > LiDAR > class default (+-15 %)
        base0 = b._ground_min(sp) - 0.5
        h, src = None, None
        for pt, hv in h_by_pt:
            if sp.contains(pt):
                h, src = hv, "override"
                break
        if h is None and bid in h_by_id:
            h, src = h_by_id[bid], "override"
        if h is None and row.get("height") is not None:
            try:
                hv = float(row["height"])
                if 2.5 <= hv <= 320.0:
                    h, src = hv, "overture"
                elif min_ov_h <= hv < 2.5:
                    h, src = max(2.6, hv), "overture_low"
            except (TypeError, ValueError):
                pass
        if h is None and row.get("num_floors") is not None:
            try:
                nf = float(row["num_floors"])
                if 1 <= nf <= 85:
                    h, src = nf * 3.2, "floors"
            except (TypeError, ValueError):
                pass
        if src != "override" and b.lidar is not None:
            roof_abs = city.measured_roof(b.lidar, sp)
            if roof_abs is not None:
                hc = (roof_abs - b.elev.base_offset_m) - base0
                if 3.2 <= hc <= 165.0:
                    h, src = float(hc), "lidar"
        if h is None:
            h = env._ARCH_HEIGHT.get(arche, 10.0) * (1.0 + 0.15 * (2.0 * env._unit(cid, key, "h") - 1.0))
            src = "class_default"
        roof_abs_y = base0 + h
        tint = 0.86 + 0.20 * env._unit(cid, key, "tint")
        col = (min(1.0, tint * (0.96 + 0.08 * env._unit(cid, key, "r"))), min(1.0, tint),
               min(1.0, tint * (0.95 + 0.08 * env._unit(cid, key, "b"))), 1.0)
        style = b._facade_style(arche, h, sp.area, key)
        fbuf = b._facade_buf(style)
        for q, over_base in pieces:
            if over_base is None:
                base = b._ground_min(q) - 0.5
                roof = max(roof_abs_y, base + 2.5)
            else:
                base = over_base
                roof = max(roof_abs_y, base + 3.0)
                out["over_tunnel"] += 1
            if arche == "canopy":
                b._canopy(fbuf, q, base, roof, col)
            else:
                b._extrude(fbuf, q, base, roof, col)
                b._roof_cap(q, roof)
                if q.area > 350.0 and (roof - base) > 10.0:
                    pc = q.centroid if q.contains(q.centroid) else q.representative_point()
                    bx, bz = min(8.0, math.sqrt(q.area) * 0.22), min(6.0, math.sqrt(q.area) * 0.18)
                    if q.contains(sgeom.box(pc.x - 0.5 * bx, pc.y - 0.5 * bz, pc.x + 0.5 * bx, pc.y + 0.5 * bz)):
                        b.B("Permanent_Roofs", "OrthoRoofs").add_box(np.array([pc.x, roof + 1.1, pc.y]), bx, 2.2, bz,
                                                                    color=(0.72, 0.73, 0.75, 1))
            b.kept_buildings.append(q)
            b.occupied.append(q)
            out["pieces"] += 1
        out["rebuilt"] += 1
        out["ids"].append({"id": bid, "style": style, "h": round(float(h), 2), "src": src, "pieces": len(pieces)})
    out["cut_m2"] = round(out["cut_m2"], 1)
    return out


# ---------------------------------------------------------------------------------------------
# Generic landmark forms on the real footprints
# ---------------------------------------------------------------------------------------------
def _footprint_at(ctx: Any, ll: tuple[float, float], max_d: float = 3.0) -> sgeom.Polygon | None:
    path = DATA_DIR / ctx.cid / "building.parquet"
    if not path.is_file():
        return None
    cache = ctx.state.setdefault("_footprints", None)
    if cache is None:
        polys = []
        for row in pq.read_table(path, columns=["geometry"]).to_pylist():
            g = wkb.loads(row["geometry"])
            for p in ([g] if g.geom_type == "Polygon" else list(getattr(g, "geoms", []))):
                if p.geom_type != "Polygon":
                    continue
                q = city.local_polygon(ctx.frame, p)
                if q.geom_type == "Polygon" and q.area > 15.0:
                    polys.append(q)
        ctx.state["_footprints"] = cache = polys
    pt = sgeom.Point(*_ll_xz(ctx.frame, ll))
    best = None
    for q in cache:
        d = q.distance(pt)
        if d <= max_d and (best is None or d < best[0]):
            best = (d, q)
    return best[1] if best else None


def _roof_y(ctx: Any, poly: sgeom.Polygon, pct: float = 82.0) -> float | None:
    if ctx.lidar is None:
        return None
    r = city.measured_roof(ctx.lidar, poly, pct)
    if r is None:
        return None
    return float(r) - float(getattr(ctx.elev, "base_offset_m", 0.0) or 0.0)


def _ground_y(ctx: Any, x: float, z: float) -> float:
    f = ctx.terrain_y if ctx.terrain_y is not None else None
    if f is not None:
        return float(np.atleast_1d(f(np.array([x]), np.array([z])))[0])
    return float(ctx.elev.sample(np.array([x]), np.array([z]))[0])


def _track_clear(ctx: Any, poly: Any, margin: float) -> bool:
    """True when `poly` stays `margin` metres outside both track edges everywhere."""
    st = ctx.state.get("_track_corr")
    if st is None:
        t = ctx.track
        L = np.asarray(t.left_edge, dtype=np.float64)[:, [0, 2]]
        Rr = np.asarray(t.right_edge, dtype=np.float64)[:, [0, 2]]
        quads = [sgeom.Polygon([L[k], L[(k + 1) % len(L)], Rr[(k + 1) % len(L)], Rr[k]]).buffer(0) for k in range(len(L))]
        st = shapely.union_all(quads)
        ctx.state["_track_corr"] = st
    return poly.distance(st) >= margin


def _pyramid(buf: MeshBuf, cx: float, cz: float, y0: float, half: float, h: float, yaw: float, color=(1, 1, 1, 1)) -> None:
    c, s_ = math.cos(yaw), math.sin(yaw)
    corners = [np.array([cx + (dx * c + dz * s_), y0, cz + (-dx * s_ + dz * c)]) for dx, dz in ((-half, -half), (half, -half), (half, half), (-half, half))]
    apex = np.array([cx, y0 + h, cz])
    for k in range(4):
        a, b = corners[k], corners[(k + 1) % 4]
        mid = 0.5 * (a + b)
        out = mid - np.array([cx, mid[1], cz])
        _tri_face(buf, a, b, apex, out + np.array([0, 0.5, 0]), color)


def _tri_face(buf: MeshBuf, a, b, c, want, color=(1, 1, 1, 1)) -> None:
    a, b, c = (np.asarray(p, dtype=np.float64) for p in (a, b, c))
    n = np.cross(b - a, c - a)
    if float(np.dot(n, want)) < 0:
        b, c = c, b
        n = -n
    ln = float(np.linalg.norm(n))
    if ln < 1e-8:
        return
    n = n / ln
    buf.add(np.array([a, b, c]), np.tile(n, (3, 1)), np.array([[0, 0], [1, 0], [0.5, 1]]), np.array([0, 1, 2]),
            np.tile(np.asarray(color, dtype=np.float32), (3, 1)))


def _dome(buf: MeshBuf, cx: float, cz: float, y0: float, r: float, h: float, segs: int = 16, rings: int = 5, color=(1, 1, 1, 1)) -> None:
    for a in range(rings):
        t0, t1 = a / rings * (math.pi / 2), (a + 1) / rings * (math.pi / 2)
        r0, r1 = r * math.cos(t0), r * math.cos(t1)
        y_0, y_1 = y0 + h * math.sin(t0), y0 + h * math.sin(t1)
        for k in range(segs):
            p0, p1 = 2 * math.pi * k / segs, 2 * math.pi * (k + 1) / segs
            A = np.array([cx + r0 * math.cos(p0), y_0, cz + r0 * math.sin(p0)])
            B = np.array([cx + r0 * math.cos(p1), y_0, cz + r0 * math.sin(p1)])
            Cc = np.array([cx + r1 * math.cos(p1), y_1, cz + r1 * math.sin(p1)])
            D = np.array([cx + r1 * math.cos(p0), y_1, cz + r1 * math.sin(p0)])
            want = 0.25 * (A + B + Cc + D) - np.array([cx, y0, cz])
            if r1 < 1e-3:
                _tri_face(buf, A, B, Cc, want, color)
            else:
                _quad(buf, A, B, Cc, D, want, color)


def _casino_front(ctx: Any, middle: np.ndarray, along: np.ndarray, inward: np.ndarray,
                  roof: float, stone: MeshBuf, copper: MeshBuf, slate: MeshBuf) -> None:
    """Model the square entrance in metres along the front and into the building.

    IGN ORTHO THR 06 (2024) gives the front-turret spacing. IGN LiDAR HD
    all-return roof heights locate the opera dome and both lanterns behind it.
    Bay widths and clock proportions follow Alexkom000's 22 Sep 2024 view.
    """
    yaw = -math.atan2(along[1], along[0])
    datum = ctx.elev.base_offset_m
    floor = _ground_y(ctx, *(middle - inward * 2.3))
    eave = roof + .45
    half = 7.85

    def xyz(u, y, d):
        x, z = middle + u*along + d*inward
        return np.array([x, y, z])

    def block(buf, u, y, d, w, h, depth):
        buf.add_box(xyz(u, y, d), w, h, depth, yaw, bottom=True)

    def facing_disc(buf, u, y, d, radius):
        centre = xyz(u, y, d)
        normal = xyz(0, 0, -1) - xyz(0, 0, 0)
        rim = [xyz(u + radius*math.sin(a), y + radius*math.cos(a), d)
               for a in np.linspace(0, 2*math.pi, 41)]
        for a, b in zip(rim, rim[1:]):
            _tri_face(buf, centre, a, b, normal)

    def tube(buf, a, b, radius):
        buf.add_cylinder(xyz(*a), xyz(*b), radius, radius, 8)

    # The projecting arcade and two stone piers stand proud of the hall.
    # Keep all the new elements well outside the safety corridor on the west.
    footprint = sgeom.Polygon([middle + u*along + d*inward for u, d in
                               ((-10.6, -5.4), (10.6, -5.4), (10.6, 5.), (-10.6, 5.))])
    if not _track_clear(ctx, footprint, 4.):
        return
    block(stone, 0, (floor+eave-1)/2, .75, 11.4, eave-floor+1, 4.8)
    for level, height, depth in ((floor+.28,.5,.64), (floor+5.55,.32,.53),
                                 (floor+11.35,.45,.62), (eave-.24,.48,.82)):
        block(stone, 0, level, -1.68, 11.8, height, depth)
    for u in (-3.6, 0., 3.6):
        block(slate, u, floor+2.25, -1.72, 2.72, 4.48, .2)
        block(slate, u, floor+8.24, -1.72, 1.88, 3.65, .2)
        for v in (u-1.12, u+1.12):
            block(stone, v, floor+8.27, -1.88, .25, 4.22, .49)
        for h in (6.25, 10.28):
            block(stone, u, floor+h, -1.94, 2.75, .23, .62)
        for v in (u-.46, u+.46):
            block(stone, v, floor+2.26, -1.89, .076, 4.48, .15)
    for u in (-5.45, -1.81, 1.81, 5.45):
        tube(stone, (u,floor-.5,-1.95), (u,floor+11.1,-1.95), .28)
        tube(stone, (u,floor-.5,-4.66), (u,floor+5.1,-4.66), .14)
        block(stone, u, floor+4.83, -4.66, .56, .43, .54)
    block(slate, 0, floor+5.1, -3.38, 11.9, .32, 3.52)
    block(stone, 0, floor+5.32, -5.08, 11.96, .16, .22)

    for side in (-1, 1):
        u = side * half
        for h, w in ((.5, 4.58), (5.5, 4.76), (11.35, 4.96)):
            block(stone, u, floor+h, -2.3, w, .4, .83)
        block(stone, u, floor+8.35, -2.36, 4.42, 5.65, .42)
        block(slate, u, floor+8.37, -2.63, 1.65, 4.18, .22)
        for v in (u-1.71, u+1.71):
            tube(stone, (v,floor+5.6,-2.63), (v,floor+11.4,-2.63), .32)
        block(stone, u, eave-3.14, -2.36, 4.48, 6.22, .4)
        facing_disc(slate, u, floor+13.37, -2.59, 1.03)
        facing_disc(stone, u, floor+13.37, -2.62, .89)
        facing_disc(slate, u, floor+13.37, -2.65, .69)
        block(stone, u, eave-.2, 0, 4.92, .44, 4.92)
        x, _, z = xyz(u, eave, 0)
        _dome(copper, x, z, eave, 2.31, 3.7, segs=28, rings=8)
        for phi in np.linspace(0, 2*math.pi, 12, endpoint=False):
            ribs = [(u + 2.32*math.cos(a)*math.cos(phi), eave + 3.71*math.sin(a),
                     2.32*math.cos(a)*math.sin(phi)) for a in np.linspace(0, math.pi/2, 9)]
            for a, b in zip(ribs, ribs[1:]):
                tube(stone, a, b, .045)
        tube(slate, (u,eave+3.55,0), (u,eave+4.28,0), .42)
        tube(slate, (u,eave+4.23,0), (u,66.5-datum,0), .075)

    # A framed analogue clock above the central bay.
    clock = floor+13.4
    for buf, d, r in ((slate,-1.92,1.36), (stone,-1.96,1.15), (slate,-2.,1.04),
                      (stone,-2.04,.96), (slate,-2.14,.09)):
        facing_disc(buf, 0, clock, d, r)
    for i in range(12):
        a = i*math.pi/6
        tube(slate, (.76*math.sin(a),clock+.76*math.cos(a),-2.09),
             (.93*math.sin(a),clock+.93*math.cos(a),-2.09), .046)
    for x, y in ((-.49,.37), (.67,.47)):
        tube(slate, (0,clock,-2.12), (x,clock+y,-2.12), .057)

    # The taller pair behind the front turrets belongs to the opera house.
    # Its lanterns peak at 78–79 m IGN69 and the intervening roof at 67 m.
    x, _, z = xyz(.45, roof, 43.5)
    _dome(slate, x, z, roof+3.9, 9.3, 67.5-datum-roof-3.9, segs=36)
    for u in (-11.55, 12.55):
        d = 52.85
        x, _, z = xyz(u, roof, d)
        level = 69.-datum
        block(stone, u, (roof+level)/2, d, 5.4, level-roof, 5.4)
        for h in (roof+4.28, level-.41):
            block(stone, u, h, d, 6.03, .48, 6.03)
        for v in (u-1.72, u+1.72):
            block(slate, v, level-2.8, d-2.77, 1.18, 3.64, .19)
        _dome(copper, x, z, level, 2.71, 3.35, segs=24)
        block(slate, u, level+3.42, d, 2.8, .36, 2.8)
        for a in np.linspace(0, 2*math.pi, 8, endpoint=False):
            px, pz = u+math.cos(a), d+math.sin(a)
            tube(stone, (px,level+3.48,pz), (px,level+5.74,pz), .15)
        _dome(slate, x, z, level+5.68, 1.45, 1.25, segs=20)
        tube(slate, (u,level+6.8,d), (u,level+9.8,d), .1)


def _build_landmarks(ctx: Any, stone: MeshBuf) -> dict[str, Any]:
    fac, cop, slate = MeshBuf(), MeshBuf(), MeshBuf()
    stats: dict[str, Any] = {}
    cream = (0.93, 0.88, 0.78, 1)
    # Casino: copper mansard crown on the hall, two corner pavilions on the square facade, central cupola
    fp = _footprint_at(ctx, CASINO_LL)
    if fp is not None:
        roof = _roof_y(ctx, fp, 70.0)
        g = _ground_y(ctx, fp.centroid.x, fp.centroid.y)
        if roof is None or roof < g + 8.0:
            roof = g + 18.0
        _track_clear(ctx, fp, 0.0)
        crown = fp.buffer(-2.5, join_style="mitre").difference(ctx.state["_track_corr"].buffer(8.0))
        crown = max(list(getattr(crown, "geoms", [crown])), key=lambda p: p.area) if not crown.is_empty else None
        if crown is not None and crown.area > 200:
            # The generic city pass clips or drops footprints near the circuit
            # and uses its own roof heights. Give the mansard its own matching
            # hall on the clipped footprint, in the same rigid film cluster.
            hall = crown.simplify(1.0)
            ring = np.asarray(hall.exterior.coords, dtype=np.float64)
            base = ctx.builder._ground_min(hall) - 1.0
            ctx.builder._extrude(fac, hall, base, roof, cream)
            inner = crown.buffer(-3.0, join_style="mitre")
            inner = max(list(getattr(inner, "geoms", [inner])), key=lambda p: p.area) if not inner.is_empty else None
            if inner is not None and inner.area > 50:
                ring_i = np.asarray(inner.simplify(1.0).exterior.coords, dtype=np.float64)
                # mansard: sloped faces from the outer ring at the cornice to the inner ring 4 m higher
                cen = np.array([crown.centroid.x, crown.centroid.y])
                ti = cKDTree(ring_i[:-1])
                for k in range(len(ring) - 1):
                    a, b = ring[k], ring[k + 1]
                    ia, ib = ring_i[ti.query(a)[1]], ring_i[ti.query(b)[1]]
                    out = np.array([0.5 * (a[0] + b[0]) - cen[0], 0.6, 0.5 * (a[1] + b[1]) - cen[1]])
                    A3, B3 = np.array([a[0], roof, a[1]]), np.array([b[0], roof, b[1]])
                    IA, IB = np.array([ia[0], roof + 4.0, ia[1]]), np.array([ib[0], roof + 4.0, ib[1]])
                    _tri_face(cop, A3, B3, IB, out, (1, 1, 1, 1))
                    _tri_face(cop, A3, IB, IA, out, (1, 1, 1, 1))
                tt = _triangulate(inner.simplify(1.0))
                if tt:
                    A = np.asarray(tt)
                    P = np.stack([A[:, :, 0], np.full(A.shape[:2], roof + 4.0), A[:, :, 1]], axis=2)
                    _tri_buf(cop, P)
            # IGN 2024, measured in local metres. The mapped polygon also
            # contains the opera house and a long gallery. Its bounding
            # rectangle put the two turrets at opposite ends of the block.
            left = np.array([531.38, -469.33])
            right = np.array([540.89, -481.82])
            along = (right-left) / np.linalg.norm(right-left)
            inward = np.array([-along[1], along[0]])
            placed = 0
            eaves = max(roof + .45, 57.9 - ctx.elev.base_offset_m)
            for p in (left,right):
                tower = sgeom.Polygon([p + a*along + d*inward for a,d in
                                       ((-2.25,-2.25),(2.25,-2.25),(2.25,2.25),(-2.25,2.25))])
                if _track_clear(ctx,tower,4.):
                    ctx.builder._extrude(fac,tower,ctx.builder._ground_min(tower)-.5,eaves,cream)
                    placed += 1
            if placed == 2:
                _casino_front(ctx, .5*(left+right), along, inward, roof, stone, cop, slate)
            # A low circular fountain on the pedestrian square. Check its
            # whole footprint so a future alignment cannot share the apron.
            basin = sgeom.Point(502.26,-500.11).buffer(4.3,quad_segs=10)
            if _track_clear(ctx,basin,4.) and basin.disjoint(ctx.builder.corr_all):
                y = _ground_y(ctx,502.26,-500.11)
                ctx.builder._extrude(fac,basin,y-1.,y+.34,cream)
                tris = np.asarray(_triangulate(basin))
                if len(tris):
                    _tri_buf(cop,np.stack([tris[:,:,0],np.full(tris.shape[:2],y+.34),tris[:,:,1]],axis=2))
                _dome(slate,502.26,-500.11,y+.34,1.2,1.3)
            stats["casino"] = {"roof_y": round(roof, 2), "base_y": round(base, 2), "pieces": placed}
    # Grand hotel on the square: corner rotunda with a slate dome at the corner nearest the square
    fp = _footprint_at(ctx, GRAND_HOTEL_LL)
    if fp is not None:
        roof = _roof_y(ctx, fp, 70.0)
        g = _ground_y(ctx, fp.centroid.x, fp.centroid.y)
        if roof is None or roof < g + 8.0:
            roof = g + 22.0
        # Measured circular wing at the southeast corner facing the bend.
        p = np.array([496.2, -413.1])
        cand = sgeom.Point(*p).buffer(6.5)
        rot = cand if fp.contains(cand.centroid) and _track_clear(ctx,cand,2.5) else None
        roof = max(roof, 78.6 - ctx.elev.base_offset_m)
        if rot is not None:
            tower = sgeom.Point(*p).buffer(6.2, quad_segs=5)
            ctx.builder._extrude(fac, tower, ctx.builder._ground_min(tower) - 1.0, roof + 3.0, cream)
            _dome(slate, p[0], p[1], roof + 3.0, 6.4, 5.5, segs=20)
            stats["grand_hotel"] = {"roof_y": round(roof, 2), "rotunda": True}
        else:
            stats["grand_hotel"] = {"rotunda": False}
    # Tabac kiosk: small pavilion with a striped-free awning on the harbour corner
    k = _ll_xz(ctx.frame, KIOSK_LL)
    kiosk = sgeom.Point(k[0], k[1]).buffer(3.2)
    if _track_clear(ctx, kiosk, 3.0):
        gy = _ground_y(ctx, k[0], k[1])
        fac.add_box(np.array([k[0], gy + 1.6, k[1]]), 4.0, 3.2, 5.0, 0.0, color=(0.90, 0.86, 0.80, 1))
        slate.add_box(np.array([k[0], gy + 3.35, k[1]]), 5.2, 0.3, 6.2, 0.0, color=(0.55, 0.20, 0.18, 1))
        stats["kiosk"] = True
    else:
        stats["kiosk"] = False
    # Chapel: bell gable on the west end of the footprint
    fp = _footprint_at(ctx, CHAPEL_LL, 6.0)
    if fp is not None:
        roof = _roof_y(ctx, fp, 70.0)
        g = _ground_y(ctx, fp.centroid.x, fp.centroid.y)
        if roof is None or roof < g + 5.0:
            roof = g + 9.0
        ring = np.asarray(fp.exterior.coords, dtype=np.float64)[:-1]
        w = ring[int(np.argmin(ring[:, 0]))]
        cen = np.array([fp.centroid.x, fp.centroid.y])
        p = w + (cen - w) / max(1e-6, float(np.hypot(*(cen - w)))) * 2.5
        if _track_clear(ctx, sgeom.Point(p[0], p[1]).buffer(2.0), 5.0):
            fac.add_box(np.array([p[0], roof + 2.5, p[1]]), 2.6, 5.0, 1.2, 0.0, color=cream)
            _pyramid(slate, p[0], p[1], roof + 5.0, 1.5, 2.0, 0.0)
            stats["chapel"] = True
    for name, buf, mat in (
        ("Permanent_Monaco_Landmarks", fac, "Facade_BelleEpoque"),
        ("Permanent_Monaco_LandmarkRoofs", cop, "CopperRoof"),
        ("Permanent_Monaco_LandmarkSlate", slate, "SlateRoof"),
    ):
        ctx.emit(name, buf, mat)
    return stats


# ---------------------------------------------------------------------------------------------
# IGN 2024 ortho in the same east/south frame as the surveyed road. The
# chicane bypass passes BELOW the Beau Rivage climb. Nearest-XY draping
# used to carry its pavement 27 m up the hill and clip the buildings in two.
_QUAY_X = [180., 201., 216., 232., 250., 278., 296., 315., 334., 345.]
_QUAY_FACADE_Z = [-249., -249., -247., -251., -254., -259., -260.5, -262.5, -266., -267.5]
_QUAY_Y = [3.46, 3.48, 3.48, 3.39, 3.38, 3.38, 3.41, 3.45, 3.72, 4.01]

# Surveyed upper street on the inland side of Boulevard Louis II. The 1 m
# IGN terrain raster resolves both levels. The 8 m render grid cannot resolve
# the retaining face between them. Coordinates are east, south, deck height.
_LOUIS_II = np.array([[533.0, -328.5, 17.5], [524., -324.2, 18.1],
                      [514., -319.3, 18.9], [504., -314.6, 19.6],
                      [494., -310.1, 20.2], [484., -305.9, 20.7]])


def _louis_ii_retaining_wall(concrete: MeshBuf) -> None:
    """Concrete face between the portal and the first apartment foundation."""
    up = np.array([0., 1., 0.])
    for a, b in zip(_LOUIS_II, _LOUIS_II[1:]):
        left, right = a[[0, 2, 1]], b[[0, 2, 1]]
        outward = np.array([right[2]-left[2], 0., left[0]-right[0]])
        outward /= np.linalg.norm(outward)
        # Separate the lower plinth, shuttered face and continuous coping.
        # The upper pavement runs back to the cut into the hillside.
        strip = [(0., 7.6), (0., 11.9), (-.22, 12.02), (-.22, None)]
        for (d, h), (d1, h1) in zip(strip, strip[1:]):
            lower = [p + outward*d + up*(h-p[1]) for p in (left, right)]
            upper = [p + outward*d1 + up*(h1-p[1] if h1 is not None else 0.) for p in (left, right)]
            _quad(concrete, *lower, *upper[::-1], outward)
        back = np.array([0., 0., -11.])
        _quad(concrete, left, right, right+back, left+back, up)
        # Returns meet the abutment and building rather than exposing the
        # aerial texture in the void under the deck at oblique angles.
        for p, sign in ((left, 1.), (right, -1.)):
            low = p + up*(7.6-p[1])
            if p[0] in (_LOUIS_II[0, 0], _LOUIS_II[-1, 0]):
                _quad(concrete, low, low+back, p+back, p, [sign, 0., 0.])


def _louis_ii_parapet(stone: MeshBuf, rail: MeshBuf, foliage: MeshBuf) -> None:
    """Edge of the climbing pavement, with recessed joints and a guard rail."""
    up = np.array([0., 1., 0.])
    for i, (a, b) in enumerate(zip(_LOUIS_II, _LOUIS_II[1:])):
        start, end = a[[0, 2, 1]], b[[0, 2, 1]]
        side = np.array([end[2]-start[2], 0., start[0]-end[0]])
        side /= np.linalg.norm(side)
        yaw = math.atan2(end[0]-start[0], end[2]-start[2])
        for p in np.linspace(start, end, 5, endpoint=False):
            rail.add_cylinder(p + up*.34, p + up*1.16, .036, .036, 8, (1, 1, 1, 1))
        for h in (.63, .88, 1.15):
            rail.add_cylinder(start + up*h, end + up*h, .032, .032, 8, (1, 1, 1, 1))
        for h, depth, width in ((0., .42, .36), (.36, .48, .10)):
            lo, hi = up*(h-width/2), up*(h+width/2)
            face = side*(depth/2-.08)
            _quad(stone, start+face+lo, end+face+lo, end+face+hi, start+face+hi, side)
            _quad(stone, start+face+hi, end+face+hi, end+face+hi-depth*side, start+face+hi-depth*side, up)
            _quad(stone, start+face+lo, end+face+lo, end+face+lo-depth*side, start+face+lo-depth*side, -up)
        for p in (start, (start+end)*.5):
            height = p[1]-12.
            stone.add_box(p-side*.15-up*(height*.5), .19, height, .22, yaw)
        # Low shrubs in the planters at the pavement edge. Heights are approximate.
        for j in range(4):
            p = start+(end-start)*(.15+.12*j)-side*.66
            _dome(foliage, p[0], p[2], p[1]-.03, .72, .85+.18*math.cos(i+j), segs=10)


def grade_terrain(xz: np.ndarray, y: np.ndarray) -> None:
    """Keep the coarse ground break inside the blocks between the roads."""
    x, z = xz.T
    frontage = np.interp(x, _QUAY_X, _QUAY_FACADE_Z)
    lower = (x >= 174) & (x <= 346) & (z >= frontage - 10.) & (z < frontage + 18.)
    y[lower] = np.minimum(y[lower], np.interp(x[lower], _QUAY_X, _QUAY_Y) - .16)

    # Hold the coarse vertices underneath the deck. Preserve the tunnel
    # cover to the east and the upper hillside behind the street.
    xx, zz, top = _LOUIS_II[::-1].T
    setback = np.interp(x, xx, zz) - z
    apron = (x >= xx[0]) & (x <= xx[-1]) & (setback > -4.) & (setback < 14.)
    cap = np.where(setback < 4., 8.30, np.interp(x, xx, top) - .45)
    y[apron] = np.minimum(y[apron], cap[apron])


def _chicane_bypass(ctx: Any) -> None:
    """Pave the through street and parking apron up to the track shoulder."""
    from ..environment import _polys_of, _triangulate_polygon_xz

    b = ctx.builder
    street = b.B("Permanent_Track_EscapeLanes", "AsphaltMain")
    # Leave the banked racing surface and its apron intact on both legs.
    keep_out = b.corridor(np.ones(b.n, dtype=bool), 1.05)
    front = list(zip(_QUAY_X, _QUAY_FACADE_Z))
    polygon = sgeom.Polygon(front + [(345,-255), (330,-248), (315,-244), (299,-243),
                                     (279,-241), (250,-237), (232,-235), (204,-233), (180,-232)]).difference(keep_out)

    def level(x: float, z: float) -> float:
        return float(np.interp(x, _QUAY_X, _QUAY_Y))

    for left, right in zip(_QUAY_X, _QUAY_X[1:]):
        for piece in _polys_of(polygon.intersection(sgeom.box(left, -280, right, -230))):
            pos, _, tris = _triangulate_polygon_xz(piece, level, ortho=None)
            if len(pos):
                street.add(pos, np.tile([0., 1., 0.], (len(pos), 1)), pos[:, [0, 2]] * .14, tris.ravel())


def _terrace_details(ctx: Any, stone: MeshBuf, glass: MeshBuf, rail: MeshBuf, foliage: MeshBuf) -> dict[str, Any]:
    """Track-facing terraces and the two elevated wings on the new Portier quay."""
    from ..environment import _polys_of
    from shapely.geometry.polygon import orient

    b = ctx.builder
    stats = {}
    white = (.98, .985, 1., 1.)
    # Explicitly exclude the escape lanes, portals and track edges even
    # where the LOD of a curved original footprint has a longer chord.
    keepout = b.corr_all.buffer(.15)
    shapely.prepare(keepout)

    def balconies(poly, bottom, top, floors, depth, bay):
        ring = np.asarray(orient(poly.simplify(.35), sign=1).exterior.coords)
        count = 0
        for a, z in zip(ring, ring[1:]):
            span = z - a
            length = np.linalg.norm(span)
            if length < 3.2:
                continue
            normal = np.array([span[1], -span[0]]) / length
            swept = sgeom.Polygon([a, z, z+depth*normal, a+depth*normal])
            if keepout.intersects(swept):
                continue
            yaw = -math.atan2(span[1], span[0])
            mid = (a+z)*.5
            step = (top-bottom)/floors
            for i in range(floors+1):
                y = bottom+i*step
                x, s = mid + normal*(depth*.5-.04)
                stone.add_box(np.array([x,y-.095,s]), length, .19, depth, yaw, color=white, bottom=True)
                if i < floors:
                    x,s = mid + normal*(depth-.1)
                    rail.add_box(np.array([x,y+.95,s]), length-.08,.078,.085,yaw)
                    glass.add_box(np.array([x,y+.34,s]), length-.1,.66,.055,yaw)
            n = max(1,round(length/bay))
            for i in range(n+1):
                x,s = a+span*(i/n)+normal*(depth-.1)
                stone.add_box(np.array([x,(bottom+top)*.5,s]), .125,top-bottom,.135,yaw,color=white)
            count += n
        return count

    # The raised planter is visible from both approaches in the June 2026
    # race shots. Keep its stone lip inside the kerb even at the narrow end.
    island = sgeom.Point(*HAIRPIN_ISLAND).buffer(1.78,quad_segs=12)
    if _track_clear(ctx,island,2.95) and not keepout.intersects(island):
        # Terrain is recessed ~2.6 m under both shoulders here. Set the
        # coping above their surveyed mean and extend its wall into the
        # ground. Keep plants in the same mesh so terrain snapping in the
        # film bake cannot pull them below the planter.
        x, z = HAIRPIN_ISLAND
        edges = np.vstack((ctx.track.left_edge, ctx.track.right_edge))
        near = np.linalg.norm(edges[:, [0, 2]] - (x, z), axis=1) < 6.5
        if near.any():
            lip = float(edges[near, 1].mean()) + .78
            foot = min(_ground_y(ctx, x, z), lip - .8) - .6
            stone.add_cylinder(np.array([x, foot, z]), np.array([x, lip, z]), 1.78, 1.78, 48, white)
            rim = island.difference(island.buffer(-.18))
            faces = np.asarray(_triangulate(rim))
            if len(faces):
                _tri_buf(stone, np.stack([faces[:, :, 0], np.full(faces.shape[:2], lip), faces[:, :, 1]], axis=2))
            _dome(foliage, x, z, lip, 1.61, .27, segs=48)
            _dome(foliage, x, z, lip + .16, .77, .78)
            for i in range(12):
                a = math.pi * i / 6
                _dome(foliage, x + 1.02*math.cos(a), z + 1.02*math.sin(a), lip + .06, .52,
                      .48 + .09*math.cos(5*a))
            stats["hairpin_planter"] = True
    heights = {entry["id"]: entry["height_m"] for entry in ctx.overrides.get("buildings",{}).get("height_overrides",[])
               if "id" in entry}
    for bid, lot in ctx.state.get("_renzo", []):
        for q in _polys_of(lot.difference(keepout)):
            if q.area < 100:
                continue
            # Chamfered outer profile, recessed glazed walls and an open
            # lower storey on piers. Preserve the gap between the wings.
            base = b._ground_min(q) - .35
            top = base + heights.get(bid, 60.)
            podium = base+5.3
            for wall in _polys_of(q.buffer(-1.35,join_style="mitre")):
                if wall.area < 50:
                    continue
                b._extrude(glass,wall,podium,top,white)
                b._roof_cap(wall,top)
                # A slender central lift core continues through the portico.
                for core in _polys_of(wall.buffer(-7.5)):
                    b._extrude(stone,core,base,podium,white)
                stats["Renzo"+RENZO_WINGS[bid]] = balconies(wall,podium,top,17,1.34,3.65)
                for support in _polys_of(wall.buffer(-1.4)):
                    shell = support.exterior
                    n = max(4,round(shell.length/7.5))
                    for i in range(n):
                        p = shell.interpolate(i/n,normalized=True)
                        stone.add_box(np.array([p.x,(base+podium)*.5,p.y]),.92,podium-base,.92,color=white)
            b.kept_buildings.append(q)

    # Above the hairpin, the surveyed hotel roof is ~36 m IGN69. Only
    # the upper levels clear the promenade. Keep the seaward voids open.
    for bid, lot in ctx.state.get("_terraces", []):
        top = _roof_y(ctx,lot,78.)
        if top is None:
            continue
        fairmont = bid == FAIRMONT
        floors = 4 if fairmont else 24
        stats["Fairmont" if fairmont else "Mirabeau"] = balconies(
            lot,top-floors*3.15,top,floors,.95 if fairmont else 1.2,3.65)

    # The rear service awning appears as a separate building in the
    # classification. Retain its covered drop-off while keeping the lane open.
    awning = sgeom.Polygon([(625.2,-491.7),(631.2,-496.7),(632.2,-499.7),
                           (628.2,-501.7),(612.2,-481.7),(614.2,-477.7),(619.2,-480.7)])
    if not keepout.intersects(awning):
        roof = _roof_y(ctx,awning,50.)
        if roof is not None:
            b._canopy(stone,awning,b._ground_min(awning),roof,white)
            stats["casino_canopy"] = round(roof,2)
    return stats


def _larvotto_viaduct(ctx: Any, stone: MeshBuf, rail: MeshBuf) -> None:
    """The off-track road arch behind the Sainte-Dévote escape plaza."""
    # OSM way 93137606 east to west. Deck elevations are centre returns in
    # IGN69 from the LiDAR HD point cloud, corroborated by bridge class 17.
    # The single shallow concrete arch is visible in inventory 99138.01N,
    # p. 3. Its soffit is estimated as the aerial survey only sees the top.
    controls = np.array([
        (7.4220391, 43.7375157, 22.77), (7.4218739, 43.7374764, 22.87),
        (7.4217108, 43.7374328, 22.98), (7.4215500, 43.7373850, 23.08),
        (7.4213917, 43.7373331, 23.13), (7.4212361, 43.7372770, 23.20),
        (7.4210834, 43.7372170, 23.35), (7.4209338, 43.7371530, 23.47),
    ])
    xz = np.column_stack(ctx.frame.lonlat_to_xz(*controls[:, :2].T))
    line = sgeom.LineString(xz)
    swept = line.buffer(6.)
    if not _track_clear(ctx, swept, 5.) or ctx.builder.corr_all.intersects(swept):
        return
    stations = np.linspace(0., line.length, 50)
    centres = shapely.get_coordinates(line.interpolate(stations))
    tangent = np.gradient(centres, axis=0)
    tangent /= np.linalg.norm(tangent, axis=1)[:, None]
    right = tangent[:, ::-1] * [-1, 1]
    arc = np.r_[0., np.cumsum(np.linalg.norm(np.diff(xz, axis=0), axis=1))]
    deck = np.interp(stations, arc, controls[:, 2]) - ctx.elev.base_offset_m
    # Surveyed edge returns are asymmetric about the road nodes. The east
    # abutment runs into the hill. Leave the chapel sightline open beneath.
    centres -= .55 * right
    depth = 1.85 + 6.6 * ((stations - 59.) / 36.) ** 2
    depth = np.minimum(depth, 12.)
    depth[stations >= 94.] = 16.
    depth[stations <= 8.] = 14.
    # Sweep the pavement, concrete kerb, paired coping strips and a
    # narrower arch in one cross-section with outward-facing surfaces.
    def edge(offset, height):
        x, z = (centres + offset * right).T
        return np.column_stack((x, deck + height, z))

    def strip(buf, a, b, outward=0, vertical=0):
        for i in range(len(stations)-1):
            x, z = outward * right[i]
            _quad(buf, a[i], a[i+1], b[i+1], b[i], [x, vertical, z])

    strip(rail, edge(-4.75, 0.), edge(4.75, 0.), vertical=1)
    strip(stone, edge(-.06, .015), edge(.06, .015), vertical=1)
    strip(stone, edge(-4.4, -depth), edge(4.4, -depth), vertical=-1)
    for side in (-1, 1):
        inner = edge(side * 4.75, .92)
        outer = edge(side * 5.26, .92)
        fascia = edge(side * 5.26, -.68)
        beam = edge(side * 4.4, -.68)
        strip(stone, edge(side * 4.75, 0.), inner, outward=-side)
        strip(stone, inner, outer, vertical=1)
        strip(stone, outer, fascia, outward=side)
        strip(stone, fascia, beam, vertical=-1)
        strip(stone, beam, edge(side * 4.4, -depth), outward=side)
        strip(stone, edge(side * 4.17, .015), edge(side * 4.31, .015), vertical=1)
    for k in (0, -1):
        x, z = centres[k]
        yaw = -math.atan2(tangent[k, 1], tangent[k, 0])
        stone.add_box(np.array([x, deck[k]-8.1, z]), 1.1, 16.1, 10.55, yaw)


def _waterfront(ctx: Any, stone: MeshBuf) -> dict[str, Any]:
    """Recessed glazing and projecting decks visible in the Port Hercule photos.

    Floor count, balustrades and piers are modelled. Roof datums come from
    classified IGN returns. The eastern end of the club steps down to a terrace.
    """
    from ..environment import _polys_of

    b = ctx.builder
    _chicane_bypass(ctx)
    foliage, glass, rail = MeshBuf(), MeshBuf(), MeshBuf()
    stats = _terrace_details(ctx, stone, glass, rail, foliage)
    _louis_ii_parapet(stone, rail, foliage)
    _larvotto_viaduct(ctx, stone, rail)

    def ring(buf, poly, y, height, inset):
        inner = poly.buffer(-inset)
        slab = poly.difference(inner) if not inner.is_empty else poly
        for shell in _polys_of(slab):
            b._extrude(buf, shell, y, y+height, (1,1,1,1))
            for level in (y, y+height):
                faces = _triangulate(shell)
                if faces:
                    t = np.asarray(faces)
                    _tri_buf(buf, np.stack((t[:,:,0], np.full(t.shape[:2],level), t[:,:,1]),axis=2))

    for name, lot in ctx.state.get("_quay", []):
        club = name == "YachtClub"
        # Split the long club at the break in the surveyed roof line.
        floors, roof = {"Kennedy": (7, 33.1), "Chicane": (6, 30.9), "QuayWest": (5, 25.5),
                        "Port": (9, 39.5)}.get(name, (4, 25.6))
        sections = [(lot, floors, roof)]
        if club:
            west = sgeom.box(-1000,-1000,547,1000)
            sections = [(lot.intersection(west),4,25.6),(lot.difference(west),2,13.8)]
        for part, floors, fallback in sections:
            top = _roof_y(ctx, part, 53.0)
            if top is None:
                top = fallback - ctx.elev.base_offset_m
            for q in _polys_of(part.difference(b.corr_all)):
                if q.area < 25:
                    continue
                # A continuous two-storey stone arcade at street level, with
                # the glazing set back from the balcony face on each level.
                base = min(1.8,b._ground_min(q)-.3)
                podium = 6.2 if club else 9.1
                facade = q.buffer(-1.05 if club else -.84)
                for wall in _polys_of(facade):
                    b._extrude(glass, wall, base, top, (1,1,1,1))
                ring(stone,q,base, max(.35,3.45-base),1.25)
                step = (top-podium)/floors
                for i in range(floors+1):
                    y = podium + i*step
                    ring(stone,q,y-.36,.36,1.28)
                    ring(rail,q,y+.08,.48 if not club else .12,.16)
                    ring(stone,q,y+.63,.095,.12)
                coords = np.asarray(q.exterior.coords)
                for a, end in zip(coords,coords[1:]):
                    span = end-a
                    length = np.linalg.norm(span)
                    if length < 3:
                        continue
                    count = max(1,round(length/(4.1 if club else 3.25)))
                    for i in range(count):
                        x,z = a+span*(i/count)
                        yaw = -math.atan2(span[1],span[0])
                        stone.add_box(np.array([x,(podium+base)*.5,z]),.57,podium-base,.61,yaw)
                        # Thin vertical stanchions between masonry piers break
                        # the long strips of balcony glass into separate bays.
                        rail.add_box(np.array([x,(top+podium)*.5,z]),.075,top-podium,.085,yaw)
                        if i%3==0 or club:
                            stone.add_box(np.array([x,(top+podium)*.5,z]),.26,top-podium,.4,yaw)
                b._roof_cap(q,top)
                stats.setdefault(name,[]).append(round(top,2))
    for name,buf,mat in (("Stone",stone,"PortLimestone"),("Windows",glass,"GlassDark"),("Rails",rail,"PortRail")):
        info = ctx.emit("Permanent_Monaco_LandmarkQuay"+name, buf, mat)
        if name == "Stone" and info and not foliage.empty():
            # A second section on the same actor keeps the planting attached
            # in the film pass. The limestone shader ignores vertex tints.
            verts, indices = np.vstack(foliage.pos), np.concatenate(foliage.idx)
            leaves = ctx.glb.primitive(verts, np.vstack(foliage.norm), np.vstack(foliage.uv),
                                       indices, "Foliage", np.vstack(foliage.col))
            ctx.glb.doc["meshes"][-1]["primitives"].append(leaves)
            info["vertices"] += len(verts)
            info["triangles"] += len(indices) // 3
            info["materials"] = [info["material"], "M_Foliage"]
    return stats


# Pool, yachts and T10 wing
# ---------------------------------------------------------------------------------------------
def _build_pool_and_yachts(ctx: Any) -> None:
    track = ctx.track
    tree = cKDTree(track.center[:, [0, 2]])
    pool_buf, pool_deck = MeshBuf(), MeshBuf()
    pool_c = _ll_xz(ctx.frame, POOL_LL)
    if tree.query(pool_c)[0] > 14.0:
        py = 2.35
        pool_deck.add_box(np.array([pool_c[0], py, pool_c[1]]), 25.0, 0.9, 50.0, yaw=0.14, color=(0.86, 0.84, 0.78, 1))
        pool_buf.add_box(np.array([pool_c[0], py + 0.48, pool_c[1]]), 19.0, 0.12, 42.0, yaw=0.14, color=(0.06, 0.66, 0.88, 1))
        # Diving tower at the south end, with open space under each board.
        def pool_piece(dx, dz, height, width, depth, thickness):
            pt = pool_c + np.array([dx*.9902+dz*.1395, -dx*.1395+dz*.9902])
            pool_deck.add_box(np.array([pt[0],py+height,pt[1]]),width,thickness,depth,yaw=.14,bottom=True)

        pool_piece(0,24.8,5.35,1.6,1.3,10.1)
        for level in (3.5,5.5,8.,10.5):
            pool_piece(0,22.8,level,2.4,5.5,.24)
        # Stepped spectator terrace and its open-sided canopy in the 2024 orthophoto.
        # Fit the whole terrace to the remaining strip between pit and race lanes.
        for half in np.arange(18., 4., -.5):
            ends = sgeom.Polygon([pool_c + np.array([x*.9902+z*.1395, -x*.1395+z*.9902])
                                  for x,z in ((-half,27.5),(half,27.5),(half,39.),(-half,39.))])
            if not ctx.builder.corr_all.intersects(ends):
                for i in range(9):
                    pool_piece(0,28.5+i*1.18,.45+i*.38,2*half-.5,1.2,.89+i*.76)
                for dx in np.linspace(1-half,half-1,7):
                    pool_piece(dx,37.,4.2,.27,.27,8.4)
                pool_piece(0,34.5,8.4,half*2,7.8,.31)
                break
        ctx.emit("Permanent_Monaco_SwimmingPool", pool_buf, "PoolWater")
        ctx.emit("Permanent_Monaco_SwimmingPoolDeck", pool_deck, "Concrete")

    y_hull, y_deck, y_glass = MeshBuf(), MeshBuf(), MeshBuf()
    from .monaco_harbour import berths

    # The cinema pass reconstructs the same berths from the five deck panels.
    # Full hull envelopes are checked against the final water and road masks.
    counts = {}
    for row, (x,z), length, yaw, sail, _ in berths(ctx.builder.water_union, ctx.builder.corr_all):
        _add_superyacht(y_hull, y_deck, y_glass, x, .05, z, length, yaw, is_sailboat=sail)
        counts[row] = counts.get(row, 0) + 1
    ctx.builder.stats["hercule_berths"] = counts
    ctx.emit("Temporary_Monaco_Superyachts_Hull", y_hull, "YachtWhite")
    ctx.emit("Temporary_Monaco_Superyachts_Deck", y_deck, "TeakDeck")
    ctx.emit("Temporary_Monaco_Superyachts_Glass", y_glass, "GlassDark")


def _build_t10_guardrail_wing(ctx: Any) -> None:
    armco = ctx.bufs.get("Temporary_Track_Barriers_Armco")
    if armco is None:
        return
    track, elev = ctx.track, ctx.elev
    a = _ll_xz(ctx.frame, T10_WING_LL[0])
    b = _ll_xz(ctx.frame, T10_WING_LL[1])
    wing_a = np.array([a[0], float(elev.sample(np.array([a[0]]), np.array([a[1]]))[0]), a[1]])
    wing_b = np.array([b[0], float(elev.sample(np.array([b[0]]), np.array([b[1]]))[0]), b[1]])
    center_tree = cKDTree(track.center[:, [0, 2]])
    dw, iw = center_tree.query(0.5 * (wing_a[[0, 2]] + wing_b[[0, 2]]))
    if dw >= float(max(track.half_width_l[iw], track.half_width_r[iw])) + 1.0:
        _add_extruded_wall(armco, wing_a, wing_b, 0.0, 1.05, 0.45, np.array([0.0, 0.0, -1.0]), 0.25, 0.0, 24.0)


def build(ctx: Any) -> None:
    st = ctx.state.setdefault("monaco", {})
    st["tunnel"] = _build_tunnel(ctx)
    st["lightwell_buildings"] = _rebuild_lightwell_buildings(ctx)
    stone = MeshBuf()
    st["landmarks"] = _build_landmarks(ctx, stone)
    st["waterfront"] = _waterfront(ctx, stone)
    _build_pool_and_yachts(ctx)
    _build_t10_guardrail_wing(ctx)
    print(f"[venue:monaco] {st}")
