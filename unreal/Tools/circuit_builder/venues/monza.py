"""Monza bespoke venue structures (W2-monza, 2026-12-14).

Generic architectural forms only: no logos, lettering, brand names or signage.

    Permanent_Monza_Landmark_PodiumDeck     the round podium platform at the south end of the pit building
                                            (Overture/OSM footprint 'Podio'), cantilevered from the building over
                                            the pit lane toward the main straight; slab, rim fascia and the
                                            walkway back to the building facade.
    Permanent_Monza_Landmark_PodiumGlass    glass balustrade around the platform rim.
    Permanent_Monza_Landmark_PodiumSteel    two tapered cantilever girders under the walkway and the platform.
    Permanent_Monza_OvalBanking             the old high-speed oval (Sopraelevata Nord / Sud and the back straight,
                                            OSM ways in data/monza/osm-oval.json): a concrete ribbon draped on the
                                            terrain that rises into the steep banked curves (outer edge up to
                                            5.5 m above the inner edge, ~80 % at the top), joined to the declared
                                            road bridge over the Serraglio (bridges.over_track 'old oval bridge').
    Permanent_Monza_OvalWall                outer retaining wall, pilasters and parapet of the banked curves.

The podium follows the Overture/OSM 'Podio' footprint (OSM way 219396377, bridge=yes) and its footway to the pit
building (OSM way 219396384): the platform centre is ~8 m outside the right track edge, over the pit wall and the
pit lane. As a guard it is clipped 0.5 m outside the right white line, so it can never become an undeclared
structure over the racing surface.

The generic WorldCover 'Island' trees (a tropical species that does not grow in the Parco di Monza, MON-11) are
switched off by circuits/monza.json vegetation.instance_trees=false (MON-B1 resolved); the park forest comes from
bake-ground (vegetation.species broadleaf/fir/spruce).

'Landmark' meshes are moved rigidly by Film/Season/bake.py; the oval ribbon (no 'Landmark') follows the film
terrain per vertex. Nothing here is random.
"""
from __future__ import annotations

import json
import math
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import shapely
import shapely.geometry as sgeom
import shapely.ops
import shapely.wkb as wkb
from scipy.ndimage import gaussian_filter1d
from scipy.spatial import cKDTree

from ..coords import DATA_DIR
from ..environment import MeshBuf

PODIUM_ID = "52824e4c-127f-4e1e-9306-3b34132bcaff"    # Overture footprint 'Podio' (round platform, r ~5.45 m)
PIT_BUILDING_ID = "cfab17cf-e36b-4859-8119-6539e92257c0"  # Overture 'Palazzina Box'
PODIUM_CLEAR_M = 7.0          # underside above the pit lane / track edge
PODIUM_SLAB_M = 0.9
OVAL_FILE = "osm-oval.json"
OVAL_W = 14.0                 # running surface width of the oval
OVAL_BANK_H = 5.5             # outer edge above the inner edge at full banking
OVAL_R_FULL = 330.0           # radius at which the banking is complete
OVAL_STEP = 3.0
BRIDGE_LABEL = "old oval bridge"

CONCRETE = (0.70, 0.69, 0.66, 1.0)
CONCRETE_DARK = (0.52, 0.51, 0.49, 1.0)
WHITE_STEEL = (0.88, 0.89, 0.91, 1.0)
GIRDER = (0.42, 0.44, 0.48, 1.0)
GLASS = (0.42, 0.52, 0.60, 1.0)


# ------------------------------------------------------------------------------------------------
# helpers
# ------------------------------------------------------------------------------------------------

