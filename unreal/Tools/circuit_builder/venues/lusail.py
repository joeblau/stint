"""Lusail bespoke venue content (W2-lusail, 2026-12-14).

The Turn 16 grandstand and trackside instances complement the ranges in circuits/lusail.json.

    Floodlight   Stadium floodlight poles on BOTH sides of the lap (the real circuit has ~1,000 poles), every
                 POLE_SPACING_M per side with the two sides staggered by half a spacing. Each pole stands
                 POLE_BEHIND_M behind the per-segment barrier line of circuits/lusail.json (barriers.offset_*_m +
                 barriers.segments, resolved exactly like environment._barriers), at most POLE_MAX_M from the
                 track edge. Along the pit lane (right side between the pit entry and exit) the pit building
                 carries the lights, so no poles are placed there. circuits/lusail.json sets lamps.enabled false
                 so the generic alternating-side lamp row is not added on top.
    Island/Shrub Trees and planted shrubs from OpenStreetMap natural=tree nodes and natural=tree_row ways
                 (telemetry/reports/season-2026/data/lusail/osm-trees.json, ODbL): about 55 % broadleaf trees
                 (Island), the rest shrubs; rows are sampled every ROW_STEP_M. The generic filters in
                 environment._instances (track clearance, buildings, pit, water) and its 380-per-kind cap apply.

Deterministic: yaw, scale and kind come from crc32 of the OSM id / station index; the shared rng is not drawn.
"""
from __future__ import annotations

import json
import math
import zlib
from pathlib import Path
from typing import Any

import numpy as np
from shapely.geometry import Polygon

from .. import overrides

POLE_SPACING_M = 22.0
POLE_BEHIND_M = 3.0
POLE_MAX_M = 40.0
ROW_STEP_M = 7.0
TREES_FILE = "osm-trees.json"


def build(ctx: Any) -> None:
    """The temporary T16 stand stays straight across the outside of the hairpin.

    The observed leading edge extends past the corner, so an ordinary start/end
    station range would bend the seating into the gravel trap. Feed the estimated
    corners through the same clearance and seating pass as the Main footprint.
    """
    ctx.state["lusail"] = True
    corners = np.array([
        [51.4540069, 25.4834418], [51.4534846, 25.4824462],
        [51.4536929, 25.4823500], [51.4542554, 25.4832976],
    ])
    x, z = ctx.frame.lonlat_to_xz(*corners.T)
    ctx.builder.stand_footprints.append(
        ("lusail-t16", Polygon(np.column_stack((x, z))), {"roof": False, "tiers": 11})
    )


def _u(*key: Any) -> float:
    return (zlib.crc32("|".join(str(k) for k in key).encode()) & 0xFFFFFFFF) / 4294967296.0


def _sides(side: str) -> list[float]:
    return [-1.0, 1.0] if side == "both" else ([-1.0] if side == "left" else [1.0])


def barrier_offsets(ctx: Any) -> dict[float, np.ndarray]:
    """Per-station barrier face offset from each track edge, as environment._barriers resolves it."""
    T = ctx.track
    n = len(T.center)
    bc = ctx.overrides.get("barriers") or {}
    street = bool(ctx.profile.get("street"))
    off = {-1.0: np.full(n, float(bc.get("offset_left_m", 3.6 if street else 7.0))),
           1.0: np.full(n, float(bc.get("offset_right_m", 3.6 if street else 7.0)))}
    xz = np.asarray(T.center, dtype=np.float64)[:, [0, 2]]
    res = overrides.Resolver(T.frame, xz, np.asarray(T.station_s, dtype=np.float64), float(T.lap_length_m))
    for seg in bc.get("segments") or []:
        if "offset_m" not in seg:
            continue
        m = np.asarray(res.mask([seg]), dtype=bool)
        for sd in _sides(seg.get("side", "both")):
            off[sd][m] = float(seg["offset_m"])
    return off


