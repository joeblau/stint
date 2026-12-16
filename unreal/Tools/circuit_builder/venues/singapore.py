"""Marina Bay (Singapore) bespoke venue structures (W2-singapore).

Generic architectural forms only: no names, logos, lettering or signage.

    Permanent_Singapore_Landmark_HotelTowers   three twin-leg hotel towers (west leg vertical, east leg leaning onto it),
                                               GlassDark; positions from Overture 72e4fc04 / 719402a8 (towers 2, 3) and
                                               the third tower mirrored on the measured 103 m tower pitch.
    Permanent_Singapore_Landmark_RoofPark      the roof park deck spanning the three towers with its north cantilever
                                               (Overture 16fbc88a: 339 x 58 m footprint, top ~200 m), Concrete.
    Permanent_Singapore_Landmark_BridgeArches  steel side arches of the river-mouth bridge (track on the deck between
                                               two abutments), outside the deck edges, Steel.
    Temporary_Singapore_DeckBarriers /         concrete blocks (0.05-0.50 m outside the edge, 1.05 m) and the 2.45 m debris
    Temporary_Singapore_DeckCatchFences        fence on both track-on-bridge decks: the generic barrier line is suppressed on
                                               decks (parapet = structural) and cannot sit inside the 0.6 m deck lip.

The matching Overture footprints are dropped through circuits/singapore.json buildings.exclude_ids, so no generic
prism is extruded inside these forms.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np

from ..environment import MeshBuf

# Tower base points (lon, lat). Tower 1 = 2 * tower 2 - tower 3 (Overture has no footprint for it).
_T2 = (103.860692, 1.283589)
_T3 = (103.860975, 1.284474)
_T1 = (2 * _T2[0] - _T3[0], 2 * _T2[1] - _T3[1])
TOWER_H = 194.0
DECK_TOP = 201.0
# Track-on-bridge deck at the river mouth: ll of its two water edges (ref s 2915 / 2969)
_ARCH_FROM = (103.8528275, 1.2874624)
_ARCH_TO = (103.8532027, 1.2871528)

GLASS = (0.50, 0.58, 0.64, 1.0)
WHITE = (0.86, 0.86, 0.84, 1.0)
STEEL = (0.80, 0.82, 0.85, 1.0)


def _ground(ctx: Any, x: float, z: float) -> float:
    xs, zs = np.array([x], dtype=np.float64), np.array([z], dtype=np.float64)
    ys = [float(np.asarray(ctx.elev.sample(xs, zs)).reshape(-1)[0])]
    if ctx.terrain_y is not None:
        ys.append(float(np.asarray(ctx.terrain_y(xs, zs)).reshape(-1)[0]))
    ys = [y for y in ys if math.isfinite(y)]
    return min(ys) if ys else 0.0


def _xz(ctx: Any, ll: tuple[float, float]) -> np.ndarray:
    x, z = ctx.frame.lonlat_to_xz(float(ll[0]), float(ll[1]))
    return np.array([float(x), float(z)], dtype=np.float64)


def _p3(c2: np.ndarray, a: np.ndarray, p: np.ndarray, u: float, v: float, y: float) -> np.ndarray:
    q = c2 + a * u + p * v
    return np.array([q[0], y, q[1]], dtype=np.float32)


def _prism(buf: MeshBuf, bot: list[np.ndarray], top: list[np.ndarray], color) -> None:
    """Closed 4-sided prism; bot/top are CCW seen from above (X east, Z south => clockwise in x/z)."""
    for k in range(4):
        a, b = bot[k], bot[(k + 1) % 4]
        c, d = top[(k + 1) % 4], top[k]
        n = np.cross(b - a, c - a)
        ctr = 0.25 * (a + b + c + d)
        mid = 0.25 * (bot[0] + bot[1] + bot[2] + bot[3])
        if float(np.dot(n[[0, 2]], (ctr - mid)[[0, 2]])) < 0:
            buf.add_quad(a, d, c, b, color=color)
        else:
            buf.add_quad(a, b, c, d, color=color)
    up = np.cross(top[1] - top[0], top[2] - top[0])
    if up[1] >= 0:
        buf.add_quad(top[0], top[1], top[2], top[3], color=color)
        buf.add_quad(bot[0], bot[3], bot[2], bot[1], color=color)
    else:
        buf.add_quad(top[0], top[3], top[2], top[1], color=color)
        buf.add_quad(bot[0], bot[1], bot[2], bot[3], color=color)


def _rect(c2, a, p, u0, u1, v0, v1, y):
    return [_p3(c2, a, p, u0, v0, y), _p3(c2, a, p, u1, v0, y), _p3(c2, a, p, u1, v1, y), _p3(c2, a, p, u0, v1, y)]


def _hotel(ctx: Any, stats: dict[str, Any]) -> None:
    towers, deck = MeshBuf(), MeshBuf()
    P = [_xz(ctx, t) for t in (_T1, _T2, _T3)]
    a = P[2] - P[0]
    a /= np.linalg.norm(a)                      # along the tower line (NNE)
    p = np.array([-a[1], a[0]])                 # across; check that +p points roughly east (x+)
    if p[0] < 0:
        p = -p
    half_t = 13.0                               # tower slab half thickness along the line
    for k, c in enumerate(P):
        gy = _ground(ctx, float(c[0]), float(c[1])) - 0.5
        # west leg: vertical slab
        bot = _rect(c, a, p, -half_t, half_t, -36.0, -6.0, gy)
        top = _rect(c, a, p, -half_t, half_t, -36.0, -6.0, gy + TOWER_H)
        _prism(towers, bot, top, GLASS)
        # east leg: leans west onto the west leg (base +4..+34 m, top -6..+18 m)
        bot = _rect(c, a, p, -half_t, half_t, 4.0, 34.0, gy)
        mid = _rect(c, a, p, -half_t, half_t, 0.0, 26.0, gy + 0.55 * TOWER_H)
        top = _rect(c, a, p, -half_t, half_t, -6.0, 18.0, gy + TOWER_H)
        _prism(towers, bot, mid, GLASS)
        _prism(towers, mid, top, GLASS)
        stats["towers"] += 1
    # roof park: from 28 m south of tower 1 to 67 m north of tower 3 (cantilever), 38 m wide, centred on the joined legs
    c0 = P[0]
    L = float(np.linalg.norm(P[2] - P[0]))
    gy = _ground(ctx, float(P[1][0]), float(P[1][1])) - 0.5
    y0, y1 = gy + TOWER_H, gy + DECK_TOP
    bot = _rect(c0, a, p, -28.0, L + 67.0, -26.0, 12.0, y0)
    top = _rect(c0, a, p, -28.0, L + 67.0, -26.0, 12.0, y1)
    _prism(deck, bot, top, WHITE)
    # hull-like underside taper under the cantilever
    bot = _rect(c0, a, p, L + 14.0, L + 67.0, -20.0, 6.0, y0 - 4.0)
    top = _rect(c0, a, p, L + 14.0, L + 67.0, -26.0, 12.0, y0)
    _prism(deck, bot, top, WHITE)
    stats["roof_park_m"] = round(L + 95.0, 1)
    ctx.emit("Permanent_Singapore_Landmark_HotelTowers", towers, "GlassDark")
    ctx.emit("Permanent_Singapore_Landmark_RoofPark", deck, "Concrete")


def _bridge_arches(ctx: Any, stats: dict[str, Any]) -> None:
    T = ctx.track
    c = np.asarray(T.center, dtype=np.float64)
    i0 = int(np.argmin(np.hypot(*(c[:, [0, 2]] - _xz(ctx, _ARCH_FROM)).T)))
    i1 = int(np.argmin(np.hypot(*(c[:, [0, 2]] - _xz(ctx, _ARCH_TO)).T)))
    n = len(c)
    if (i1 - i0) % n > 200:
        i0, i1 = i1, i0
    idx = np.array([(i0 + k) % n for k in range((i1 - i0) % n + 1)])
    if len(idx) < 6:
        return
    buf = MeshBuf()
    s = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(c[idx][:, [0, 2]], axis=0).T))])
    L = float(s[-1])
    spans = 3
    rv = np.asarray(T.right_vec, dtype=np.float64)
    for side, E in ((-1.0, np.asarray(T.left_edge, dtype=np.float64)), (1.0, np.asarray(T.right_edge, dtype=np.float64))):
        base = E[idx] + rv[idx] * (side * 2.0)
        for k in range(spans):
            a0, a1 = k * L / spans, (k + 1) * L / spans
            us = np.linspace(a0, a1, 13)
            pts = []
            for u in us:
                q = np.array([np.interp(u, s, base[:, d]) for d in range(3)])
                t = (u - a0) / max(1e-6, a1 - a0)
                q[1] += -0.8 + 7.5 * 4.0 * t * (1.0 - t)
                pts.append(q.astype(np.float32))
            for q0, q1 in zip(pts[:-1], pts[1:]):
                buf.add_cylinder(q0, q1, 0.32, 0.32, 6, color=STEEL)
            # hangers down to the deck edge
            for u, q in list(zip(us, pts))[2:-2:2]:
                low = q.copy()
                low[1] = float(np.interp(u, s, base[:, 1])) - 0.2
                if float(q[1] - low[1]) > 0.6:
                    buf.add_cylinder(low, q, 0.09, 0.09, 4, color=STEEL)
        stats["arch_sides"] += 1
    ctx.emit("Permanent_Singapore_Landmark_BridgeArches", buf, "Steel")


def _wall(buf: MeshBuf, p0, p1, h0, h1, th, out, color) -> None:
    o = out * th
    b0, b1 = p0 + np.array([0, h0, 0]), p1 + np.array([0, h0, 0])
    t0, t1 = p0 + np.array([0, h1, 0]), p1 + np.array([0, h1, 0])
    buf.add_quad(b0, b1, t1, t0, color=color)
    buf.add_quad(b1 + o, b0 + o, t0 + o, t1 + o, color=color)
    buf.add_quad(t0, t1, t1 + o, t0 + o, color=color)


def _deck_barriers(ctx: Any, stats: dict[str, Any]) -> None:
    T = ctx.track
    spans = getattr(T, "deck_spans", None) or []
    if not spans:
        return
    s_st = np.asarray(T.station_s, dtype=np.float64)
    lap = float(T.lap_length_m)
    n = len(s_st)
    rv = np.asarray(T.right_vec, dtype=np.float64)
    blocks, fence = MeshBuf(), MeshBuf()
    for d in spans:
        s0, s1 = float(d["s0"]), float(d["s1"])
        L = (s1 - s0) % lap
        m = ((s_st - s0) % lap) <= L
        idx = np.flatnonzero(m)
        if len(idx) < 2:
            continue
        # cyclic order starting at s0
        idx = idx[np.argsort((s_st[idx] - s0) % lap)]
        for sd, E in ((-1.0, np.asarray(T.left_edge, dtype=np.float64)), (1.0, np.asarray(T.right_edge, dtype=np.float64))):
            for a, b in zip(idx[:-1], idx[1:]):
                if (b - a) % n != 1:
                    continue
                out_a, out_b = rv[a] * sd, rv[b] * sd
                p0 = E[a] + out_a * 0.05 - np.array([0, 0.02, 0])
                p1 = E[b] + out_b * 0.05 - np.array([0, 0.02, 0])
                out = 0.5 * (out_a + out_b)
                _wall(blocks, p0, p1, 0.0, 1.05, 0.45, out, (0.80, 0.80, 0.78, 1))
                f0, f1 = p0 + out * 0.3, p1 + out * 0.3
                fence.add_quad(f0 + np.array([0, 1.02, 0]), f1 + np.array([0, 1.02, 0]), f1 + np.array([0, 3.47, 0]), f0 + np.array([0, 3.47, 0]))
                fence.add_quad(f1 + np.array([0, 1.02, 0]), f0 + np.array([0, 1.02, 0]), f0 + np.array([0, 3.47, 0]), f1 + np.array([0, 3.47, 0]))
                stats["deck_barrier_segments"] += 1
    ctx.emit("Temporary_Singapore_DeckBarriers", blocks, "Concrete")
    ctx.emit("Temporary_Singapore_DeckCatchFences", fence, "CatchFence")


def build(ctx: Any) -> None:
    stats: dict[str, Any] = {"towers": 0, "arch_sides": 0, "deck_barrier_segments": 0}
    _hotel(ctx, stats)
    _bridge_arches(ctx, stats)
    _deck_barriers(ctx, stats)
    ctx.state["singapore"] = stats