def _footprint(ctx: Any, fid: str) -> sgeom.Polygon | None:
    path = DATA_DIR / ctx.cid / "building.parquet"
    if not path.is_file():
        return None
    rows = pq.read_table(path, columns=["id", "geometry"]).to_pylist()
    row = next((r for r in rows if str(r.get("id")) == fid), None)
    if row is None:
        return None
    g = wkb.loads(row["geometry"])
    if g.geom_type != "Polygon":
        g = max(getattr(g, "geoms", [g]), key=lambda q: q.area)
    co = np.asarray(g.exterior.coords, dtype=np.float64)
    x, z = ctx.frame.lonlat_to_xz(co[:, 0], co[:, 1])
    p = sgeom.Polygon(np.column_stack([np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64)])).buffer(0)
    return p if p.geom_type == "Polygon" and not p.is_empty else None


def _all_footprints(ctx: Any) -> list[sgeom.Polygon]:
    path = DATA_DIR / ctx.cid / "building.parquet"
    if not path.is_file():
        return []
    out = []
    for row in pq.read_table(path, columns=["geometry"]).to_pylist():
        g = wkb.loads(row["geometry"])
        for p in getattr(g, "geoms", [g]):
            if p.geom_type != "Polygon":
                continue
            co = np.asarray(p.exterior.coords, dtype=np.float64)
            x, z = ctx.frame.lonlat_to_xz(co[:, 0], co[:, 1])
            q = sgeom.Polygon(np.column_stack([np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64)])).buffer(0)
            if not q.is_empty:
                out.append(q)
    return out


def _ground(ctx: Any, x: Any, z: Any) -> np.ndarray:
    x = np.atleast_1d(np.asarray(x, dtype=np.float64))
    z = np.atleast_1d(np.asarray(z, dtype=np.float64))
    if ctx.terrain_y is not None:
        return np.asarray(ctx.terrain_y(x, z), dtype=np.float64).reshape(-1)
    return np.asarray(ctx.elev.sample(x, z), dtype=np.float64).reshape(-1)


def _quad2(buf: MeshBuf, a, b, c, d, color) -> None:
    """Both windings (thin plates readable from either side)."""
    buf.add_quad(a, b, c, d, color=color)
    buf.add_quad(d, c, b, a, color=color)


def _prism(buf: MeshBuf, ring: np.ndarray, y0: float, y1: float, color, top=True, bottom=True) -> None:
    """Vertical prism over a convex CCW-or-CW XZ ring (closed ring without repeat)."""
    m = len(ring)
    c = ring.mean(axis=0)
    for k in range(m):
        a, b = ring[k], ring[(k + 1) % m]
        _quad2(buf, np.array([a[0], y0, a[1]]), np.array([b[0], y0, b[1]]), np.array([b[0], y1, b[1]]), np.array([a[0], y1, a[1]]), color)
    for y, want, up in ((y1, top, True), (y0, bottom, False)):
        if not want:
            continue
        pts = [np.array([c[0], y, c[1]])] + [np.array([p[0], y, p[1]]) for p in ring]
        pos = np.asarray(pts, dtype=np.float32)
        idx = []
        for k in range(m):
            i0, i1 = 1 + k, 1 + (k + 1) % m
            idx += [0, i0, i1]
        idx = np.asarray(idx, dtype=np.uint32).reshape(-1, 3)
        fn = np.cross(pos[idx[:, 1]] - pos[idx[:, 0]], pos[idx[:, 2]] - pos[idx[:, 0]])
        if (fn[:, 1].mean() < 0) == up:
            idx = idx[:, [0, 2, 1]]
        nrm = np.tile(np.array([0.0, 1.0 if up else -1.0, 0.0], np.float32), (len(pos), 1))
        buf.add(pos, nrm, pos[:, [0, 2]] * 0.1, idx.reshape(-1), np.tile(np.asarray(color, np.float32), (len(pos), 1)))


# ------------------------------------------------------------------------------------------------
# Podium
# ------------------------------------------------------------------------------------------------

