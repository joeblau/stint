"""Circuit of the Americas bespoke venue pieces (W2-austin).

The painted start lies 296 m after the timing line. The double stripe and wide gantry span the main straight. This module adds:

  * 22 grid boxes (same three-box form and Permanent_Track_StartGrid buffer as environment.py), pole on
    the right per the 2026 FIA starting grid, 8 m pitch, behind the start line;
  * the painted start line across the track;
  * the start-light gantry over the start line (Temporary_Track_StartGantry / Temporary_Track_StartLights),
    left leg beyond the pit lane, right leg behind the main-grandstand wall;
  * the observation tower's red veil: 18 steel tubes from the top of the tower (landmarks[] observation_tower
    at the Overture footprint centroid) fanning down onto the amphitheatre stage canopy;
  * the 2026 gondola line (FIA notes section 19, Overture aerialway b91b0685 'approximate location'):
    pylon heads on the two generic piers of the declared over_track gondola, the rest of the line as the same
    1.0 x 0.2 m rope band, an extra pylon, two terminals and cabins (never over the asphalt);
  * blue track-limit lines beyond the kerbs at corner exits (FIA 2026: new blue lines at most turns);
  * the 2026 resurfaced patches rebuilt with the road crown (the generic ribbon is flat under the crown).

Mesh names (new): Permanent_Austin_Landmark_Gondola_Steel / _Cabins / _Terminals,
Permanent_Track_Markings_AustinLimitLines. The veil keeps the wave-1 name Permanent_Austin_Landmark_Accent.
Replaced shared buffers: Permanent_Track_StartGrid, Temporary_Track_StartGantry,
Temporary_Track_StartLights, Permanent_Track_Asphalt_Resurfaced.

Generic forms only, no lettering or logos. Positions are lon/lat (Overture / OSM ids above); everything else
is derived from the built TrackData, so the module follows the centreline and the start_line roll.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np
from scipy.spatial import cKDTree

from ..environment import MeshBuf

GANTRY_SETBACK_R_M = 5.0                 # right leg centre beyond the right edge (behind the 4 m grandstand wall)

TOWER_LL = (-97.6378661, 30.1342429)     # Overture 54b2f7b5 footprint centroid (h 76.5 m)
STAGE_LL = (-97.6382649, 30.1346715)     # Overture ebe9c82c amphitheatre stage footprint centroid
VEIL_TUBES = 18
VEIL_TOP_Y = 76.0                        # tube heads on the upper shaft (above the 71.5 m deck top)
VEIL_FOOT_Y = 21.5                       # stage canopy height (landmarks[] membrane_canopy 21 m + sag)
VEIL_FOOT_SPREAD_M = 34.0

# Overture aerialway b91b0685 nodes, west (paddock) to east (T1 hospitality); 'approximate location'.
GONDOLA_W_TERMINAL = (-97.639124, 30.1317832)
GONDOLA_PYLON_W = (-97.6379457, 30.1310561)
GONDOLA_E_TERMINAL = (-97.6359491, 30.1298242)
GONDOLA_TERMINAL_SHIFT_M = 16.0          # west terminal moved along the line, off the pit-building roof
BAND_W, BAND_D = 1.0, 0.2                # = bridges.over_track gondola width_m / deck_depth_m
CABIN_PITCH_M = 34.0

LIMIT_BLUE = (0.10, 0.30, 0.78, 1)
LIMIT_W = 0.16
LIMIT_OFF_M = 1.35                       # inner edge of the blue line beyond the asphalt edge (outside the kerb)

_VEIL_RED = dict(color=(0.52, 0.035, 0.04), rough=0.42, metal=0.55)   # linear PBR
_CABIN = dict(color=(0.80, 0.80, 0.82), rough=0.35, metal=0.2)


def _mat(ctx: Any, name: str, kw: dict[str, Any]) -> str:
    if name not in ctx.glb.materials:
        ctx.glb.mat(name, **kw)
    return name


def _ground(ctx: Any, x: float, z: float) -> float:
    if ctx.terrain_y is not None:
        y = float(np.asarray(ctx.terrain_y(np.array([x]), np.array([z]))).ravel()[0])
        if math.isfinite(y):
            return y
    return float(ctx.elev.sample(np.array([x]), np.array([z]))[0])


def _xz(ctx: Any, ll: tuple[float, float]) -> np.ndarray:
    x, z = ctx.frame.lonlat_to_xz(float(ll[0]), float(ll[1]))
    return np.array([float(x), float(z)])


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


def _y_at(fr: dict[str, Any], lat: float) -> float:
    cy = float(fr["c"][1])
    if lat < 0:
        return cy + (float(fr["le"][1]) - cy) * min(1.0, -lat / max(0.1, fr["hw_l"]))
    return cy + (float(fr["re"][1]) - cy) * min(1.0, lat / max(0.1, fr["hw_r"]))


def _beam(buf: MeshBuf, p0: np.ndarray, p1: np.ndarray, w: float, d: float, color: tuple) -> None:
    """Prism between two 3-D points: horizontal width w, vertical depth d (sloped segments allowed)."""
    p0 = np.asarray(p0, dtype=np.float64)
    p1 = np.asarray(p1, dtype=np.float64)
    h = np.array([p1[0] - p0[0], p1[2] - p0[2]])
    h = h / max(1e-9, float(np.hypot(*h)))
    side = np.array([-h[1], 0.0, h[0]]) * (0.5 * w)
    up = np.array([0.0, 0.5 * d, 0.0])
    a0, b0, c0, d0 = p0 - side - up, p0 + side - up, p0 + side + up, p0 - side + up
    a1, b1, c1, d1 = p1 - side - up, p1 + side - up, p1 + side + up, p1 - side + up
    buf.add_quad(d0, c0, c1, d1, color=color)   # top
    buf.add_quad(a1, b1, b0, a0, color=color)   # bottom
    buf.add_quad(a0, d0, d1, a1, color=color)   # side -
    buf.add_quad(b1, c1, c0, b0, color=color)   # side +
    buf.add_quad(a0, b0, c0, d0, color=color)   # cap 0
    buf.add_quad(b1, a1, d1, c1, color=color)   # cap 1


# ---------------------------------------------------------------------------
# Start line: grid boxes, painted line, light gantry
# ---------------------------------------------------------------------------

def _grid(ctx: Any, s_start: float) -> dict[str, Any]:
    track = ctx.track
    grid = ctx.bufs.get("Permanent_Track_StartGrid")
    if grid is None:
        return {"grid": "no Permanent_Track_StartGrid buffer"}
    # Replace the generic single-stripe version and retain exactly one timing stripe.
    grid = MeshBuf()
    ctx.bufs["Permanent_Track_StartGrid"] = grid
    start = ctx.overrides["markings"]
    yaw = math.atan2(track.tangent[0, 0], track.tangent[0, 2])
    mid = (track.left_edge[0] + track.right_edge[0]) * 0.5
    grid.add_box(mid + track.normal[0] * 0.024, track.half_width_l[0] + track.half_width_r[0], 0.015, 0.9, yaw)
    pole = -1.0 if start["pole_side"] == "left" else 1.0
    for k in range(start["grid_slots"]):
        fr = _frame(track, s_start - start["first_slot_m"] - k * start["grid_pitch_m"])
        side = pole if k % 2 == 0 else -pole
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
    for d in (-0.35, 0.35):
        grid.add_box(mid + fr["t"] * d + fr["nm"] * 0.024, width, 0.015, 0.3, yaw0)
    return {"grid_slots": start["grid_slots"], "start_line_s_m": round(s_start, 2), "pole_side": start["pole_side"]}


def _gantry(ctx: Any, s_start: float) -> dict[str, Any]:
    track = ctx.track
    gantry = ctx.bufs.get("Temporary_Track_StartGantry")
    lights = ctx.bufs.get("Temporary_Track_StartLights")
    if gantry is None or lights is None:
        return {"gantry": "no gantry buffers"}
    # Replace the generic truss with one wide enough to span the adjacent pit lane.
    for buf in (gantry, lights):
        for arr in (buf.pos, buf.norm, buf.uv, buf.idx, buf.col):
            arr.clear()
        buf.vcount = 0
    fr = _frame(track, s_start)
    yaw0 = math.atan2(fr["t"][0], fr["t"][2])
    r0 = fr["rv"]
    le, re = fr["le"], fr["re"]
    leg_r = re + r0 * GANTRY_SETBACK_R_M
    # left leg: beyond the pit lane (the gantry spans track, pit wall and pit lane)
    pit = np.asarray(track.pit_xyz, dtype=np.float64)
    pit_hw = 0.5 * float(getattr(track, "pit_width_m", 10.4))
    leg_l = le - r0 * 2.0
    if len(pit) > 3:
        for _ in range(160):
            d = float(np.min(np.hypot(pit[:, 0] - leg_l[0], pit[:, 2] - leg_l[2])))
            near_lane = d <= pit_hw + 1.8
            # stop once the leg is past the far side of the lane (it starts between track and lane)
            far = float(np.dot(leg_l[[0, 2]] - fr["c"][[0, 2]], -r0[[0, 2]]))
            if not near_lane and far > pit_hw * 2.0:
                break
            leg_l = leg_l - r0 * 0.5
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
    lat_l = float(np.dot(leg_l[[0, 2]] - fr["c"][[0, 2]], r0[[0, 2]]))
    return {"start_gantry_span_m": round(span, 2), "start_gantry_left_leg_lat_m": round(lat_l, 2)}


# ---------------------------------------------------------------------------
# Observation tower veil
# ---------------------------------------------------------------------------

def _bezier(p0, p1, p2, p3, t):
    u = 1.0 - t
    return (u ** 3) * p0 + 3 * (u ** 2) * t * p1 + 3 * u * (t ** 2) * p2 + (t ** 3) * p3


def _veil(ctx: Any) -> dict[str, Any]:
    tw = _xz(ctx, TOWER_LL)
    sg_ = _xz(ctx, STAGE_LL)
    gy_t = _ground(ctx, tw[0], tw[1])
    gy_s = _ground(ctx, sg_[0], sg_[1])
    to = sg_ - tw
    dist = float(np.hypot(*to))
    u = to / max(1e-6, dist)
    perp = np.array([-u[1], u[0]])
    buf = MeshBuf()
    for k in range(VEIL_TUBES):
        f = (k + 0.5) / VEIL_TUBES - 0.5                       # -0.5 .. 0.5 across the veil
        a = f * math.radians(150.0)                            # head angle around the shaft
        d_head = u * math.cos(a) + perp * math.sin(a)
        head = np.array([tw[0] + d_head[0] * 2.1, gy_t + VEIL_TOP_Y - 1.2 * abs(f), tw[1] + d_head[1] * 2.1])
        c1x = tw + d_head * 11.5
        foot2 = sg_ - u * 7.0 + perp * (f * VEIL_FOOT_SPREAD_M)
        foot = np.array([foot2[0], gy_s + VEIL_FOOT_Y, foot2[1]])
        c1 = np.array([c1x[0], gy_t + VEIL_TOP_Y - 2.0, c1x[1]])
        c2x = tw + (foot2 - tw) * 0.55
        c2 = np.array([c2x[0], gy_s + VEIL_FOOT_Y + 0.28 * (VEIL_TOP_Y - VEIL_FOOT_Y), c2x[1]])
        pts = [_bezier(head, c1, c2, foot, t) for t in np.linspace(0.0, 1.0, 19)]
        for p, q in zip(pts[:-1], pts[1:]):
            buf.add_cylinder(p.astype(np.float32), q.astype(np.float32), 0.34, 0.34, 8, color=(1, 1, 1, 1))
    # wave-1 mesh name kept (binary contract): landmarks accent_ribs is off, the veil is the tower's red accent
    ctx.emit("Permanent_Austin_Landmark_Accent", buf, _mat(ctx, "AustinVeilRed", _VEIL_RED))
    return {"veil_tubes": VEIL_TUBES, "veil_tower_to_stage_m": round(dist, 1)}


# ---------------------------------------------------------------------------
# Gondola line
# ---------------------------------------------------------------------------

def _gondola(ctx: Any) -> dict[str, Any]:
    track = ctx.track
    ent = [o for o in (getattr(track, "overpasses", None) or [])
           if o.get("kind") == "gondola" and o.get("confirmed", True) is not False and o.get("source") in (None, "override")]
    if not ent:
        return {"gondola": "no declared over_track gondola"}
    o = ent[0]
    s = float(o["s"])
    clr = float(o.get("clearance_m") or 15.0)
    width = float(o.get("width_m") or BAND_W)
    fr = _frame(track, s)
    rv2 = fr["rv"][[0, 2]] / max(1e-9, float(np.hypot(fr["rv"][0], fr["rv"][2])))
    yd = o.get("yaw_deg")
    ax = np.array([math.cos(math.radians(float(yd))), math.sin(math.radians(float(yd)))]) if yd is not None else rv2
    if float(np.dot(ax, rv2)) < 0:
        ax = -ax
    # same pier positions as environment._overhead (global barrier offsets, span_m)
    bc = ctx.overrides.get("barriers") or {}
    off = {-1.0: float(bc.get("offset_left_m", 7.0)), 1.0: float(bc.get("offset_right_m", 7.0))}
    cosang = max(0.25, abs(float(np.dot(ax, rv2))))
    half = {}
    for sd in (-1.0, 1.0):
        hw = fr["hw_r"] if sd > 0 else fr["hw_l"]
        half[sd] = (hw + off[sd] + 1.5) / cosang
        if o.get("span_m"):
            half[sd] = max(half[sd], 0.5 * float(o["span_m"]))
    st = np.asarray(track.station_s, dtype=np.float64)
    lap = float(track.lap_length_m)
    dd = np.abs(((st - s) + 0.5 * lap) % lap - 0.5 * lap)
    sel = dd <= 0.5 * width + 2.0
    ytop = np.maximum(np.maximum(np.asarray(track.left_edge)[:, 1], np.asarray(track.right_edge)[:, 1]), np.asarray(track.center)[:, 1])
    road_y = float(ytop[sel].max()) if sel.any() else float(fr["c"][1])
    band_y = road_y + clr + 0.5 * BAND_D
    c2 = fr["c"][[0, 2]]
    pL, pR = c2 - ax * half[-1.0], c2 + ax * half[1.0]

    # circuits/austin.json pivots the (straight) Overture line about its west terminal so it crosses at the T1
    # crest: rebuild the line from that terminal along the declared yaw, keeping the Overture node spacing.
    n1, n2, n5 = _xz(ctx, GONDOLA_W_TERMINAL), _xz(ctx, GONDOLA_PYLON_W), _xz(ctx, GONDOLA_E_TERMINAL)
    dir0 = (n2 - n1) / max(1e-6, float(np.hypot(*(n2 - n1))))
    w0 = n1 + dir0 * GONDOLA_TERMINAL_SHIFT_M
    dir_w = ax if float(np.dot(ax, n5 - n1)) >= 0 else -ax
    p_w = w0 + dir_w * (float(np.hypot(*(n2 - n1))) - GONDOLA_TERMINAL_SHIFT_M)
    e_term = w0 + dir_w * (float(np.hypot(*(n5 - n1))) - GONDOLA_TERMINAL_SHIFT_M)
    off_line = float(abs(np.cross(np.r_[dir_w, 0.0], np.r_[c2 - w0, 0.0])[2]))
    # orient: the generic pier nearer the west pylon is the west one
    if float(np.hypot(*(pL - p_w))) > float(np.hypot(*(pR - p_w))):
        pL, pR = pR, pL
    # West terminal: the nearest spot along the line whose 18 x 12 m hall stays clear of the pit lane
    # (half width + 2 m) and the track (half width + 6 m).
    pit = np.asarray(track.pit_xyz, dtype=np.float64)[:, [0, 2]]
    pit_hw = 0.5 * float(getattr(track, "pit_width_m", 9.0))
    ctree = cKDTree(np.asarray(track.center, dtype=np.float64)[:, [0, 2]])
    hwm = np.maximum(np.asarray(track.half_width_l), np.asarray(track.half_width_r))
    side_w = np.array([-dir_w[1], dir_w[0]])

    def term_ok(c: np.ndarray) -> bool:
        pts = np.array([c + dir_w * a_ + side_w * b_ for a_ in (-9.0, 0.0, 9.0) for b_ in (-6.0, 0.0, 6.0)])
        if len(pit) and float(np.min(np.hypot(pit[:, None, 0] - pts[None, :, 0], pit[:, None, 1] - pts[None, :, 1]))) < pit_hw + 2.0:
            return False
        d, i = ctree.query(pts)
        return bool(np.all(d > hwm[i] + 6.0))

    w_term = w0
    for step in [0.0] + [v for k in range(1, 31) for v in (-2.0 * k, 2.0 * k)]:
        if term_ok(w0 + dir_w * step):
            w_term = w0 + dir_w * step
            break
    shift = w_term - w0
    steel, cabins, term = MeshBuf(), MeshBuf(), MeshBuf()
    grey = (0.86, 0.88, 0.90, 1)
    # supports: (xz, band centre y)
    gyw, gye = _ground(ctx, *w_term), _ground(ctx, *e_term)
    gpw = _ground(ctx, *p_w)
    sup = [(w_term, gyw + 8.6), (p_w, max(gpw + 17.0, 0.5 * (gyw + 8.6 + band_y))), (pL, band_y), (pR, band_y), (e_term, gye + 8.6)]
    path = []          # dense 3-D polyline of the band centre (for cabins)
    for (a, ya), (b, yb) in zip(sup[:-1], sup[1:]):
        span = float(np.hypot(*(b - a)))
        generic = (a is pL and b is pR) or (a is pR and b is pL)
        sag = 0.0 if generic else 0.012 * span
        m = max(2, int(span // 6.0))
        pts = []
        for k in range(m + 1):
            t = k / m
            xz = a + (b - a) * t
            pts.append(np.array([xz[0], ya + (yb - ya) * t - sag * 4.0 * t * (1.0 - t), xz[1]]))
        if not generic:   # the generic 3-box deck IS the band between the two piers
            for p, q in zip(pts[:-1], pts[1:]):
                _beam(steel, p, q, BAND_W, BAND_D, grey)
        path.extend(pts if not path else pts[1:])
    # pylon at the west node (the two piers next to the track come from environment._overhead)
    hh = sup[1][1] - 0.5 * BAND_D - (gpw - 0.3)
    steel.add_box(np.array([p_w[0], gpw - 0.3 + 0.5 * hh, p_w[1]]), 1.6, hh, 1.0, math.atan2(ax[0], ax[1]), color=(0.38, 0.40, 0.44, 1))
    # pylon heads: crossarm across the line + sheave beam under the band
    yaw_line = math.atan2(ax[0], ax[1])            # add_box local +Z along the line
    for xz, yb in sup[1:4]:
        y0 = yb - 0.5 * BAND_D
        steel.add_box(np.array([xz[0], y0 - 0.45, xz[1]]), 4.4, 0.6, 0.7, yaw_line, color=(0.38, 0.40, 0.44, 1))
        steel.add_box(np.array([xz[0], y0 - 0.12, xz[1]]), 0.5, 0.24, 6.0, yaw_line, color=(0.30, 0.32, 0.35, 1))
        for sgn in (-1.0, 1.0):
            perp = np.array([-ax[1], ax[0]]) * (2.0 * sgn)
            steel.add_box(np.array([xz[0] + perp[0], y0 - 1.6, xz[1] + perp[1]]), 0.18, 2.0, 0.18, yaw_line, color=(0.38, 0.40, 0.44, 1))
    # terminals: station hall on a plinth, roof overhang, bullwheel housing
    for xz, gy in ((w_term, gyw), (e_term, gye)):
        term.add_box(np.array([xz[0], gy - 0.3 + 4.1, xz[1]]), 12.0, 8.2, 18.0, yaw_line, color=(0.90, 0.91, 0.92, 1))
        term.add_box(np.array([xz[0], gy + 8.6 + 0.9, xz[1]]), 14.0, 0.6, 22.0, yaw_line, color=(0.80, 0.82, 0.84, 1))
        steel.add_box(np.array([xz[0], gy + 8.6, xz[1]]), 6.0, 0.8, 9.0, yaw_line, color=(0.30, 0.32, 0.35, 1))
    # cabins along the band, never over the asphalt envelope nor at supports or terminals
    P = np.asarray(path)
    seglen = np.hypot(P[1:, 0] - P[:-1, 0], P[1:, 2] - P[:-1, 2])
    cum = np.r_[0.0, np.cumsum(seglen)]
    tree = cKDTree(np.asarray(track.center, dtype=np.float64)[:, [0, 2]])
    hwmax = np.maximum(np.asarray(track.half_width_l), np.asarray(track.half_width_r))
    sup_xz = np.array([x for x, _ in sup])
    placed = skipped = 0
    for k, dcab in enumerate(np.arange(20.0, cum[-1] - 14.0, CABIN_PITCH_M)):
        j = int(np.clip(np.searchsorted(cum, dcab) - 1, 0, len(P) - 2))
        t = (dcab - cum[j]) / max(1e-6, seglen[j])
        p = P[j] + (P[j + 1] - P[j]) * t
        d_tr, i_tr = tree.query(p[[0, 2]])
        if d_tr < hwmax[i_tr] + 4.0 or float(np.min(np.hypot(*(sup_xz - p[[0, 2]]).T))) < 9.0:
            skipped += 1
            continue
        yaw_c = math.atan2(P[j + 1, 0] - P[j, 0], P[j + 1, 2] - P[j, 2])
        top = p[1] - 0.5 * BAND_D
        cabins.add_box(np.array([p[0], top - 0.9, p[2]]), 0.16, 1.8, 0.16, yaw_c, color=(0.30, 0.32, 0.35, 1))
        col = (0.80, 0.10, 0.12, 1) if k % 2 == 0 else (0.94, 0.94, 0.95, 1)
        cabins.add_box(np.array([p[0], top - 1.8 - 1.2, p[2]]), 1.9, 2.4, 2.3, yaw_c, color=col)
        cabins.add_box(np.array([p[0], top - 1.8 - 1.2, p[2]]), 1.96, 0.7, 2.36, yaw_c, color=(0.20, 0.26, 0.32, 1))
        placed += 1
    ctx.emit("Permanent_Austin_Landmark_Gondola_Steel", steel, "Steel")
    ctx.emit("Permanent_Austin_Landmark_Gondola_Cabins", cabins, _mat(ctx, "AustinGondolaCabin", _CABIN))
    ctx.emit("Permanent_Austin_Landmark_Gondola_Terminals", term, "Concrete")
    return {"gondola_s_m": round(s, 1), "gondola_terminal_shift_m": [round(float(v), 1) for v in shift], "gondola_crossing_off_line_m": round(off_line, 2), "gondola_band_clearance_m": round(band_y - 0.5 * BAND_D - road_y, 2),
            "gondola_line_m": round(float(cum[-1]), 1), "gondola_cabins": placed, "gondola_cabins_skipped": skipped,
            "gondola_piers_xz": [[round(float(v), 1) for v in pL], [round(float(v), 1) for v in pR]]}


# ---------------------------------------------------------------------------
# Blue track-limit lines at corner exits
# ---------------------------------------------------------------------------

def _limit_lines(ctx: Any) -> dict[str, Any]:
    track = ctx.track
    n = len(track.station_s)
    k = np.asarray(track.curvature, dtype=np.float64)
    from scipy.ndimage import gaussian_filter1d
    ks = gaussian_filter1d(k, 3.0, mode="wrap")
    st = np.asarray(track.station_s, dtype=np.float64)
    ds = float(track.lap_length_m) / n
    buf = MeshBuf()
    corners = []
    # apexes: local maxima of |curvature| above 1/90 m
    a = np.abs(ks)
    for i in range(n):
        if a[i] > 1.0 / 90.0 and a[i] >= a[(i - 1) % n] and a[i] >= a[(i + 1) % n]:
            if not corners or (i - corners[-1]) % n > int(40.0 / ds):
                corners.append(i)
    runs = 0
    for i in corners:
        sd = -1.0 if ks[i] > 0 else 1.0           # outside of the corner (right turn -> left side)
        i0 = (i + int(10.0 / ds)) % n
        i1 = (i + int(70.0 / ds)) % n
        idx = [(i0 + j) % n for j in range((i1 - i0) % n + 1)]
        edge = np.asarray(track.left_edge if sd < 0 else track.right_edge, dtype=np.float64)[idx]
        rv = np.asarray(track.right_vec, dtype=np.float64)[idx]
        nm = np.asarray(track.normal, dtype=np.float64)[idx]
        # apron slopes 3 cm over 7.5 m; the line sits 2.5 cm above it
        p_in = edge + rv * (sd * LIMIT_OFF_M) + np.array([0.0, 0.025 - 0.03 * LIMIT_OFF_M / 7.5, 0.0])
        p_out = p_in + rv * (sd * LIMIT_W)
        srun = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(edge[:, [0, 2]], axis=0).T))])
        if sd > 0:
            buf.add_ribbon(p_in, p_out, srun, v_scale=0.25, closed=False)
        else:
            buf.add_ribbon(p_out, p_in, srun, v_scale=0.25, closed=False)
        runs += 1
    if runs:
        name = "AustinLimitBlue"
        if name not in ctx.glb.materials:
            ctx.glb.mat(name, color=(0.025, 0.09, 0.55), rough=0.55)
        ctx.emit("Permanent_Track_Markings_AustinLimitLines", buf, name)
    return {"limit_line_runs": runs}


# ---------------------------------------------------------------------------
# 2026 resurfaced asphalt: follow the road crown
# ---------------------------------------------------------------------------

_CROWN_U = (-1.0, -0.5, 0.0, 0.5, 1.0)          # environment._surface asphalt strips
_CROWN_H = (0.0, 0.018, 0.025, 0.018, 0.0)


def _resurfaced(ctx: Any) -> dict[str, Any]:
    """The generic resurfaced ribbon is flat at +12 mm while the asphalt crown peaks at +25 mm, so the old surface
    showed through the middle two thirds of the width (AUS-11 renders). Rebuild it as the same 4 crowned strips + 12 mm."""
    track = ctx.track
    buf = ctx.bufs.get("Permanent_Track_Asphalt_Resurfaced")
    mask = np.asarray(getattr(track, "resurfaced", []), dtype=bool)
    if buf is None or not mask.any():
        return {"resurfaced_spans": 0}
    for arr in (buf.pos, buf.norm, buf.uv, buf.idx, buf.col):
        arr.clear()
    buf.vcount = 0
    n = len(mask)
    spans = []
    i = 0
    while i < n:
        if mask[i]:
            j = i
            while j + 1 < n and mask[j + 1]:
                j += 1
            if j - i + 1 >= 3:
                spans.append((i, j))
            i = j + 1
        else:
            i += 1
    le = np.asarray(track.left_edge, dtype=np.float64)
    re = np.asarray(track.right_edge, dtype=np.float64)
    nm = np.asarray(track.normal, dtype=np.float64)
    s = np.asarray(track.station_s, dtype=np.float64)
    for a, b in spans:
        sl = slice(a, b + 1)
        for k in range(4):
            u0, u1 = _CROWN_U[k], _CROWN_U[k + 1]
            t0, t1 = 0.5 * (u0 + 1.0), 0.5 * (u1 + 1.0)
            p_l = le[sl] * (1.0 - t0) + re[sl] * t0 + nm[sl] * (_CROWN_H[k] + 0.012)
            p_r = le[sl] * (1.0 - t1) + re[sl] * t1 + nm[sl] * (_CROWN_H[k + 1] + 0.012)
            buf.add_ribbon(p_l, p_r, s[sl], u_span=(t0, t1), v_scale=0.14, closed=False)
    return {"resurfaced_spans": len(spans), "resurfaced_m": round(float(sum((b - a) for a, b in spans) * float(track.lap_length_m) / n), 1)}


def build(ctx: Any) -> None:
    stats: dict[str, Any] = {}
    s_start = ctx.builder.start_line_s
    stats.update(_grid(ctx, s_start))
    stats.update(_gantry(ctx, s_start))
    stats.update(_veil(ctx))
    stats.update(_gondola(ctx))
    stats.update(_limit_lines(ctx))
    stats.update(_resurfaced(ctx))
    ctx.state["austin"] = stats
    if ctx.provenance is not None and hasattr(ctx.provenance, "add"):
        try:
            ctx.provenance.add("venue", "venues/austin.py: start line (OSM node 7909207460) %.1f m after the control line, 22 grid boxes, "
                                        "start gantry; observation-tower veil; 2026 gondola line (Overture b91b0685); blue limit lines; "
                                        "crowned 2026 resurfaced patches"
                               % s_start)
        except Exception:  # noqa: BLE001 - provenance is informational
            pass
