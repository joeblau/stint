"""Shanghai International Circuit bespoke venue pieces (W2-shanghai).

The generic generators place the starting grid and the start gantry behind the control line
(markings.first_slot_m >= 0). At Shanghai the double start stripe lies 172.5 m past the
replay origin. The final timing stripe lies 190 m before the start, per the 2026 race distance.
The 22 boxes run back towards the replay origin. circuits/shanghai.json therefore sets markings.grid_slots = 0 (the
generic generator keeps only the control-line strip and its gantry) and this module adds:

  * 22 grid boxes (same three-box form and Permanent_Track_StartGrid buffer as environment.py), pole
    on the left, 8 m pitch, the pole box START_POLE_BEHIND_M behind the start line;
  * the painted start line across the track;
  * a start-light gantry over the start line (Temporary_Track_StartGantry / Temporary_Track_StartLights
    buffers), right leg outside the pit lane, left leg in front of the grandstand wall. It replaces the
    generic gantry at the control line, which has no light gantry at Shanghai.

Positions are metres from the replay origin along the built lap (circuits/shanghai.ref.geojson frame).
The start line was measured on Esri World Imagery z18 (double white line, ref s = 172.6 m) and the
grid pitch on the painted slot brackets. The 2026 Chinese Grand Prix FIA final starting grid,
document 71, places pole on the left. Generic forms only, no lettering.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np

from ..environment import MeshBuf

START_LINE_S_M = 172.5          # start line, metres after the replay origin
START_POLE_BEHIND_M = 8.0       # pole box centre behind the start line
GRID_SLOTS = 22
GRID_PITCH_M = 8.0
POLE_SIDE = -1.0                # +1 right (pit side), -1 left
GANTRY_SETBACK_M = 2.0          # left leg inner face from the left edge


def _frame(track: Any, s: float) -> dict[str, Any]:
    st = np.asarray(track.station_s, dtype=np.float64)
    n = len(st)
    lap = float(track.lap_length_m)
    s = s % lap
    i = int(np.searchsorted(st, s, side="right") - 1) % n
    j = (i + 1) % n
    seg = (st[j] - st[i]) if j else (lap - st[i])
    f = 0.0 if seg <= 1e-9 else float(np.clip((s - st[i]) / seg, 0.0, 1.0))

    def L(a: np.ndarray) -> np.ndarray:
        return np.asarray(a[i], dtype=np.float64) * (1.0 - f) + np.asarray(a[j], dtype=np.float64) * f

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


def _grid(ctx: Any) -> dict[str, Any]:
    track = ctx.track
    grid = ctx.bufs.get("Permanent_Track_StartGrid")
    if grid is None:
        return {"grid": "no Permanent_Track_StartGrid buffer"}
    for k in range(GRID_SLOTS):
        fr = _frame(track, START_LINE_S_M - START_POLE_BEHIND_M - k * GRID_PITCH_M)
        side = POLE_SIDE if k % 2 == 0 else -POLE_SIDE
        hw = fr["hw_r"] if side > 0 else fr["hw_l"]
        lat = side * max(0.8, min(2.2, hw - 1.4))
        gc = fr["c"] + fr["rv"] * lat
        gc[1] = _y_at(fr, lat)
        gc = gc + fr["nm"] * 0.022
        yaw = math.atan2(fr["t"][0], fr["t"][2])
        grid.add_box(gc + fr["t"] * 2.1, 2.3, 0.015, 0.22, yaw)
        grid.add_box(gc - fr["rv"] * 1.05, 0.16, 0.015, 4.2, yaw)
        grid.add_box(gc + fr["rv"] * 1.05, 0.16, 0.015, 4.2, yaw)
    # painted start line (two thin strips across the track)
    fr = _frame(track, START_LINE_S_M)
    yaw0 = math.atan2(fr["t"][0], fr["t"][2])
    mid = 0.5 * (fr["le"] + fr["re"])
    width = fr["hw_l"] + fr["hw_r"]
    for d in (-0.35, 0.35):
        grid.add_box(mid + fr["t"] * d + fr["nm"] * 0.024, width, 0.015, 0.3, yaw0)
    return {"grid_slots": GRID_SLOTS, "start_line_s_m": START_LINE_S_M}


def _gantry(ctx: Any) -> dict[str, Any]:
    track = ctx.track
    gantry = ctx.bufs.get("Temporary_Track_StartGantry")
    lights = ctx.bufs.get("Temporary_Track_StartLights")
    if gantry is None or lights is None:
        return {"gantry": "no gantry buffers"}
    # The control line (finish/timing) has no light gantry at Shanghai: the generic gantry that
    # environment._grid_and_gantry puts at station 0 is replaced by the one over the start line.
    # Only these two buffers are reset; the control-line strip in Permanent_Track_StartGrid stays.
    for buf in (gantry, lights):
        for arr in (buf.pos, buf.norm, buf.uv, buf.idx, buf.col):
            arr.clear()
        buf.vcount = 0
    fr = _frame(track, START_LINE_S_M)
    yaw0 = math.atan2(fr["t"][0], fr["t"][2])
    r0 = fr["rv"]
    le, re = fr["le"], fr["re"]
    leg_l = le - r0 * (GANTRY_SETBACK_M + 0.45)
    # right leg: beyond the pit lane (the gantry spans track, pit wall and pit lane)
    pit = np.asarray(track.pit_xyz, dtype=np.float64)
    pit_hw = 0.5 * float(getattr(track, "pit_width_m", 10.4))
    leg_r = re + r0 * (GANTRY_SETBACK_M + 0.45)
    if len(pit) > 3:
        for _ in range(120):
            d = float(np.min(np.hypot(pit[:, 0] - leg_r[0], pit[:, 2] - leg_r[2])))
            if d > pit_hw + 1.8:
                break
            leg_r = leg_r + r0 * 0.5
    ybar = 0.5 * (float(le[1]) + float(re[1]))
    top = ybar + 8.4
    for leg, yb in ((leg_l, float(le[1])), (leg_r, float(re[1]))):
        h = top - yb + 0.3
        gantry.add_box(np.array([leg[0], yb - 0.3 + 0.5 * h, leg[2]]), 0.9, h, 0.9, yaw0, color=(0.24, 0.26, 0.30, 1))
    span = float(np.hypot(leg_r[0] - leg_l[0], leg_r[2] - leg_l[2]))
    bc = 0.5 * (leg_l + leg_r)
    gantry.add_box(np.array([bc[0], ybar + 7.6, bc[2]]), span + 1.2, 1.5, 1.6, yaw0, color=(0.18, 0.20, 0.24, 1))
    mid = 0.5 * (le + re)
    for p_i in range(-2, 3):
        lc = mid + r0 * (p_i * 1.45)
        lights.add_box(np.array([lc[0], ybar + 6.45, lc[2]]), 0.72, 0.95, 0.38, yaw0, color=(0.95, 0.12, 0.10, 1))
    return {"start_gantry_span_m": round(span, 2)}


# ---------------------------------------------------------------------------
# Grandstand A wings, support towers and main roof (OSM building:part of grandstand A, way 107371135)
# ---------------------------------------------------------------------------
# Round towers under the wing ends: (lon, lat, radius m, height m). North = pit side lift towers,
# south = stair towers behind the main stand.
WING_TOWERS = [
    (121.2188375, 31.3373373, 15.5, 29.75),
    (121.2225287, 31.3380697, 15.5, 29.75),
    (121.2190334, 31.3364295, 6.0, 29.75),
    (121.2227129, 31.3371583, 6.0, 29.75),
]
# Main stand roof (shallow skillion, 35 m at the front edge): track-side edge then back edge.
# Final verification 2026-12-14: with the back edge at the 29.75 m Overture part height the cinema stand
# frames that bake-cinema adds over the 16-tier stand (Detail_Shanghai, up to 33.4 m) pierced the roof
# between 59 % and 81 % of its depth (1468 vertices, up to 2.34 m above it; visible from every aerial view).
# The back edge is raised to 34 m so they stay >= 0.6 m under it; the roof now falls about 1 m front to back.
MAIN_ROOF_FRONT = [(121.2225054, 31.3375421), (121.219131, 31.3368742)]
MAIN_ROOF_BACK = [(121.2226297, 31.337084), (121.2192553, 31.3364161)]
MAIN_ROOF_Y = (35.0, 34.0)

# Leaf canopies of the T14 stands (OSM building:part of the two stands at the T14 hairpin):
# (leaf centre lon, lat, mast lon, lat, semi-axis a, b m, major axis angle rad (local xz), leaf height, mast tip height)
LEAVES = [
    (121.2253547, 31.3375294, 121.2253097, 31.3374827, 16.6, 14.3, -0.5382, 19.0, 29.0),
    (121.2254915, 31.337359, 121.2254452, 31.3373126, 16.6, 14.3, -0.5382, 23.5, 33.0),
    (121.2256619, 31.3371777, 121.2256102, 31.3371311, 16.6, 14.3, -0.5397, 19.0, 29.0),
    (121.2257973, 31.3370059, 121.2257483, 31.3369621, 16.6, 14.3, -0.5375, 23.5, 33.0),
    (121.2259582, 31.3368284, 121.2259106, 31.3367845, 16.6, 14.3, -0.5382, 19.0, 29.0),
    (121.226095, 31.3366611, 121.2260406, 31.3366162, 16.6, 14.3, -0.5397, 23.5, 33.0),
    (121.2262506, 31.3364836, 121.2261982, 31.3364386, 16.6, 14.3, -0.5375, 19.0, 29.0),
    (121.226382, 31.3363152, 121.226337, 31.3362654, 16.6, 14.3, -0.5382, 23.5, 33.0),
    (121.2265483, 31.3361319, 121.2264973, 31.3360892, 16.6, 14.3, -0.5382, 19.0, 29.0),
    (121.2266864, 31.3359601, 121.2266327, 31.3359117, 16.6, 14.3, -0.5382, 23.5, 33.0),
    (121.226846, 31.3357768, 121.2267957, 31.3357353, 16.6, 14.3, -0.5382, 19.0, 29.0),
    (121.2269842, 31.3356107, 121.2269271, 31.3355658, 16.6, 14.3, -0.5389, 23.5, 33.0),
    (121.2271438, 31.335432, 121.2270921, 31.3353809, 16.6, 14.3, -0.5389, 19.0, 29.0),
    (121.2264692, 31.3382132, 121.2265664, 31.338245, 16.6, 14.3, -0.5389, 19.0, 29.0),
    (121.2265926, 31.3380368, 121.2266924, 31.3380732, 16.6, 14.3, -0.5389, 23.5, 33.0),
    (121.2267441, 31.3378501, 121.2268413, 31.3378888, 16.6, 14.3, -0.5397, 19.0, 29.0),
    (121.2268769, 31.3376726, 121.2269714, 31.3377072, 16.6, 14.3, -0.5375, 23.5, 33.0),
    (121.2270244, 31.3374859, 121.2271169, 31.3375262, 16.6, 14.3, -0.5382, 19.0, 29.0),
    (121.2271505, 31.3373072, 121.227251, 31.3373464, 16.6, 14.3, -0.5375, 23.5, 33.0),
    (121.2273114, 31.3371205, 121.2274032, 31.337162, 16.6, 14.3, -0.5382, 19.0, 29.0),
    (121.2274348, 31.3369452, 121.2275326, 31.336985, 16.6, 14.3, -0.5375, 23.5, 33.0),
    (121.2275877, 31.3367654, 121.2276828, 31.3367989, 16.6, 14.3, -0.5375, 19.0, 29.0),
    (121.2277151, 31.3365878, 121.2278136, 31.3366265, 16.6, 14.3, -0.5375, 23.5, 33.0),
    (121.227872, 31.3364011, 121.2279618, 31.3364398, 16.6, 14.3, -0.5375, 19.0, 29.0),
    (121.227994, 31.336227, 121.2280939, 31.3362634, 16.6, 14.3, -0.5382, 23.5, 33.0),
    (121.228155, 31.3360403, 121.2282441, 31.3360755, 16.6, 14.3, -0.5375, 19.0, 29.0),
]
TRACK_CLEAR_M = 1.0     # every bespoke roof/leaf vertex stays this far outside the asphalt edge


class _Clear:
    """Lateral clearance of xz points from the asphalt (nearest station, signed half widths)."""

    def __init__(self, track: Any):
        from scipy.spatial import cKDTree
        self.xz = np.asarray(track.center, dtype=np.float64)[:, [0, 2]]
        self.rv = np.asarray(track.right_vec, dtype=np.float64)[:, [0, 2]]
        self.hl = np.asarray(track.half_width_l, dtype=np.float64)
        self.hr = np.asarray(track.half_width_r, dtype=np.float64)
        self.tree = cKDTree(self.xz)

    def margin(self, p: np.ndarray) -> float:
        _, j = self.tree.query(p)
        lat = float(np.dot(p - self.xz[j], self.rv[j]))
        return (-lat - self.hl[j]) if lat < 0 else (lat - self.hr[j])


def _ground(ctx: Any, x: float, z: float) -> float:
    if ctx.terrain_y is not None:
        return float(np.asarray(ctx.terrain_y(np.array([x]), np.array([z]))).ravel()[0])
    return float(ctx.elev.sample(np.array([x]), np.array([z]))[0])


def _xz(ctx: Any, lon: float, lat: float) -> np.ndarray:
    x, z = ctx.frame.lonlat_to_xz(float(lon), float(lat))
    return np.array([float(x), float(z)])


def _quad2(buf: Any, a, b, c, d, col) -> None:
    """Two-sided quad."""
    buf.add_quad(a, b, c, d, color=col)
    buf.add_quad(d, c, b, a, color=col)


def _wings(ctx: Any) -> dict[str, Any]:
    track = ctx.track
    glass = MeshBuf()
    steel = MeshBuf()
    roof = MeshBuf()
    built = 0
    for o in getattr(track, "overpasses", None) or []:
        if o.get("kind") != "grandstand_wing" or o.get("confirmed") is False:
            continue
        s = float(o["s"])
        clr = float(o.get("clearance_m") or 24.5)
        depth = float(o.get("deck_depth_m") or 10.5)
        width = float(o.get("width_m") or 31.5)
        span = float(o.get("span_m") or 115.0)
        fr = _frame(track, s)
        ax = fr["rv"][[0, 2]]
        ax = ax / max(1e-9, float(np.hypot(*ax)))
        along = np.array([ax[1], -ax[0]])
        # road top under the footprint (as environment._overhead)
        st = np.asarray(track.station_s, dtype=np.float64)
        lap = float(track.lap_length_m)
        d = np.abs(((st - s) + 0.5 * lap) % lap - 0.5 * lap)
        sel = d <= 0.5 * width + 2.0
        ytop = np.maximum(np.asarray(track.left_edge)[:, 1], np.asarray(track.right_edge)[:, 1])
        road_y = float(np.max(np.maximum(ytop[sel], np.asarray(track.center)[sel, 1]))) if sel.any() else float(fr["c"][1])
        under = road_y + clr
        top = under + depth
        full = span + 24.0
        mid = fr["c"][[0, 2]]
        h0 = 0.5 * full - 1.7         # inside the generic end walls
        slab = min(0.45, 0.35 * depth)

        def P(lat_: float, al: float, y: float) -> np.ndarray:
            q = mid + ax * lat_ + along * al
            return np.array([q[0], y, q[1]])

        gcol = (0.30, 0.42, 0.50, 1)
        for sg_ in (-1.0, 1.0):
            al = sg_ * (0.5 * width + 0.06)
            _quad2(glass, P(-h0, al, under + 0.05), P(h0, al, under + 0.05), P(h0, al, top - slab), P(-h0, al, top - slab), gcol)
            # floor bands and mullions
            for yb in (under + 0.35, under + 0.5 * (top - under), top - slab - 0.35):
                c = P(0.0, sg_ * (0.5 * width + 0.25), yb)
                steel.add_box(c, 2 * h0, 0.55, 0.4, math.atan2(along[0], along[1]), color=(0.80, 0.82, 0.85, 1))
            nm = int(2 * h0 // 4.6)
            for k in range(nm + 1):
                lat_ = -h0 + k * (2 * h0 / max(1, nm))
                c = P(lat_, sg_ * (0.5 * width + 0.22), 0.5 * (under + top - slab))
                steel.add_box(c, 0.28, top - slab - under, 0.36, math.atan2(along[0], along[1]), color=(0.78, 0.80, 0.83, 1))
        # soffit (closed underside)
        scol = (0.86, 0.87, 0.88, 1)
        _quad2(roof, P(-h0, -0.5 * width, under + 0.04), P(-h0, 0.5 * width, under + 0.04), P(h0, 0.5 * width, under + 0.04), P(h0, -0.5 * width, under + 0.04), scol)
        # barrel roof: 10 strips across the deck width, rise 1.8 m
        nb = 10
        us = np.linspace(-0.5 * width - 0.6, 0.5 * width + 0.6, nb + 1)
        ys = top + 0.15 + 1.8 * (1.0 - (us / (0.5 * width + 0.6)) ** 2)
        rcol = (0.93, 0.94, 0.95, 1)
        for k in range(nb):
            _quad2(roof, P(-h0 - 1.2, us[k], ys[k]), P(h0 + 1.2, us[k], ys[k]), P(h0 + 1.2, us[k + 1], ys[k + 1]), P(-h0 - 1.2, us[k + 1], ys[k + 1]), rcol)
        built += 1
    for lon, lat, r, h in WING_TOWERS:
        c = _xz(ctx, lon, lat)
        gy = _ground(ctx, c[0], c[1]) - 0.3
        segs = 24 if r > 10 else 16
        glass.add_cylinder(np.array([c[0], gy, c[1]]), np.array([c[0], gy + 0.3 + h, c[1]]), r, r, segs, color=(0.30, 0.42, 0.50, 1))
        for yb in np.arange(gy + 4.0, gy + h, 4.0):
            steel.add_cylinder(np.array([c[0], yb, c[1]]), np.array([c[0], yb + 0.45, c[1]]), r + 0.12, r + 0.12, segs, color=(0.80, 0.82, 0.85, 1))
        # roof cap (fan)
        ang = np.linspace(0, 2 * math.pi, segs + 1)
        yt = gy + 0.3 + h
        for k in range(segs):
            a = np.array([c[0] + r * math.cos(ang[k]), yt, c[1] + r * math.sin(ang[k])])
            b = np.array([c[0] + r * math.cos(ang[k + 1]), yt, c[1] + r * math.sin(ang[k + 1])])
            ctr = np.array([c[0], yt, c[1]])
            roof.add_quad(ctr, b, a, ctr, color=(0.86, 0.87, 0.88, 1))
    out = {}
    if not glass.empty():
        ctx.emit("Permanent_Shanghai_Overpass_Glass", glass, "GlassDark")
    if not steel.empty():
        ctx.emit("Permanent_Shanghai_Overpass_Steel", steel, "Steel")
    if not roof.empty():
        ctx.emit("Permanent_Shanghai_Overpass_Roof", roof, "StadiumRoof")
    out["wings_dressed"] = built
    out["wing_towers"] = len(WING_TOWERS)
    return out


def _main_roof(ctx: Any, clear: _Clear) -> dict[str, Any]:
    roof = MeshBuf()
    steel = MeshBuf()
    f0, f1 = (_xz(ctx, *p) for p in MAIN_ROOF_FRONT)
    b0, b1 = (_xz(ctx, *p) for p in MAIN_ROOF_BACK)
    n = 24
    gref = _ground(ctx, *(0.25 * (f0 + f1 + b0 + b1)))
    yf, yb = gref + MAIN_ROOF_Y[0], gref + MAIN_ROOF_Y[1]
    rcol = (0.93, 0.94, 0.95, 1)
    th = 1.1
    for k in range(n):
        t0, t1 = k / n, (k + 1) / n
        F0, F1 = f0 + (f1 - f0) * t0, f0 + (f1 - f0) * t1
        B0, B1 = b0 + (b1 - b0) * t0, b0 + (b1 - b0) * t1
        for p in (F0, F1):
            if clear.margin(p) < TRACK_CLEAR_M:
                raise ValueError("main roof front edge over the track")
        a, b, c, d = (np.array([F0[0], yf, F0[1]]), np.array([F1[0], yf, F1[1]]), np.array([B1[0], yb, B1[1]]), np.array([B0[0], yb, B0[1]]))
        roof.add_quad(a, b, c, d, color=rcol)
        dn = np.array([0, -th, 0])
        roof.add_quad(d + dn, c + dn, b + dn, a + dn, color=(0.80, 0.81, 0.83, 1))
        roof.add_quad(b + dn, a + dn, a, b, color=(0.86, 0.87, 0.88, 1))  # front fascia
    # columns along the back edge
    for k in range(0, n + 1, 3):
        B = b0 + (b1 - b0) * (k / n)
        q = B + (f0 - b0) / max(1e-6, float(np.hypot(*(f0 - b0)))) * 1.5
        gy = _ground(ctx, q[0], q[1]) - 0.3
        steel.add_cylinder(np.array([q[0], gy, q[1]]), np.array([q[0], yb - th, q[1]]), 0.7, 0.55, 10, color=(0.78, 0.80, 0.83, 1))
    ctx.emit("Permanent_Shanghai_Grandstand_Roof", roof, "StadiumRoof")
    ctx.emit("Permanent_Shanghai_Grandstand_RoofSteel", steel, "Steel")
    return {"main_roof_m": round(float(np.hypot(*(f1 - f0))), 1)}


def _leaves(ctx: Any, clear: _Clear) -> dict[str, Any]:
    leaf = MeshBuf()
    mast = MeshBuf()
    pulled = 0
    nr, na = 4, 28
    lcol = (0.95, 0.95, 0.94, 1)
    for lon, lat, mlon, mlat, a, b, ang, h, htip in LEAVES:
        c = _xz(ctx, lon, lat)
        m = _xz(ctx, mlon, mlat)
        gy = _ground(ctx, m[0], m[1])
        yl = gy + h
        ca, sa = math.cos(ang), math.sin(ang)
        rings = []
        for i in range(1, nr + 1):
            rr = i / nr
            ring = []
            for k in range(na):
                th = 2 * math.pi * k / na
                u, v = a * rr * math.cos(th), b * rr * math.sin(th)
                p = c + np.array([u * ca - v * sa, u * sa + v * ca])
                # keep the leaf off the asphalt: pull the vertex toward the centre
                for _ in range(20):
                    if clear.margin(p) >= TRACK_CLEAR_M:
                        break
                    p = c + (p - c) * 0.9
                    pulled += 1
                ring.append(np.array([p[0], yl + 1.3 * rr * rr, p[1]]))
            rings.append(ring)
        ctr = np.array([c[0], yl, c[1]])
        for k in range(na):
            k1 = (k + 1) % na
            _quad2(leaf, ctr, rings[0][k1], rings[0][k], ctr, lcol)
            for i in range(nr - 1):
                _quad2(leaf, rings[i][k], rings[i][k1], rings[i + 1][k1], rings[i + 1][k], lcol)
        # mast, finial, three stays to the leaf rim
        gm = gy - 0.3
        top = gy + htip - 2.0
        mast.add_cylinder(np.array([m[0], gm, m[1]]), np.array([m[0], top, m[1]]), 0.55, 0.4, 10, color=(0.82, 0.84, 0.86, 1))
        mast.add_cylinder(np.array([m[0], top, m[1]]), np.array([m[0], top + 2.0, m[1]]), 0.9, 0.06, 10, color=(0.90, 0.91, 0.92, 1))
        for k in (0, na // 3, 2 * na // 3):
            mast.add_cylinder(np.array([m[0], top - 0.5, m[1]]), rings[-1][(k + na // 6) % na], 0.06, 0.06, 4, color=(0.70, 0.72, 0.75, 1))
    ctx.emit("Permanent_Shanghai_Grandstand_Leaves", leaf, "StadiumRoof")
    ctx.emit("Permanent_Shanghai_Grandstand_Masts", mast, "Steel")
    return {"leaves": len(LEAVES), "leaf_vertices_pulled": pulled}


# T14 exit stand (Overture grandstand footprint 6faf559d, under the south-west leaf row LEAVES[0:13]).
# circuits/shanghai.json builds it along the track (s 4877 -> 5082 m, left, setback 22.3 m, 9 tiers), which
# covers the row only from 10 m to 226 m along its axis (leaf 0 = 0 m, leaf 12 = 288 m). The real stand runs
# straight on past the T14 hairpin under the last three leaves, where track-relative modules cannot follow,
# so in-game three leaf canopies stood over bare ground (final verification 2026-12-14, s 4800 aerial).
# Both ends are added here as straight stands on the leaf-row axis, flush with the explicit modules' front
# row (16.1 m from the row axis toward the track, measured on the built Temporary_Spectators), same tiers,
# no roof (the leaves are the roof). Checked clear of the asphalt, the T14 run-off, barriers and water.
K_ROW = slice(0, 13)
K_ENDS_ALONG_M = ((226.0, 292.0), (-15.0, 8.0))
K_FRONT_FROM_AXIS_M = 16.1
K_TIERS = 9
K_MIN_TRACK_CLEAR_M = 6.0


def _k_stand_ends(ctx: Any, clear: _Clear) -> dict[str, Any]:
    if getattr(ctx, "builder", None) is None:
        return {"k_stand_ends": "no builder"}
    row = np.array([_xz(ctx, r[0], r[1]) for r in LEAVES[K_ROW]])
    u = row[-1] - row[0]
    u = u / max(1e-9, float(np.hypot(*u)))
    w = np.array([-u[1], u[0]])
    mid = row.mean(axis=0)
    _, j = clear.tree.query(mid)
    if float(np.dot(mid - clear.xz[j], w)) < 0.0:
        w = -w                                   # w points away from the track
    d = np.array([w[1], -w[0]])
    built, skipped = 0, 0
    # environment._VenueBuilder initialises _stand_count only in _grandstands(), which runs after the venue
    # module, so ctx.add_stand() raises AttributeError from build() (blocker reported for environment.py).
    if not hasattr(ctx.builder, "_stand_count"):
        ctx.builder._stand_count = 0
    for a0, a1 in K_ENDS_ALONG_M:
        L = a1 - a0
        F = row[0] + u * (0.5 * (a0 + a1)) - w * K_FRONT_FROM_AXIS_M
        front = [F - w * 1.1 + d * (t * L) for t in (-0.5, -0.25, 0.0, 0.25, 0.5)]
        if min(clear.margin(p) for p in front) < K_MIN_TRACK_CLEAR_M:
            skipped += 1
            continue
        gy = min(_ground(ctx, p[0], p[1]) for p in front)
        ctx.add_stand(F, w, L, K_TIERS, ground_y=gy, roof=False)
        built += 1
    return {"k_stand_ends": built, "k_stand_ends_skipped": skipped}


def build(ctx: Any) -> None:
    stats: dict[str, Any] = {}
    clear = _Clear(ctx.track)
    stats.update(_grid(ctx))
    stats.update(_gantry(ctx))
    stats.update(_wings(ctx))
    stats.update(_main_roof(ctx, clear))
    stats.update(_leaves(ctx, clear))
    stats.update(_k_stand_ends(ctx, clear))
    ctx.state["shanghai"] = stats
    if ctx.provenance is not None and hasattr(ctx.provenance, "add"):
        try:
            ctx.provenance.add("venue", "venues/shanghai.py: start line 172.5 m after the replay origin, 22 grid boxes, start gantry, "
                                        "grandstand A wings/towers/roof and T14 leaf canopies from OSM building:part, "
                                        "T14 exit stand ends under the south-west leaf row")
        except Exception:  # noqa: BLE001 - provenance is informational
            pass