def _podium(ctx: Any, stats: dict[str, Any]) -> None:
    fp = _footprint(ctx, PODIUM_ID)
    if fp is None:
        stats["podium"] = "footprint not found"
        return
    T = ctx.track
    C = np.asarray(T.center, dtype=np.float64)
    c = np.asarray(fp.centroid.coords[0], dtype=np.float64)
    r = float(np.sqrt(fp.area / math.pi))
    i = int(np.argmin(np.hypot(*(C[:, [0, 2]] - c).T)))
    rv = np.asarray(T.right_vec[i], dtype=np.float64)[[0, 2]]
    rv /= max(1e-9, float(np.hypot(*rv)))
    E = np.asarray(T.right_edge[i], dtype=np.float64)[[0, 2]]
    d_c = float(np.dot(c - E, rv))          # platform centre: metres outside the right track edge
    if d_c < 0:
        stats["podium"] = f"centre {d_c:.1f} m inside the track; skipped"
        return
    # Platform disc, clipped 0.5 m outside the white line (never over the racing surface)
    ang = np.linspace(0.0, 2.0 * math.pi, 49)[:-1]
    disc = sgeom.Polygon(np.column_stack([c[0] + r * np.cos(ang), c[1] + r * np.sin(ang)]))
    far = 200.0
    along = np.array([rv[1], -rv[0]])
    clip_line = E + rv * 0.5
    half = sgeom.Polygon([clip_line - along * far, clip_line + along * far, clip_line + along * far + rv * far, clip_line - along * far + rv * far])
    plat = disc.intersection(half)
    # Walkway back to the pit building facade (same level), across the pit lane
    bld = _footprint(ctx, PIT_BUILDING_ID)
    walk = None
    walk_len = 0.0
    if bld is not None:
        q = np.asarray(shapely.ops.nearest_points(sgeom.Point(*c), bld)[1].coords[0], dtype=np.float64)
        v = q - c
        L = float(np.hypot(*v))
        if 1.0 < L < 40.0:
            v /= L
            w = np.array([-v[1], v[0]])
            a0 = c + v * (0.6 * r)
            a1 = q + v * 1.0
            hw = 2.6
            walk = sgeom.Polygon([a0 - w * hw, a1 - w * hw, a1 + w * hw, a0 + w * hw]).intersection(half)
            walk_len = L + 1.0 - 0.6 * r
    # Heights: underside PODIUM_CLEAR_M above the highest of track edge / pit lane / ground under the platform
    ring = np.asarray(plat.exterior.coords, dtype=np.float64)[:-1]
    probe = np.vstack([ring, c[None, :]])
    ys = [_ground(ctx, probe[:, 0], probe[:, 1])]
    ys.append(np.asarray([float(np.asarray(T.right_edge[i])[1]), float(C[i, 1])]))
    P = np.asarray(getattr(T, "pit_xyz", np.zeros((0, 3))), dtype=np.float64).reshape(-1, 3)
    if len(P):
        dp = np.hypot(*(P[:, [0, 2]] - c).T)
        near = dp < r + 12.0
        if near.any():
            ys.append(P[near, 1])
    base = float(max(np.max(y) for y in ys))
    y_u = base + PODIUM_CLEAR_M
    y_t = y_u + PODIUM_SLAB_M
    deck, glass, steel = MeshBuf(), MeshBuf(), MeshBuf()
    _prism(deck, ring, y_u, y_t, WHITE_STEEL)
    if walk is not None and not walk.is_empty and walk.geom_type == "Polygon":
        wr = np.asarray(walk.exterior.coords, dtype=np.float64)[:-1]
        _prism(deck, wr, y_u + 0.15, y_t, WHITE_STEEL)
    # Glass balustrade on the rim, open where the walkway joins
    g0, g1 = y_t, y_t + 1.1
    joins = walk.buffer(0.3) if walk is not None and not walk.is_empty else None
    for k in range(len(ring)):
        a, b = ring[k], ring[(k + 1) % len(ring)]
        if joins is not None and joins.contains(sgeom.Point(*(0.5 * (a + b)))):
            continue
        _quad2(glass, np.array([a[0], g0, a[1]]), np.array([b[0], g0, b[1]]), np.array([b[0], g1, b[1]]), np.array([a[0], g1, a[1]]), GLASS)
        # handrail
        mid = 0.5 * (a + b)
        e = b - a
        steel.add_box(np.array([mid[0], g1 + 0.04, mid[1]]), 0.08, 0.08, float(np.hypot(*e)) + 0.05, math.atan2(e[0], e[1]), color=WHITE_STEEL)
    # Two tapered cantilever girders under the walkway + platform, anchored in the building
    if walk is not None and bld is not None and walk_len > 0:
        q = np.asarray(shapely.ops.nearest_points(sgeom.Point(*c), bld)[1].coords[0], dtype=np.float64)
        v = (q - c) / max(1e-9, float(np.hypot(*(q - c))))
        w = np.array([-v[1], v[0]])
        for sgn in (-1.0, 1.0):
            p_out = c - v * (0.55 * r) + w * sgn * 1.6
            p_in = q + v * 2.0 + w * sgn * 1.6
            n_seg = 8
            for k in range(n_seg):
                t0, t1 = k / n_seg, (k + 1) / n_seg
                a = p_out + (p_in - p_out) * t0
                b = p_out + (p_in - p_out) * t1
                depth = 0.45 + 1.35 * (0.5 * (t0 + t1))          # deeper toward the building
                mid = 0.5 * (a + b)
                e = b - a
                steel.add_box(np.array([mid[0], y_u - 0.5 * depth, mid[1]]), 0.45, depth, float(np.hypot(*e)) + 0.02,
                              math.atan2(e[0], e[1]), color=GIRDER)
    ctx.emit("Permanent_Monza_Landmark_PodiumDeck", deck, "Steel")
    ctx.emit("Permanent_Monza_Landmark_PodiumGlass", glass, "GlassDark")
    ctx.emit("Permanent_Monza_Landmark_PodiumSteel", steel, "Steel")
    stats["podium"] = {"station": i, "radius_m": round(r, 2), "centre_outside_edge_m": round(d_c, 2),
                       "clipped_area_m2": round(plat.area, 1), "walkway_m": round(walk_len, 1),
                       "underside_y": round(y_u, 2), "clearance_m": PODIUM_CLEAR_M}


