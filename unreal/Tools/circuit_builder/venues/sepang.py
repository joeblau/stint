"""Sepang bespoke venue structures (W2-sepang, 2026-12-14).

Generic architectural forms only: no logos, lettering, brand names or signage.

    Permanent_Sepang_Landmark_ParasolRoof    white membrane "parasol" roof modules over both seating decks of the
                                             double-sided Main Grandstand (between the main and the back straight).
                                             Each 20 m module is a twisted (hypar) membrane; alternate modules twist
                                             the other way so the front edge reads as the zig-zag seen from the air.
    Permanent_Sepang_Landmark_ParasolMasts   steel masts behind each deck and the tie rods to the membrane corners.
    Permanent_Sepang_Landmark_StandC_Seats   stepped seating of the long curved covered stand outside T9-T11
                                             (Overture footprint cb1d86b9, class roof), facing the track.
    Permanent_Sepang_Landmark_StandC_Frame   its concrete rakers / back wall.
    Permanent_Sepang_Landmark_StandC_Roof    its white cantilever roof (following the curved footprint) with ribs.

The two seating decks of the Main Grandstand themselves come from the generic explicit grandstands[] in
circuits/sepang.json (roof false, same ranges/setback/tiers as MAIN_STANDS below), so bake-cinema.py and
StintLook.cpp still find Temporary_Grandstands / Temporary_Spectators. This module claims the Main Grandstand
and the stand C footprints so the generic building generator does not extrude them as boxes.
Mesh names contain 'Landmark' so Film/Season/bake.py moves each touching cluster rigidly. Nothing is random.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np
import shapely.geometry as sgeom

from ..environment import MeshBuf

MAIN_GS_ID = "6e7398e6-5693-42d3-b2ff-d5e4ec8b7dd2"   # Overture "Main Grandstand" (653 x 118 m, double-sided)
STAND_C_ID = "cb1d86b9-8afb-4aad-8898-a53be572696c"   # Overture class roof: the curved covered stand at T9-T11

# Must match grandstands[] in circuits/sepang.json: (from ll, to ll, side, setback_m, tiers)
MAIN_STANDS = (
    ((101.740574, 2.7609156), (101.7354824, 2.76053), "left", 4.0, 14),    # main straight (south side)
    ((101.7358397, 2.7593338), (101.7407961, 2.7602325), "left", 4.0, 14),  # back straight (north side)
)
TIER_D, TIER_H, ROW0_H = 2.1, 1.45, 1.4          # environment._stand geometry
MODULE_M = 20.0
WHITE = (0.96, 0.96, 0.97, 1)
STEEL = (0.84, 0.86, 0.88, 1)
CONC = (0.62, 0.63, 0.64, 1)


def claim_building(ctx: Any, poly: sgeom.Polygon, row: dict) -> bool:
    bid = str(row.get("id") or "")
    if bid == MAIN_GS_ID:
        ctx.state["sepang_main_gs"] = poly
        return True
    if bid == STAND_C_ID:
        ctx.state["sepang_stand_c"] = poly
        return True
    return False


def _ground(ctx: Any, x: np.ndarray, z: np.ndarray) -> np.ndarray:
    x = np.atleast_1d(np.asarray(x, dtype=np.float64))
    z = np.atleast_1d(np.asarray(z, dtype=np.float64))
    ys = [np.asarray(ctx.elev.sample(x, z), dtype=np.float64).reshape(-1)]
    if ctx.terrain_y is not None:
        ys.append(np.asarray(ctx.terrain_y(x, z), dtype=np.float64).reshape(-1))
    return np.minimum.reduce(ys) if len(ys) > 1 else ys[0]


def _station(ctx: Any, ll: tuple[float, float]) -> int:
    x, z = ctx.frame.lonlat_to_xz(np.array([ll[0]]), np.array([ll[1]]))
    c = np.asarray(ctx.track.center, dtype=np.float64)[:, [0, 2]]
    return int(np.argmin(np.hypot(c[:, 0] - float(np.asarray(x).reshape(-1)[0]), c[:, 1] - float(np.asarray(z).reshape(-1)[0]))))


def _quad2(buf: MeshBuf, a, b, c, d, color) -> None:
    """Both windings (membranes are seen from above and below)."""
    buf.add_quad(a, b, c, d, color=color)
    buf.add_quad(a, d, c, b, color=color)


def _parasols(ctx: Any, roof: MeshBuf, masts: MeshBuf, stats: dict) -> None:
    T = ctx.track
    C = np.asarray(T.center, dtype=np.float64)
    RV = np.asarray(T.right_vec, dtype=np.float64)
    LE = np.asarray(T.left_edge, dtype=np.float64)
    RE = np.asarray(T.right_edge, dtype=np.float64)
    n = len(C)
    for si, (fll, tll, side, setback, tiers) in enumerate(MAIN_STANDS):
        i0, i1 = _station(ctx, fll), _station(ctx, tll)
        idx = np.arange(i0, i1 + 1) if i1 >= i0 else np.r_[np.arange(i0, n), np.arange(0, i1 + 1)]
        sd = -1.0 if side == "left" else 1.0
        E = (LE if sd < 0 else RE)[idx][:, [0, 2]]
        W = RV[idx][:, [0, 2]] * sd
        W /= np.maximum(1e-6, np.hypot(W[:, 0], W[:, 1]))[:, None]
        seg = np.hypot(*np.diff(E, axis=0).T)
        s = np.r_[0.0, np.cumsum(seg)]
        depth = (tiers - 1) * TIER_D + 2.2
        cuts = np.arange(0.0, s[-1] + 1e-6, MODULE_M)
        if s[-1] - cuts[-1] > 6.0:
            cuts = np.r_[cuts, s[-1]]
        gy_all = _ground(ctx, E[:, 0] + W[:, 0] * (setback + 0.5 * depth), E[:, 1] + W[:, 1] * (setback + 0.5 * depth))
        for k in range(len(cuts) - 1):
            ja, jb = int(np.searchsorted(s, cuts[k])), int(np.searchsorted(s, cuts[k + 1]))
            ja, jb = min(ja, len(s) - 1), min(jb, len(s) - 1)
            if jb <= ja:
                continue
            gy = float(np.min(gy_all[ja:jb + 1]))
            top = gy + ROW0_H + (tiers - 1) * TIER_H
            f0, f1 = setback + 0.4, setback + depth + 1.8      # front overhang stays outside hw + 1 m
            twist = 1.0 if (k + si) % 2 == 0 else -1.0
            nu, nv = 6, 5

            def P(u: float, v: float) -> np.ndarray:
                j = ja + (jb - ja) * u
                jf = int(math.floor(j))
                jn = min(jf + 1, jb)
                t = j - jf
                e = E[jf] * (1 - t) + E[jn] * t
                w = W[jf] * (1 - t) + W[jn] * t
                w /= max(1e-6, float(np.hypot(*w)))
                off = f0 + (f1 - f0) * v
                # hypar: front corners alternate high/low, back edge level; gentle upward sweep at the front
                h_front = 7.2 + 2.2 * twist * (2.0 * u - 1.0)
                y = top + h_front * (1.0 - v) + 4.0 * v - 1.2 * (1.0 - (2.0 * u - 1.0) ** 2) * (1.0 - v) * v * 4.0
                return np.array([e[0] + w[0] * off, y, e[1] + w[1] * off], dtype=np.float32)

            grid = [[P(u / nu, v / nv) for u in range(nu + 1)] for v in range(nv + 1)]
            for v in range(nv):
                for u in range(nu):
                    _quad2(roof, grid[v][u], grid[v][u + 1], grid[v + 1][u + 1], grid[v + 1][u], WHITE)
            # mast behind the deck at the module centre, tie rods to the two front corners
            jm = (ja + jb) // 2
            mb = E[jm] + W[jm] * (f1 + 1.5)
            g0 = float(_ground(ctx, mb[0:1], mb[1:2])[0])
            mtop = np.array([mb[0], top + 13.0, mb[1]], dtype=np.float32)
            masts.add_cylinder(np.array([mb[0], g0 - 0.3, mb[1]], dtype=np.float32), mtop, 0.45, 0.32, 8, color=STEEL)
            for corner in (grid[0][0], grid[0][nu], grid[nv][nu // 2]):
                masts.add_cylinder(mtop, np.asarray(corner, dtype=np.float32), 0.06, 0.06, 4, color=STEEL)
            stats["parasol_modules"] += 1


def _spine(poly: sgeom.Polygon, n: int = 48) -> tuple[np.ndarray, np.ndarray] | None:
    """Medial line of a long thin footprint: split the ring at its two farthest vertices, pair both chains by fraction."""
    r = np.asarray(poly.exterior.coords, dtype=np.float64)[:-1]
    if len(r) < 4:
        return None
    d = np.hypot(r[:, None, 0] - r[None, :, 0], r[:, None, 1] - r[None, :, 1])
    a, b = np.unravel_index(int(np.argmax(d)), d.shape)
    a, b = int(min(a, b)), int(max(a, b))
    ch1 = r[a:b + 1]
    ch2 = np.r_[r[b:], r[:a + 1]][::-1]

    def res(ch: np.ndarray) -> np.ndarray:
        sl = np.r_[0.0, np.cumsum(np.hypot(*np.diff(ch, axis=0).T))]
        t = np.linspace(0.0, sl[-1], n)
        return np.column_stack([np.interp(t, sl, ch[:, 0]), np.interp(t, sl, ch[:, 1])])

    A, B = res(ch1), res(ch2)
    return 0.5 * (A + B), np.hypot(*(A - B).T)


def _stand_c(ctx: Any, seats: MeshBuf, frame: MeshBuf, roof: MeshBuf, stats: dict) -> None:
    poly = ctx.state.get("sepang_stand_c")
    if poly is None:
        return
    sp = _spine(poly)
    if sp is None:
        return
    M, wid = sp
    c = np.asarray(ctx.track.center, dtype=np.float64)[:, [0, 2]]
    tiers = 6
    for k in range(len(M) - 1):
        p0, p1 = M[k], M[k + 1]
        mid = 0.5 * (p0 + p1)
        dvec = p1 - p0
        L = float(np.hypot(*dvec))
        if L < 1.0:
            continue
        dvec /= L
        nrm = np.array([-dvec[1], dvec[0]])
        j = int(np.argmin(np.hypot(c[:, 0] - mid[0], c[:, 1] - mid[1])))
        if float(np.dot(c[j] - mid, nrm)) > 0:      # w points away from the track
            nrm = -nrm
        w = nrm
        width = float(max(10.0, min(18.0, 0.5 * (wid[k] + wid[k + 1]))))
        front = mid - w * (0.5 * width - 0.6)
        gy = float(np.min(_ground(ctx, np.array([p0[0], p1[0], front[0]]), np.array([p0[1], p1[1], front[1]]))))
        yaw = math.atan2(dvec[0], dvec[1])
        dz = (width - 3.0) / tiers
        for t in range(tiers):
            cc = front + w * (t * dz + 0.5 * dz)
            ty = gy + 0.9 + t * 1.05
            hh = ty - (gy - 0.3)
            frame.add_box(np.array([cc[0], ty - 0.5 * hh, cc[1]]), dz, hh, L + 0.05, yaw, color=CONC)
            a = np.array([cc[0], ty, cc[1]]) - np.array([dvec[0], 0, dvec[1]]) * 0.5 * L
            b = np.array([cc[0], ty, cc[1]]) + np.array([dvec[0], 0, dvec[1]]) * 0.5 * L
            up = np.array([w[0] * 0.45 * dz, 0.95, w[1] * 0.45 * dz])
            back = np.array([w[0] * -0.45 * dz, 0.0, w[1] * -0.45 * dz])
            seats.add_quad(a + back, b + back, b + up, a + up, (0, 0), (L / 14.0, 0), (L / 14.0, 0.22), (0, 0.22))
        top = gy + 0.9 + (tiers - 1) * 1.05
        # back wall
        bw = front + w * (width - 2.4)
        frame.add_box(np.array([bw[0], 0.5 * (gy - 0.3 + top + 5.5), bw[1]]), 0.4, top + 5.5 - (gy - 0.3), L + 0.05, yaw, color=CONC)
        # cantilever roof: high at the back, sloping slightly to the front edge
        r0 = front - w * 2.0
        r1 = front + w * (width - 2.0)
        dv = np.array([dvec[0], 0, dvec[1]]) * 0.5 * (L + 0.05)
        y0, y1 = top + 5.0, top + 6.2
        q = [np.array([r0[0], y0, r0[1]]) - dv, np.array([r0[0], y0, r0[1]]) + dv,
             np.array([r1[0], y1, r1[1]]) + dv, np.array([r1[0], y1, r1[1]]) - dv]
        _quad2(roof, q[0], q[1], q[2], q[3], WHITE)
        if k % 3 == 0:       # rib / column every ~3 segments
            cb = front + w * (width - 2.6)
            roof.add_box(np.array([0.5 * (r0[0] + r1[0]), 0.5 * (y0 + y1) + 0.35, 0.5 * (r0[1] + r1[1])]), 0.35, 0.7, width + 0.5,
                         math.atan2(w[0], w[1]), color=STEEL)
            frame.add_cylinder(np.array([cb[0], gy - 0.3, cb[1]]), np.array([cb[0], y1, cb[1]]), 0.3, 0.25, 6, color=STEEL)
        stats["stand_c_segments"] += 1


def build(ctx: Any) -> None:
    stats = {"parasol_modules": 0, "stand_c_segments": 0, "main_gs_claimed": "sepang_main_gs" in ctx.state}
    roof, masts = MeshBuf(), MeshBuf()
    _parasols(ctx, roof, masts, stats)
    ctx.emit("Permanent_Sepang_Landmark_ParasolRoof", roof, "StadiumRoof")
    ctx.emit("Permanent_Sepang_Landmark_ParasolMasts", masts, "Steel")
    seats, frame, croof = MeshBuf(), MeshBuf(), MeshBuf()
    _stand_c(ctx, seats, frame, croof, stats)
    ctx.emit("Permanent_Sepang_Landmark_StandC_Seats", seats, "Spectators")
    ctx.emit("Permanent_Sepang_Landmark_StandC_Frame", frame, "Concrete")
    ctx.emit("Permanent_Sepang_Landmark_StandC_Roof", croof, "StadiumRoof")
    ctx.state["sepang"] = stats
