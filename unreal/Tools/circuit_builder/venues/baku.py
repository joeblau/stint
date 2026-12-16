"""Baku bespoke venue structures (W2-baku). Generic architectural forms only: no names, logos or signage.

* Old City wall: a crenellated limestone curtain wall with round towers along the Old City outline (OSM way
  152190481, circuits/baku.ref.geojson role=landmark_wall form=old_city_wall). Where the outline comes closer to
  the track than the side half width + WALL_CLEAR_M (castle section T8-T11) the wall line is pushed out to that
  distance, so the wall stands right behind the barrier and nothing enters the drivable corridor.
* Government block inside the T1-T2 loop: the OSM footprint's rotated rectangle as a sandstone perimeter block
  (courtyard, cornice), a stepped central tower with a short spire on the side facing the square. Overture
  footprints inside that rectangle are claimed (claim_building) so they are not extruded twice.
* Round medieval stone tower (Old City, near T16): the OSM footprint (with its buttress) extruded to its height,
  with a crenellated parapet.
* TecPro walls across the far end of each paved escape road (escape_openings with pave: true).
* Seafront quay: where the Caspian body (water.per_body sea: true, level_m) meets terrain lower than its level
  (the 30 m DSM drags the shore band down towards the old fill level), a limestone quay face from the ground to
  level + 0.6 m along the shoreline within QUAY_REACH_M of the track, so the sea never shows as a floating sheet.
* extra_instances: boulevard park trees (OSM park polygon, role=park) - broadleaf crowns plus palm rows near
  the seafront promenade; the generic instance filters (track clearance, buildings, water) still apply.

All positions come from the ref file / override document (lon/lat); randomness is crc32-seeded.
New mesh names: Permanent_Baku_OldCityWall (Limestone), Permanent_Baku_Landmarks (Facade_BelleEpoque),
Permanent_Baku_LandmarkStone (Limestone), Permanent_Baku_LandmarkRoofs (Concrete),
Temporary_Baku_EscapeTecpro (Tecpro).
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
import shapely.wkb as wkb
from scipy.spatial import cKDTree

from .. import overrides
from ..coords import DATA_DIR
from ..environment import MeshBuf, _add_extruded_wall

MATERIAL_OVERRIDES: dict[str, dict[str, Any]] = {
    "Limestone": {"color": (0.74, 0.66, 0.52), "rough": 0.86, "metal": 0.0},
}

WALL_CLEAR_M = 1.6       # wall inner face >= side half width + this from the nearest centreline station
WALL_H = 7.5             # curtain wall height above the local ground
WALL_T = 2.2             # curtain wall thickness
MERLON_H, MERLON_W, MERLON_GAP = 1.1, 1.4, 1.2
TOWER_EVERY_M = 42.0
TOWER_R, TOWER_H = 3.6, 10.0
GOV_WING_DEPTH = 18.0
GOV_WING_H = 27.0
GOV_TOWER = ((24.0, 18.0, 44.0), (17.0, 13.0, 54.0), (11.0, 8.0, 62.0))   # (along, deep, top) tiers
GOV_SPIRE_H = 8.0
ROUND_TOWER_H = 29.5
QUAY_REACH_M = 900.0
QUAY_COPING_M = 0.6


def _u(*key: Any) -> float:
    return (zlib.crc32("|".join(str(k) for k in key).encode()) & 0xFFFFFFFF) / 4294967296.0


def _ref(ctx: Any) -> dict[str, Any]:
    st = ctx.state.get("baku_ref")
    if st is None:
        p = overrides.ref_path(ctx.cid)
        gj = json.loads(open(p, encoding="utf-8").read()) if p else {"features": []}
        st = {}
        for f in gj.get("features", []):
            pr = f.get("properties") or {}
            st.setdefault(str(pr.get("form") or pr.get("role")), []).append(f)
        ctx.state["baku_ref"] = st
    return st


def _xz(ctx: Any, coords: Any) -> np.ndarray:
    a = np.asarray(coords, dtype=np.float64)[:, :2]
    x, z = ctx.frame.lonlat_to_xz(a[:, 0], a[:, 1])
    return np.c_[np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64)]


def _poly(ctx: Any, form: str) -> sgeom.Polygon | None:
    fs = _ref(ctx).get(form) or []
    if not fs:
        return None
    g = fs[0]["geometry"]
    ring = g["coordinates"][0] if g["type"] == "Polygon" else g["coordinates"]
    p = sgeom.Polygon(_xz(ctx, ring)).buffer(0)
    return p if p.geom_type == "Polygon" else max(getattr(p, "geoms", [p]), key=lambda q: q.area)


def _gy(ctx: Any, x: Any, z: Any) -> np.ndarray:
    x, z = np.atleast_1d(np.asarray(x, dtype=np.float64)), np.atleast_1d(np.asarray(z, dtype=np.float64))
    f = ctx.terrain_y
    if f is not None:
        return np.asarray(f(x, z), dtype=np.float64).reshape(-1)
    return np.asarray(ctx.elev.sample(x, z), dtype=np.float64).reshape(-1)


def _lap(ctx: Any) -> dict[str, Any]:
    st = ctx.state.get("baku_lap")
    if st is None:
        t = ctx.track
        xz = np.asarray(t.center, dtype=np.float64)[:, [0, 2]]
        hw = np.maximum(np.asarray(t.half_width_l, dtype=np.float64), np.asarray(t.half_width_r, dtype=np.float64))
        st = {"xz": xz, "hw": hw, "tree": cKDTree(xz), "y": np.asarray(t.center, dtype=np.float64)[:, 1]}
        ctx.state["baku_lap"] = st
    return st


def _quad(buf: MeshBuf, a, b, c, d, want, color=(1, 1, 1, 1)) -> None:
    a, b, c, d = (np.asarray(p, dtype=np.float64) for p in (a, b, c, d))
    if float(np.dot(np.cross(b - a, c - a), want)) < 0:
        a, b, c, d = a, d, c, b
    w = float(np.linalg.norm(b - a)) * 0.25
    h = float(np.linalg.norm(d - a)) * 0.25
    buf.add_quad(a, b, c, d, (0, 0), (w, 0), (w, h), (0, h), color=color)


def _prism(buf: MeshBuf, poly: sgeom.Polygon, y0: float, y1: float, top: bool = True, color=(1, 1, 1, 1),
           uv_w: float = 22.0, uv_h: float = 24.0) -> None:
    """Vertical walls of every ring of poly from y0 to y1 (outward normals, facade UV tiles) plus an optional cap."""
    poly = shapely.geometry.polygon.orient(poly, 1.0)
    vt = max(0.25, (y1 - y0) / uv_h)
    for ring in [poly.exterior, *poly.interiors]:
        co = list(ring.coords)
        u = 0.0
        for k in range(len(co) - 1):
            (x0, z0), (x1, z1) = co[k], co[k + 1]
            sl = math.hypot(x1 - x0, z1 - z0)
            if sl < 0.05:
                continue
            un = u + sl / uv_w
            buf.add_quad([x1, y0, z1], [x0, y0, z0], [x0, y1, z0], [x1, y1, z1], (un, 0), (u, 0), (u, vt), (un, vt), color)
            u = un
    if top:
        _cap(buf, poly, y1, color)


def _cap(buf: MeshBuf, poly: sgeom.Polygon, y: float, color=(1, 1, 1, 1)) -> None:
    try:
        tg = shapely.constrained_delaunay_triangles(poly)
    except Exception:  # noqa: BLE001
        return
    for t in getattr(tg, "geoms", [tg]):
        if t.is_empty or t.geom_type != "Polygon" or t.area < 1e-4:
            continue
        c = np.asarray(t.exterior.coords, dtype=np.float64)[:3]
        P = np.c_[c[:, 0], np.full(3, y), c[:, 1]]
        if np.cross(P[1] - P[0], P[2] - P[0])[1] < 0:
            P = P[[0, 2, 1]]
        buf.add(P, np.tile([0.0, 1.0, 0.0], (3, 1)), c * 0.1, np.array([0, 1, 2]), np.tile(np.asarray(color, np.float32), (3, 1)))


def _cylinder(buf: MeshBuf, cx: float, cz: float, y0: float, y1: float, r: float, segs: int = 20, cap: bool = True) -> None:
    ang = np.linspace(0, 2 * math.pi, segs + 1)
    ring = np.c_[cx + r * np.cos(ang), cz + r * np.sin(ang)]
    for k in range(segs):
        a, b = ring[k], ring[k + 1]
        mid = 0.5 * (a + b) - np.array([cx, cz])
        _quad(buf, [a[0], y0, a[1]], [b[0], y0, b[1]], [b[0], y1, b[1]], [a[0], y1, a[1]], np.array([mid[0], 0, mid[1]]))
    if cap:
        _cap(buf, sgeom.Polygon(ring[:-1]), y1)


# ---------------------------------------------------------------------------------------------
# claim_building: footprints replaced by the bespoke forms
# ---------------------------------------------------------------------------------------------
def _claim_zones(ctx: Any) -> list[tuple[str, sgeom.Polygon]]:
    z = ctx.state.get("baku_claim")
    if z is None:
        z = []
        gov = _poly(ctx, "government_house")
        if gov is not None:
            z.append(("gov", gov.minimum_rotated_rectangle.buffer(1.5)))
        rt = _poly(ctx, "maiden_tower")
        if rt is not None:
            z.append(("round", rt.buffer(1.5)))
        ctx.state["baku_claim"] = z
    return z


def claim_building(ctx: Any, sp: sgeom.Polygon, row: dict[str, Any]) -> bool:
    c = sp.representative_point()
    for key, zone in _claim_zones(ctx):
        if zone.contains(c) and sp.intersection(zone).area >= 0.6 * sp.area:
            ctx.state.setdefault("baku_claimed", {}).setdefault(key, []).append(str(row.get("id")))
            return True
    return False


# ---------------------------------------------------------------------------------------------
# Old City wall
# ---------------------------------------------------------------------------------------------
def _old_city_wall(ctx: Any, stone: MeshBuf) -> dict[str, Any]:
    fs = _ref(ctx).get("old_city_wall") or []
    if not fs:
        return {"built": False}
    ring = _xz(ctx, fs[0]["geometry"]["coordinates"])
    if np.linalg.norm(ring[0] - ring[-1]) > 0.5:
        ring = np.vstack([ring, ring[:1]])
    # densify to ~1.5 m
    pts = []
    for a, b in zip(ring[:-1], ring[1:]):
        k = max(1, int(math.ceil(np.linalg.norm(b - a) / 1.5)))
        pts += [a + (b - a) * t for t in np.arange(k) / k]
    W = np.asarray(pts)
    lp = _lap(ctx)
    # push samples that are too close to the track outward (away from the nearest station)
    d, j = lp["tree"].query(W, k=min(8, len(lp["xz"])))
    pushed = 0
    for i in range(len(W)):
        for dd, jj in zip(np.atleast_1d(d[i]), np.atleast_1d(j[i])):
            need = float(lp["hw"][jj]) + WALL_CLEAR_M + 0.5 * WALL_T
            if dd < need:
                v = W[i] - lp["xz"][jj]
                n = float(np.linalg.norm(v))
                if n < 1e-6:
                    continue
                W[i] = lp["xz"][jj] + v / n * need
                pushed += 1
    # skip samples inside escape zones (paved escape roads) and inside the pit corridor
    in_esc = ctx.state.get("in_escape_zone")
    keep = np.ones(len(W), dtype=bool)
    if in_esc is not None:
        keep &= np.array([not in_esc(float(x), float(z)) for x, z in W])
    # final clearance check (both centreline branches)
    d2, j2 = lp["tree"].query(W, k=min(8, len(lp["xz"])))
    keep &= np.all(np.atleast_2d(d2) >= lp["hw"][np.atleast_2d(j2)] + WALL_CLEAR_M + 0.5 * WALL_T - 0.05, axis=1)
    gy = _gy(ctx, W[:, 0], W[:, 1])
    nW = len(W)
    t = np.roll(W, -1, axis=0) - np.roll(W, 1, axis=0)
    t /= np.maximum(1e-6, np.linalg.norm(t, axis=1))[:, None]
    nrm = np.c_[-t[:, 1], t[:, 0]]
    seg_n = 0
    s_acc = 0.0
    for i in range(nW):
        k = (i + 1) % nW
        if not (keep[i] and keep[k]):
            continue
        L = float(np.linalg.norm(W[k] - W[i]))
        if L < 0.05 or L > 6.0:
            continue
        r_out = np.array([nrm[i, 0], 0.0, nrm[i, 1]])
        base_i, base_k = min(gy[i], gy[k]) - 0.6, min(gy[i], gy[k]) - 0.6
        p0 = np.array([W[i, 0], base_i, W[i, 1]]) - r_out * 0.5 * WALL_T
        p1 = np.array([W[k, 0], base_k, W[k, 1]]) - r_out * 0.5 * WALL_T
        h = (max(gy[i], gy[k]) - base_i) + WALL_H
        _add_extruded_wall(stone, p0, p1, 0.0, h, WALL_T, r_out, 0.18, s_acc, s_acc + L)
        # merlons on the outer half of the wall walk
        sm = s_acc
        while sm < s_acc + L:
            f0 = (sm - s_acc) / L
            f1 = min(1.0, (sm + MERLON_W - s_acc) / L)
            if f1 - f0 > 0.15:
                a0 = p0 + (p1 - p0) * f0 + r_out * (0.55 * WALL_T)
                a1 = p0 + (p1 - p0) * f1 + r_out * (0.55 * WALL_T)
                _add_extruded_wall(stone, a0, a1, h, h + MERLON_H, 0.45 * WALL_T, r_out, 0.18, sm, sm + MERLON_W)
            sm += MERLON_W + MERLON_GAP
        s_acc += L
        seg_n += 1
    # towers
    towers = 0
    s = 0.0
    next_t = TOWER_EVERY_M * 0.5
    for i in range(nW):
        k = (i + 1) % nW
        L = float(np.linalg.norm(W[k] - W[i]))
        s += L
        if s < next_t:
            continue
        next_t += TOWER_EVERY_M
        if not keep[i]:
            continue
        c = W[i] + nrm[i] * (0.5 * WALL_T + 0.6)
        dd, jj = lp["tree"].query(c, k=min(8, len(lp["xz"])))
        if np.any(np.atleast_1d(dd) - TOWER_R < lp["hw"][np.atleast_1d(jj)] + WALL_CLEAR_M):
            c = W[i] - nrm[i] * (0.5 * WALL_T + 0.6)     # tower on the other face (away from the track)
            dd, jj = lp["tree"].query(c, k=min(8, len(lp["xz"])))
            if np.any(np.atleast_1d(dd) - TOWER_R < lp["hw"][np.atleast_1d(jj)] + WALL_CLEAR_M):
                continue
        if in_esc is not None and in_esc(float(c[0]), float(c[1])):
            continue
        y0 = float(_gy(ctx, c[0], c[1])[0]) - 0.6
        _cylinder(stone, float(c[0]), float(c[1]), y0, y0 + 0.6 + TOWER_H, TOWER_R, segs=18)
        towers += 1
    return {"built": True, "samples": int(nW), "kept": int(keep.sum()), "pushed": int(pushed), "segments": seg_n,
            "length_m": round(s_acc, 1), "towers": towers}


# ---------------------------------------------------------------------------------------------
# Government block (T1-T2 loop)
# ---------------------------------------------------------------------------------------------
def _government_block(ctx: Any, fac: MeshBuf, roofs: MeshBuf) -> dict[str, Any]:
    gov = _poly(ctx, "government_house")
    if gov is None:
        return {"built": False}
    rect = gov.minimum_rotated_rectangle
    co = np.asarray(rect.exterior.coords, dtype=np.float64)[:4]
    lp = _lap(ctx)
    # keep clear of the track corridor (and pit lane) by 12 m
    corr = sgeom.LineString(np.vstack([lp["xz"], lp["xz"][:1]])).buffer(float(lp["hw"].max()) + 12.0)
    pit = getattr(ctx.track, "pit_xyz", None)
    if pit is not None and len(pit) >= 2:
        corr = corr.union(sgeom.LineString(np.asarray(pit, dtype=np.float64)[:, [0, 2]]).buffer(14.0))
    outer = rect.difference(corr)
    if outer.geom_type != "Polygon":
        outer = max(getattr(outer, "geoms", [outer]), key=lambda g: g.area)
    court = rect.buffer(-GOV_WING_DEPTH, join_style="mitre")
    body = outer.difference(court) if not court.is_empty else outer
    gys = _gy(ctx, co[:, 0], co[:, 1])
    y0 = float(gys.min()) - 0.6
    pieces = [body] if body.geom_type == "Polygon" else list(getattr(body, "geoms", []))
    for p in pieces:
        if p.area < 50:
            continue
        _prism(fac, p, y0, y0 + GOV_WING_H, top=False)
        _cap(roofs, p, y0 + GOV_WING_H)
        # cornice / attic set back 1.2 m
        att = p.buffer(-1.2, join_style="mitre")
        for q in ([att] if att.geom_type == "Polygon" else list(getattr(att, "geoms", []))):
            if q.area > 30:
                _prism(roofs, q, y0 + GOV_WING_H, y0 + GOV_WING_H + 2.6)
    # central tower on the long side facing the square/track
    e = [(co[k], co[(k + 1) % 4]) for k in range(4)]
    long_edges = sorted(e, key=lambda ab: -np.linalg.norm(ab[1] - ab[0]))[:2]
    face = min(long_edges, key=lambda ab: float(lp["tree"].query(0.5 * (ab[0] + ab[1]))[0]))
    mid = 0.5 * (face[0] + face[1])
    along = (face[1] - face[0]) / np.linalg.norm(face[1] - face[0])
    inward = np.array(rect.centroid.coords[0]) - mid
    inward /= np.linalg.norm(inward)
    tiers = 0
    for k, (al, dp, top) in enumerate(GOV_TOWER):
        c = mid + inward * (0.5 * dp + 1.5 + 1.5 * k)
        q = sgeom.Polygon([c - along * al / 2 - inward * dp / 2, c + along * al / 2 - inward * dp / 2,
                           c + along * al / 2 + inward * dp / 2, c - along * al / 2 + inward * dp / 2])
        if not q.intersects(corr):
            bot = y0 + (GOV_WING_H if k == 0 else GOV_TOWER[k - 1][2])
            _prism(fac, q, bot if k else y0, y0 + top, top=False)
            _cap(roofs, q, y0 + top)
            tiers += 1
    c = mid + inward * (0.5 * GOV_TOWER[-1][1] + 4.5)
    top = y0 + GOV_TOWER[-1][2]
    roofs.add_cylinder(np.array([c[0], top, c[1]]), np.array([c[0], top + GOV_SPIRE_H, c[1]]), 1.6, 0.15, segs=8)
    return {"built": True, "rect_m": [round(float(np.linalg.norm(co[1] - co[0])), 1), round(float(np.linalg.norm(co[2] - co[1])), 1)],
            "tower_tiers": tiers, "top_y": round(top + GOV_SPIRE_H, 1), "claimed": len(ctx.state.get("baku_claimed", {}).get("gov", []))}


def _round_tower(ctx: Any, stone: MeshBuf) -> dict[str, Any]:
    rt = _poly(ctx, "maiden_tower")
    if rt is None:
        return {"built": False}
    r = np.asarray(rt.exterior.coords, dtype=np.float64)
    y0 = float(_gy(ctx, r[:, 0], r[:, 1]).min()) - 0.6
    h = ROUND_TOWER_H
    _prism(stone, rt, y0, y0 + h, top=False, uv_w=8.0, uv_h=8.0)
    inner = rt.buffer(-1.0)
    if inner.geom_type == "Polygon" and inner.area > 5:
        _cap(stone, inner, y0 + h - 0.2)
        ring = rt.difference(inner)
        for q in ([ring] if ring.geom_type == "Polygon" else list(getattr(ring, "geoms", []))):
            _prism(stone, q, y0 + h, y0 + h + 1.2, top=True, uv_w=8.0, uv_h=8.0)
    else:
        _cap(stone, rt, y0 + h)
    return {"built": True, "area_m2": round(rt.area, 1), "height_m": h, "claimed": len(ctx.state.get("baku_claimed", {}).get("round", []))}


# ---------------------------------------------------------------------------------------------
# TecPro across the far end of the paved escape roads
# ---------------------------------------------------------------------------------------------
def _escape_tecpro(ctx: Any, buf: MeshBuf) -> int:
    n = 0
    lp = _lap(ctx)
    for eo in ctx.overrides.get("escape_openings") or []:
        if not eo.get("pave") or not eo.get("polygon_ll"):
            continue
        P = _xz(ctx, eo["polygon_ll"])
        if len(P) < 4:
            continue
        # far edge = the polygon edge furthest from the track
        edges = [(P[k], P[k + 1]) for k in range(len(P) - 1)]
        far = max(edges, key=lambda ab: float(lp["tree"].query(0.5 * (ab[0] + ab[1]))[0]))
        a, b = far
        dvec = (b - a) / max(1e-6, float(np.linalg.norm(b - a)))
        cen = np.asarray(sgeom.Polygon(P).centroid.coords[0])
        out = 0.5 * (a + b) - cen
        out /= max(1e-6, float(np.linalg.norm(out)))
        a2, b2 = a + out * 1.2, b + out * 1.2
        ya, yb = _gy(ctx, [a2[0], b2[0]], [a2[1], b2[1]])
        r_out = np.array([out[0], 0.0, out[1]])
        _add_extruded_wall(buf, np.array([a2[0], ya - 0.1, a2[1]]), np.array([b2[0], yb - 0.1, b2[1]]), 0.0, 1.2, 0.85, r_out, 0.25, 0.0,
                           float(np.linalg.norm(b2 - a2)))
        n += 1
    return n


def _sea_quay(ctx: Any, stone: MeshBuf) -> dict[str, Any]:
    sea_cfg = [pb for pb in ((ctx.overrides.get("water") or {}).get("per_body") or []) if pb.get("sea") and pb.get("level_m") is not None]
    path = DATA_DIR / ctx.cid / "water.parquet"
    if not sea_cfg or not path.is_file():
        return {"built": False}
    level = float(sea_cfg[0]["level_m"])
    px, pz = ctx.frame.lonlat_to_xz(float(sea_cfg[0]["ll"][0]), float(sea_cfg[0]["ll"][1]))
    pt = sgeom.Point(float(px), float(pz))
    lp = _lap(ctx)
    x0, z0 = lp["xz"].min(axis=0) - 420.0
    x1, z1 = lp["xz"].max(axis=0) + 420.0
    box = sgeom.box(x0, z0, x1, z1)
    polys = []
    for row in pq.read_table(path, columns=["geometry"]).to_pylist():
        g = wkb.loads(row["geometry"])
        for p in ([g] if g.geom_type == "Polygon" else list(getattr(g, "geoms", []))):
            if p.geom_type != "Polygon":
                continue
            c = np.asarray(p.exterior.coords, dtype=np.float64)
            x, z = ctx.frame.lonlat_to_xz(c[:, 0], c[:, 1])
            q = sgeom.Polygon(np.c_[x, z]).buffer(0)
            if q.intersects(box):
                polys.append(q.intersection(box))
    if not polys:
        return {"built": False}
    u = shapely.union_all(polys)
    comp = next((c for c in ([u] if u.geom_type == "Polygon" else list(u.geoms)) if c.buffer(5.0).contains(pt)), None)
    if comp is None:
        return {"built": False}
    ring = np.asarray(comp.exterior.coords, dtype=np.float64)
    pts = []
    for a, b in zip(ring[:-1], ring[1:]):
        k = max(1, int(math.ceil(np.linalg.norm(b - a) / 4.0)))
        pts += [a + (b - a) * t for t in np.arange(k) / k]
    W = np.asarray(pts)
    on_box = (np.abs(W[:, 0] - x0) < 1.0) | (np.abs(W[:, 0] - x1) < 1.0) | (np.abs(W[:, 1] - z0) < 1.0) | (np.abs(W[:, 1] - z1) < 1.0)
    d, _ = lp["tree"].query(W)
    gy = _gy(ctx, W[:, 0], W[:, 1])
    # outward (land side) probe 6 m off the shoreline: quay where that land is below the sea level + coping
    cen = np.asarray(comp.representative_point().coords[0])
    nW = len(W)
    built, length = 0, 0.0
    for i in range(nW):
        k = (i + 1) % nW
        if on_box[i] or on_box[k] or d[i] > QUAY_REACH_M:
            continue
        a, b = W[i], W[k]
        L = float(np.linalg.norm(b - a))
        if L < 0.05 or L > 8.0:
            continue
        t = (b - a) / L
        nrm = np.array([-t[1], t[0]])
        m = 0.5 * (a + b)
        if shapely.contains_xy(comp, *(m + nrm * 3.0)):
            nrm = -nrm               # nrm points to the land
        land = float(_gy(ctx, *(m + nrm * 6.0))[0])
        top = level + QUAY_COPING_M
        if land >= top - 0.05:
            continue
        bot = min(gy[i], gy[k], land) - 0.8
        r_out = np.array([nrm[0], 0.0, nrm[1]])
        p0 = np.array([a[0], bot, a[1]])
        p1 = np.array([b[0], bot, b[1]])
        _add_extruded_wall(stone, p0, p1, 0.0, top - bot, 1.2, r_out, 0.18, length, length + L)
        built += 1
        length += L
    return {"built": True, "level_m": level, "segments": built, "length_m": round(length, 1)}


def build(ctx: Any) -> None:
    stone = MeshBuf()
    fac = MeshBuf()
    roofs = MeshBuf()
    tec = MeshBuf()
    rep = {
        "old_city_wall": _old_city_wall(ctx, stone),
        "government_block": _government_block(ctx, fac, roofs),
        "round_tower": _round_tower(ctx, stone),
        "escape_tecpro": _escape_tecpro(ctx, tec),
        "sea_quay": _sea_quay(ctx, stone),
    }
    ctx.emit("Permanent_Baku_OldCityWall", stone, "Limestone")
    ctx.emit("Permanent_Baku_Landmarks", fac, "Facade_BelleEpoque")
    ctx.emit("Permanent_Baku_LandmarkRoofs", roofs, "Concrete")
    ctx.emit("Temporary_Baku_EscapeTecpro", tec, "Tecpro")
    gov = _poly(ctx, "government_house")
    if gov is not None:
        ctx.state.setdefault("baku_occupied", []).append(gov.minimum_rotated_rectangle)
    ctx.state["baku_report"] = rep
    print("[venue.baku] " + json.dumps(rep, default=float))


def extra_instances(ctx: Any, add: Any, rng: np.random.Generator) -> None:
    """Boulevard park trees: jittered grid in the OSM park polygon, palms on the seaward fringe."""
    park = _poly(ctx, "seaside_boulevard_park")
    if park is None:
        return
    sea = None
    try:
        lv = ctx.state.get("water_union")
        sea = lv
    except Exception:  # noqa: BLE001
        sea = None
    step = 11.0
    x0, z0, x1, z1 = park.bounds
    shapely.prepare(park)
    edge = park.exterior
    n = 0
    for gx in np.arange(x0, x1, step):
        for gz in np.arange(z0, z1, step):
            jx = (2 * _u("baku", "tree", round(gx, 1), round(gz, 1), "x") - 1) * 0.42 * step
            jz = (2 * _u("baku", "tree", round(gx, 1), round(gz, 1), "z") - 1) * 0.42 * step
            x, z = float(gx + jx), float(gz + jz)
            if not shapely.contains_xy(park, x, z):
                continue
            if _u("baku", "tree", round(gx, 1), round(gz, 1), "keep") > 0.62:
                continue
            d_edge = float(edge.distance(sgeom.Point(x, z)))
            palm = d_edge < 14.0 and _u("baku", "tree", round(gx, 1), round(gz, 1), "palm") < 0.55
            yaw = (2 * _u("baku", "tree", round(gx, 1), round(gz, 1), "yaw") - 1) * math.pi
            sc = 0.85 + 0.5 * _u("baku", "tree", round(gx, 1), round(gz, 1), "sc")
            add("Palm" if palm else "Island", x, z, yaw, sc)
            n += 1
    ctx.state["baku_park_trees"] = n