# ------------------------------------------------------------------------------------------------
# Old high-speed oval
# ------------------------------------------------------------------------------------------------

def _oval(ctx: Any, stats: dict[str, Any]) -> None:
    path = DATA_DIR / ctx.cid / OVAL_FILE
    if not path.is_file():
        stats["oval"] = f"{OVAL_FILE} missing"
        return
    doc = json.loads(path.read_text())
    ll = np.asarray(doc["coordinates"], dtype=np.float64)
    x, z = ctx.frame.lonlat_to_xz(ll[:, 0], ll[:, 1])
    P = np.column_stack([np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64)])
    seg = np.hypot(*np.diff(P, axis=0).T)
    cum = np.r_[0.0, np.cumsum(seg)]
    s = np.arange(0.0, cum[-1], OVAL_STEP)
    Q = np.column_stack([np.interp(s, cum, P[:, 0]), np.interp(s, cum, P[:, 1])])
    Q = np.column_stack([gaussian_filter1d(Q[:, 0], 2.0, mode="nearest"), gaussian_filter1d(Q[:, 1], 2.0, mode="nearest")])
    t = np.gradient(Q, axis=0)
    t /= np.maximum(1e-9, np.linalg.norm(t, axis=1))[:, None]
    # right of travel in the X-east / Z-south frame: (x, z) -> (-z, x)
    right = np.column_stack([-t[:, 1], t[:, 0]])
    hd = np.unwrap(np.arctan2(t[:, 1], t[:, 0]))
    k = gaussian_filter1d(np.gradient(hd) / OVAL_STEP, 10.0, mode="nearest")   # rad/m, sign = turn side
    n = len(Q)
    # Clockwise oval: banked curves turn right; outer (raised) edge is on the left of travel.
    turn = np.sign(np.median(k[np.abs(k) > 1e-3])) if np.any(np.abs(k) > 1e-3) else 1.0
    outer_dir = -right if turn > 0 else right
    # NB: in X-east/Z-south a positive heading change (atan2(z, x)) is a clockwise (right) turn seen from above.
    bank = OVAL_BANK_H * np.clip(np.abs(k) * OVAL_R_FULL, 0.0, 1.0)
    bank = gaussian_filter1d(bank, 8.0, mode="nearest")
    # Race track proximity: skip within 30 m of the race centreline (main-straight merges, Serraglio bridge deck)
    C = np.asarray(ctx.track.center, dtype=np.float64)
    race = cKDTree(C[:, [0, 2]])
    d_race, j_race = race.query(Q)
    # Bridge deck over the Serraglio: ribbon height blends into the declared deck top near the crossing
    deck_top = None
    br = next((o for o in (getattr(ctx.track, "overpasses", None) or [])
               if o.get("label") == BRIDGE_LABEL and o.get("source") == "override"), None)
    if br is not None:
        bi = int(br["station"])
        nC = len(C)
        idx = [(bi + o) % nC for o in range(-8, 9)]
        road_y = float(max(np.max(np.asarray(ctx.track.left_edge)[idx, 1]), np.max(np.asarray(ctx.track.right_edge)[idx, 1]), np.max(C[idx, 1])))
        deck_top = road_y + float(br.get("clearance_m") or 5.5) + float(br.get("deck_depth_m") or 1.4)
        bx = np.asarray(C[bi, [0, 2]], dtype=np.float64)
        d_bridge = np.hypot(*(Q - bx).T)
    else:
        d_bridge = np.full(n, 1e9)
    near_bridge = d_bridge < 90.0
    bank = np.where(near_bridge, bank * np.clip((d_bridge - 40.0) / 50.0, 0.0, 1.0), bank)
    # Building / grandstand footprints and the pit corridor stay clear
    foot = _all_footprints(ctx)
    pitP = np.asarray(getattr(ctx.track, "pit_xyz", np.zeros((0, 3))), dtype=np.float64).reshape(-1, 3)
    blockers = list(foot)
    if len(pitP) >= 2:
        blockers.append(sgeom.LineString(pitP[:, [0, 2]]).buffer(0.5 * float(getattr(ctx.track, "pit_width_m", 10.4)) + 4.0))
    block = shapely.union_all(blockers) if blockers else None
    if block is not None:
        shapely.prepare(block)
    us = np.linspace(0.0, 1.0, 7)
    inner_off = -0.5 * OVAL_W
    # lateral positions: from the inner edge (u=0) to the outer edge (u=1)
    lat = inner_off + us * OVAL_W
    pts = Q[:, None, :] + outer_dir[:, None, :] * lat[None, :, None]          # (n, 7, 2)
    flat = pts.reshape(-1, 2)
    gy = _ground(ctx, flat[:, 0], flat[:, 1]).reshape(n, len(us))
    inner_y = gy[:, 0] + 0.06
    surf_y = inner_y[:, None] + bank[:, None] * us[None, :] ** 2
    # never sink below the ground under any lateral sample
    surf_y = np.maximum(surf_y, gy + 0.06)
    if deck_top is not None:
        wgt = np.clip(1.0 - (d_bridge - 32.0) / 70.0, 0.0, 1.0)[:, None]
        surf_y = surf_y * (1.0 - wgt) + np.maximum(surf_y, deck_top) * wgt
    keep = d_race > 31.0
    if block is not None:
        inside = shapely.contains_xy(block, flat[:, 0], flat[:, 1]).reshape(n, len(us)).any(axis=1)
        keep &= ~inside
    # drop short islands
    runs = []
    cur = []
    for a in range(n):
        if keep[a]:
            cur.append(a)
        elif cur:
            runs.append(cur)
            cur = []
    if cur:
        runs.append(cur)
    runs = [r for r in runs if len(r) * OVAL_STEP >= 30.0]
    surf, wall = MeshBuf(), MeshBuf()
    quads = 0
    for run in runs:
        for a, b in zip(run[:-1], run[1:]):
            for m in range(len(us) - 1):
                p00 = np.array([pts[a, m, 0], surf_y[a, m], pts[a, m, 1]])
                p01 = np.array([pts[a, m + 1, 0], surf_y[a, m + 1], pts[a, m + 1, 1]])
                p10 = np.array([pts[b, m, 0], surf_y[b, m], pts[b, m, 1]])
                p11 = np.array([pts[b, m + 1, 0], surf_y[b, m + 1], pts[b, m + 1, 1]])
                shade = CONCRETE if m < len(us) - 2 else CONCRETE_DARK
                # keep the running surface facing up whatever the travel direction
                if float(np.cross(p10 - p00, p11 - p00)[1]) >= 0.0:
                    surf.add_quad(p00, p10, p11, p01, color=shade)
                else:
                    surf.add_quad(p01, p11, p10, p00, color=shade)
                quads += 1
            # outer retaining wall (from the outer edge down into the ground) + parapet, where banked
            ya, yb = surf_y[a, -1], surf_y[b, -1]
            ga, gb = gy[a, -1], gy[b, -1]
            if max(ya - ga, yb - gb) > 0.4:
                oa, ob = pts[a, -1], pts[b, -1]
                _quad2(wall, np.array([oa[0], ga - 0.4, oa[1]]), np.array([ob[0], gb - 0.4, ob[1]]), np.array([ob[0], yb, ob[1]]), np.array([oa[0], ya, oa[1]]), CONCRETE_DARK)
                # parapet 1.0 m, 0.3 m thick, on the outer edge
                ia, ib = oa - outer_dir[a] * 0.3, ob - outer_dir[b] * 0.3
                _quad2(wall, np.array([ia[0], ya, ia[1]]), np.array([ib[0], yb, ib[1]]), np.array([ib[0], yb + 1.0, ib[1]]), np.array([ia[0], ya + 1.0, ia[1]]), CONCRETE)
                _quad2(wall, np.array([ia[0], ya + 1.0, ia[1]]), np.array([ib[0], yb + 1.0, ib[1]]), np.array([ob[0], yb + 1.0, ob[1]]), np.array([oa[0], ya + 1.0, oa[1]]), CONCRETE)
                _quad2(wall, np.array([oa[0], ya, oa[1]]), np.array([ob[0], yb, ob[1]]), np.array([ob[0], yb + 1.0, ob[1]]), np.array([oa[0], ya + 1.0, oa[1]]), CONCRETE)
                # pilasters every 6 m on the outside face
                if a % 2 == 0:
                    po = oa + outer_dir[a] * 0.25
                    hh = ya - ga + 0.4
                    wall.add_box(np.array([po[0], ga - 0.4 + 0.5 * hh, po[1]]), 0.6, hh, 0.6,
                                 math.atan2(t[a, 0], t[a, 1]), color=CONCRETE_DARK)
    ctx.emit("Permanent_Monza_OvalBanking", surf, "Concrete")
    ctx.emit("Permanent_Monza_OvalWall", wall, "Concrete")
    stats["oval"] = {"length_m": round(float(cum[-1]), 1), "built_m": round(sum(len(r) for r in runs) * OVAL_STEP, 1),
                     "runs": len(runs), "quads": quads, "max_bank_m": round(float(bank.max()), 2),
                     "deck_top_y": None if deck_top is None else round(deck_top, 2)}


def build(ctx: Any) -> None:
    stats: dict[str, Any] = {}
    _podium(ctx, stats)
    _oval(ctx, stats)
    ctx.state.setdefault("monza", {}).update(stats)
    print(f"  [venue:monza] {stats}")