def _pit_side_mask(ctx: Any) -> np.ndarray:
    """Stations whose pit-side edge is within 25 m of the pit lane polyline."""
    T = ctx.track
    n = len(T.center)
    P = np.asarray(getattr(T, "pit_xyz", np.zeros((0, 3))), dtype=np.float64).reshape(-1, 3)
    if len(P) < 2:
        return np.zeros(n, dtype=bool)
    from scipy.spatial import cKDTree
    pt = cKDTree(P[:, [0, 2]])
    edge = np.asarray(T.right_edge, dtype=np.float64)[:, [0, 2]]
    d, _ = pt.query(edge)
    return d < 25.0


def _poles(ctx: Any, add: Any) -> int:
    T = ctx.track
    n = len(T.center)
    s = np.asarray(T.station_s, dtype=np.float64)
    lap = float(T.lap_length_m)
    off = barrier_offsets(ctx)
    pit_r = _pit_side_mask(ctx)
    count = 0
    for sd in (-1.0, 1.0):
        edge = np.asarray(T.left_edge if sd < 0 else T.right_edge, dtype=np.float64)
        rv = np.asarray(T.right_vec, dtype=np.float64)
        start = 0.0 if sd < 0 else 0.5 * POLE_SPACING_M
        for s_m in np.arange(start, lap - 0.5 * POLE_SPACING_M, POLE_SPACING_M):
            i = int(np.searchsorted(s, s_m)) % n
            if sd > 0 and pit_r[i]:
                continue
            if bool(np.asarray(getattr(T, "in_tunnel", np.zeros(n, bool)))[i]):
                continue
            d = min(float(off[sd][i]) + POLE_BEHIND_M, POLE_MAX_M)
            p = edge[i] + rv[i] * (sd * d)
            yaw = math.atan2(-rv[i, 0] * sd, -rv[i, 2] * sd)
            add("Floodlight", float(p[0]), float(p[2]), yaw, 1.0)
            count += 1
    return count


def _trees(ctx: Any, add: Any) -> int:
    from ..coords import DATA_DIR
    p = Path(DATA_DIR) / ctx.cid / TREES_FILE
    if not p.is_file():
        return 0
    doc = json.loads(p.read_text(encoding="utf-8"))
    pts: list[tuple[float, float, str]] = []
    trees = doc.get("trees", [])
    if trees:
        ll = np.asarray([[t[0], t[1]] for t in trees], dtype=np.float64)
        x, z = ctx.frame.lonlat_to_xz(ll[:, 0], ll[:, 1])
        for xi, zi, t in zip(np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64), trees):
            pts.append((float(xi), float(zi), f"n{t[2]}"))
    for row in doc.get("rows", []):
        ll = np.asarray(row["pts"], dtype=np.float64)
        x, z = ctx.frame.lonlat_to_xz(ll[:, 0], ll[:, 1])
        xz = np.c_[np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64)]
        cs = np.r_[0.0, np.cumsum(np.hypot(*np.diff(xz, axis=0).T))]
        for k, t in enumerate(np.arange(0.0, cs[-1] + 1e-6, ROW_STEP_M)):
            pts.append((float(np.interp(t, cs, xz[:, 0])), float(np.interp(t, cs, xz[:, 1])), f"w{row['id']}:{k}"))
    for x, z, key in pts:
        u = _u("lusail-tree", key)
        kind = "Island" if u < 0.55 else "Shrub"
        v = _u("lusail-tree-s", key)
        sc = (0.62 + 0.45 * v) if kind == "Island" else (0.75 + 0.5 * v)
        yaw = (2.0 * _u("lusail-tree-y", key) - 1.0) * math.pi
        add(kind, x, z, yaw, sc)
    return len(pts)


def extra_instances(ctx: Any, add: Any, rng: Any) -> None:
    ctx.state["lusail_poles"] = _poles(ctx, add)
    ctx.state["lusail_tree_candidates"] = _trees(ctx, add)
