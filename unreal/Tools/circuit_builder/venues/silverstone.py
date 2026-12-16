"""Silverstone bespoke venue structures (W2-silverstone, 2026-12-14).

Generic architectural forms only: no logos, lettering, brand names or signage.

    Permanent_Silverstone_Landmark_WingRoof    blade roof of the pit building ("the Wing"): a wing-section
                                               canopy along the long axis of its Overture footprint,
                                               cantilevered over the pit lane working area.
    Permanent_Silverstone_Landmark_WingGlass   glazed band on the upper floors of the pit-lane facade.
    Permanent_Silverstone_Landmark_FootbridgeGlass
                                               glazed enclosure (glass sides, steel chords and mullions) on the
                                               deck of the declared enclosed footbridge over the Hamilton Straight
                                               (bridges.over_track entry with label 'enclosed footbridge').

The building itself (walls and roof cap, Paddock facade) still comes from the generic building generator
(buildings.archetypes pit_building + pit.garages.from_building_ids); this module only adds the parts the
generic generators cannot express. Mesh names contain 'Landmark' so Film/Season/bake.py moves each touching
cluster rigidly. Nothing here is random.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import shapely.geometry as sgeom
import shapely.wkb as wkb

from ..coords import DATA_DIR
from ..environment import MeshBuf

WING_ID = "02a0db51-e850-4277-a81b-757736f7073a"   # Overture footprint of the pit building
WING_HEIGHT_M = 30.0                                 # Overture height (3 floors + roof)
FOOTBRIDGE_LABEL = "enclosed footbridge"


def _wing_footprint(ctx: Any) -> sgeom.Polygon | None:
    path = DATA_DIR / ctx.cid / "building.parquet"
    if not path.is_file():
        return None
    t = pq.read_table(path, columns=["id", "geometry"]).to_pylist()
    row = next((r for r in t if str(r.get("id")) == WING_ID), None)
    if row is None:
        return None
    g = wkb.loads(row["geometry"])
    if g.geom_type != "Polygon":
        g = max(getattr(g, "geoms", [g]), key=lambda q: q.area)
    co = np.asarray(g.exterior.coords, dtype=np.float64)
    x, z = ctx.frame.lonlat_to_xz(co[:, 0], co[:, 1])
    p = sgeom.Polygon(np.column_stack([np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64)])).buffer(0)
    return p if p.geom_type == "Polygon" and not p.is_empty else None


def _pit_corridor(ctx: Any) -> tuple[Any, np.ndarray | None, float]:
    P = np.asarray(getattr(ctx.track, "pit_xyz", np.zeros((0, 3))), dtype=np.float64).reshape(-1, 3)
    width = float(getattr(ctx.track, "pit_width_m", 0.0) or (ctx.overrides.get("pit") or {}).get("width_m", 10.4))
    if len(P) < 2:
        return None, None, width
    return sgeom.LineString(P[:, [0, 2]]).buffer(0.5 * width + 1.5), P, width


def _ground_min(ctx: Any, poly: sgeom.Polygon) -> float:
    r = np.asarray(poly.exterior.coords, dtype=np.float64)
    ys = [np.asarray(ctx.elev.sample(r[:, 0], r[:, 1]), dtype=np.float64)]
    if ctx.terrain_y is not None:
        ys.append(np.asarray(ctx.terrain_y(r[:, 0], r[:, 1]), dtype=np.float64).reshape(-1))
    return float(min(np.nanmin(y) for y in ys))


def _extrude_profile(buf: MeshBuf, prof: list[tuple[float, float]], o: np.ndarray, u: np.ndarray, w: np.ndarray,
                     u0: float, u1: float, color: tuple) -> None:
    """Closed (w, y) profile extruded along u between u0 and u1; both windings so it reads from any side."""
    def P(a: float, wy: tuple[float, float]) -> np.ndarray:
        return np.array([o[0] + u[0] * a + w[0] * wy[0], o[1] + wy[1], o[2] + u[1] * a + w[1] * wy[0]], dtype=np.float32)

    m = len(prof)
    for k in range(m):
        a, b = prof[k], prof[(k + 1) % m]
        q = (P(u0, a), P(u1, a), P(u1, b), P(u0, b))
        buf.add_quad(*q, color=color)
        buf.add_quad(q[3], q[2], q[1], q[0], color=color)
    cw = sum(p[0] for p in prof) / m
    cy = sum(p[1] for p in prof) / m
    for end in (u0, u1):
        c = P(end, (cw, cy))
        for k in range(m):
            a, b = P(end, prof[k]), P(end, prof[(k + 1) % m])
            pts = np.asarray([c, a, b], dtype=np.float32)
            n = np.cross(pts[1] - pts[0], pts[2] - pts[0])
            ln = float(np.linalg.norm(n))
            if ln < 1e-7:
                continue
            n = n / ln
            for tri, nn in ((pts, n), (pts[[0, 2, 1]], -n)):
                buf.add(tri, np.repeat(nn[None, :], 3, axis=0), np.zeros((3, 2), np.float32), np.array([0, 1, 2]),
                        np.repeat(np.asarray(color, np.float32)[None, :], 3, axis=0))


def _wing(ctx: Any, stats: dict[str, Any]) -> None:
    fp = _wing_footprint(ctx)
    if fp is None:
        stats["wing"] = "footprint not found"
        return
    corr, P, pit_w = _pit_corridor(ctx)
    body = fp.difference(corr) if corr is not None else fp
    if body.is_empty:
        stats["wing"] = "footprint fully inside the pit corridor"
        return
    if body.geom_type != "Polygon":
        body = max(body.geoms, key=lambda q: q.area)
    mrr = np.asarray(body.minimum_rotated_rectangle.exterior.coords, dtype=np.float64)[:4]
    e0, e1 = mrr[1] - mrr[0], mrr[2] - mrr[1]
    if np.hypot(*e0) >= np.hypot(*e1):
        u, L, D = e0 / np.hypot(*e0), float(np.hypot(*e0)), float(np.hypot(*e1))
    else:
        u, L, D = e1 / np.hypot(*e1), float(np.hypot(*e1)), float(np.hypot(*e0))
    c = mrr.mean(axis=0)
    w = np.array([-u[1], u[0]])
    # w points from the building toward the pit lane (front facade)
    if P is not None:
        mid_pit = P[np.argmin(np.hypot(*(P[:, [0, 2]] - c).T)), [0, 2]]
        if float(np.dot(mid_pit - c, w)) < 0:
            w = -w
    # Facade line along the pit: the extreme projection of the clipped footprint on w
    ring = np.asarray(body.exterior.coords, dtype=np.float64)
    proj_w = (ring - c) @ w
    front = float(np.percentile(proj_w, 98))
    back = float(np.percentile(proj_w, 2))
    base = _ground_min(ctx, fp) - 0.5
    roof = base + WING_HEIGHT_M
    o = np.array([c[0], roof, c[1]], dtype=np.float64)
    # Overhang toward the pit lane, limited so the leading edge stays over the pit working area
    over = 7.0
    if P is not None:
        d_pit = float(np.min(np.abs((P[:, [0, 2]] - c) @ w - front))) if len(P) else over
        over = float(np.clip(min(over, 0.5 * pit_w + d_pit - 1.0), 3.0, 9.0))
    lead = front + over
    span = lead - (back - 1.0)
    # Wing section (w, y relative to the roof): thick near the leading third, sharp trailing edge at the back
    prof_top, prof_bot = [], []
    for k in range(13):
        t = k / 12.0
        wpos = lead - t * span
        thick = 2.6 * math.sqrt(max(0.0, t)) * (1.0 - t) * 1.9 + 0.25
        camber = 0.9 * math.sin(math.pi * t)
        prof_top.append((wpos, 0.55 + camber + 0.55 * thick))
        prof_bot.append((wpos, 0.55 + camber - 0.45 * thick))
    prof = prof_top + prof_bot[::-1]
    # the underside must stay above the roof cap over the building, and above 5.5 m over the pit lane
    prof = [(a, max(b, 0.35)) for a, b in prof]
    steel = MeshBuf()
    _extrude_profile(steel, prof, o, u, w, -0.5 * L - 2.0, 0.5 * L + 2.0, (0.86, 0.88, 0.91, 1.0))
    # Slender raking columns under the overhang, every ~24 m, standing on the facade line
    cols = MeshBuf()
    n_cols = max(2, int(L // 24.0))
    for k in range(n_cols + 1):
        a = -0.5 * L + L * k / n_cols
        pt = c + u * a + w * (front - 0.6)
        cols.add_cylinder(np.array([pt[0], roof - 2.0, pt[1]], np.float32), np.array([pt[0] + w[0] * 0.8, roof + 0.6, pt[1] + w[1] * 0.8], np.float32),
                          0.35, 0.3, 8, color=(0.80, 0.82, 0.86, 1.0))
    # Glazed band on the upper floors of the pit-lane facade (edges of the clipped footprint facing the pit)
    glass = MeshBuf()
    co = ring[:-1]
    for k in range(len(co)):
        a, b = co[k], co[(k + 1) % len(co)]
        e = b - a
        ln = float(np.hypot(*e))
        if ln < 3.0:
            continue
        nrm = np.array([e[1], -e[0]]) / ln
        if not body.contains(sgeom.Point(*(0.5 * (a + b) - nrm * 0.5))):
            nrm = -nrm
        if float(np.dot(nrm, w)) < 0.8:
            continue
        a2, b2 = a + nrm * 0.3, b + nrm * 0.3
        y0, y1 = base + 9.5, roof - 1.2
        q = (np.array([a2[0], y0, a2[1]]), np.array([b2[0], y0, b2[1]]), np.array([b2[0], y1, b2[1]]), np.array([a2[0], y1, a2[1]]))
        glass.add_quad(*q, color=(0.40, 0.50, 0.58, 1.0))
        glass.add_quad(q[3], q[2], q[1], q[0], color=(0.40, 0.50, 0.58, 1.0))
    ctx.emit("Permanent_Silverstone_Landmark_WingRoof", steel, "Steel")
    ctx.emit("Permanent_Silverstone_Landmark_WingColumns", cols, "Steel")
    ctx.emit("Permanent_Silverstone_Landmark_WingGlass", glass, "GlassDark")
    stats["wing"] = {"length_m": round(L, 1), "depth_m": round(D, 1), "roof_y": round(roof, 2), "overhang_m": round(over, 2),
                     "columns": n_cols + 1}


def _footbridge(ctx: Any, stats: dict[str, Any]) -> None:
    ent = next((o for o in (getattr(ctx.track, "overpasses", None) or [])
                if o.get("label") == FOOTBRIDGE_LABEL and o.get("source") == "override"), None)
    if ent is None:
        stats["footbridge"] = "no declared enclosed footbridge"
        return
    T = ctx.track
    i = int(ent["station"])
    n = len(T.center)
    clr = float(ent.get("clearance_m") or 14.5)
    depth = float(ent.get("deck_depth_m") or 4.0)
    width = float(ent.get("width_m") or 4.8)
    span = float(ent.get("span_m") or 70.0)
    # Deck frame exactly as environment._overhead (yaw 'track': axis = right vector at the crossing)
    rv = np.asarray(T.right_vec[i], dtype=np.float64)[[0, 2]]
    rv /= max(1e-9, float(np.hypot(*rv)))
    along = np.array([rv[1], -rv[0]])
    lap = float(np.sum(np.hypot(*np.diff(np.vstack([T.center[:, [0, 2]], T.center[:1, [0, 2]]]), axis=0).T)))
    ds = lap / n
    k = int(math.ceil((0.5 * width + 2.0) / ds))
    idx = [(i + o) % n for o in range(-k, k + 1)]
    road_y = float(max(np.max(np.asarray(T.left_edge)[idx, 1]), np.max(np.asarray(T.right_edge)[idx, 1]), np.max(np.asarray(T.center)[idx, 1])))
    under = road_y + clr
    c2 = np.asarray(T.center[i], dtype=np.float64)[[0, 2]]
    half = 0.5 * span
    yaw = math.atan2(rv[0], rv[1])      # add_box local +Z along the bridge (across the track)
    glass, steel = MeshBuf(), MeshBuf()
    g0, g1 = under + 0.9, under + depth - 0.25
    for sgn in (-1.0, 1.0):
        off = along * (sgn * (0.5 * width + 0.06))
        a, b = c2 - rv * (half - 1.0) + off, c2 + rv * (half - 1.0) + off
        q = (np.array([a[0], g0, a[1]]), np.array([b[0], g0, b[1]]), np.array([b[0], g1, b[1]]), np.array([a[0], g1, a[1]]))
        glass.add_quad(*q, color=(0.46, 0.56, 0.64, 1.0))
        glass.add_quad(q[3], q[2], q[1], q[0], color=(0.46, 0.56, 0.64, 1.0))
        # steel chords (top and bottom) and mullions every 3 m: a box-truss read
        for yc in (g0 - 0.12, g1 + 0.1):
            mid = c2 + along * (sgn * (0.5 * width + 0.12))
            steel.add_box(np.array([mid[0], yc, mid[1]]), 0.22, 0.24, 2.0 * half - 1.4, yaw, color=(0.30, 0.32, 0.36, 1.0))
        nm = int((2.0 * (half - 1.0)) // 3.0)
        for m in range(nm + 1):
            t = -(half - 1.0) + 2.0 * (half - 1.0) * m / max(1, nm)
            p = c2 + rv * t + along * (sgn * (0.5 * width + 0.12))
            steel.add_box(np.array([p[0], 0.5 * (g0 + g1), p[1]]), 0.16, g1 - g0, 0.16, yaw, color=(0.30, 0.32, 0.36, 1.0))
    ctx.emit("Permanent_Silverstone_Landmark_FootbridgeGlass", glass, "GlassDark")
    ctx.emit("Permanent_Silverstone_Landmark_FootbridgeSteel", steel, "Steel")
    stats["footbridge"] = {"station": i, "deck_underside_y": round(under, 2), "glass_y": [round(g0, 2), round(g1, 2)], "span_m": span}


def build(ctx: Any) -> None:
    stats: dict[str, Any] = {}
    _wing(ctx, stats)
    _footbridge(ctx, stats)
    ctx.state["silverstone"] = stats
    print(f"  [venue:silverstone] {stats}")
