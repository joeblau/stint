"""Madrid (Madring) venue module (W2-madrid).

build(ctx) does two things the generic generators cannot express:

1. Earthwork fill. The only open DTM (IGN PNOA MDT05) predates the 2025-26 earthworks. Where
   circuits/madrid.json elevation.control_points lift the road above it to the as-built profile
   (La Monumental banked bowl, a pre-construction pit beside T20-T21), the generic terrain bench only
   LOWERS ground, so the road would sit on a causeway (MAD-11). The emitted terrain grid
   (Permanent_Terrain_Ground and ctx.terrain_y, the same array the later grandstand / pit / instance
   placement samples) is raised to the road's lowest edge - 0.34 m within hw + 11.5 m of the centreline
   (the bench width), fading at 1:2 beyond, and never above any nearby road or pit surface - 0.34 m (the
   bench envelope rule), never inside the declared M-11 underpasses.

   The same fill is applied around the pit / pit-exit lane (pit Y - 0.34 within pit hw + 4 m, 1:2 beyond).

2. Grandstand pads and pit-wall footing. Earthwork platforms under the explicit grandstands[] so every tier
   box (seated by environment._stand at the front-row ground) has ground contact, and the pit wall's faces
   are extended down to the ground where the pit lane runs above the track (MAD-10).

3. M-11 underpass lighting. Under each declared bridges.over_track road deck that covers a declared tunnel
   span, two LED strips run along the track just below the deck girders (Permanent_Madrid_M11TunnelLights,
   TunnelLight material). The name contains 'Tunnel' so QA treats it as tunnel furniture inside the
   declared spans.

Deterministic: no RNG, fixed iteration order.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np
from scipy.spatial import cKDTree

from ..environment import MeshBuf

BENCH_DROP_M = 0.34      # environment.py bench: road surface - 0.34 m
BENCH_REACH_M = 11.5     # full bench within hw + 11.5 m
FILL_SLOPE = 0.5         # 1:2 embankment beyond the bench
MAX_FILL_M = 12.0        # never lift a vertex by more than this
PIT_REACH_M = 4.0        # full pit-lane bench within pit hw + 4 m
WALL_SINK_M = 0.25       # pit-wall footing reaches this far below the ground
STRIP_DROP_M = 0.10      # LED strip top this far below the deck girders
STRIP_W_M = 0.30
STRIP_H_M = 0.08


def _fill_terrain(ctx: Any) -> dict[str, Any]:
    T = ctx.track
    terr = ctx.terrain_y
    buf = ctx.bufs.get("Permanent_Terrain_Ground")
    if terr is None or buf is None or not buf.pos:
        return {"raised_vertices": 0, "reason": "no terrain"}
    pos = buf.pos[0]
    gn = int(terr.gn)
    if len(pos) != gn * gn:
        return {"raised_vertices": 0, "reason": f"unexpected terrain layout {len(pos)} != {gn}^2"}
    xz = np.asarray(T.center, dtype=np.float64)[:, [0, 2]]
    cy = np.asarray(T.center, dtype=np.float64)[:, 1]
    low = np.minimum(cy, np.minimum(np.asarray(T.left_edge)[:, 1], np.asarray(T.right_edge)[:, 1]))
    hw = np.maximum(np.asarray(T.half_width_l), np.asarray(T.half_width_r)).astype(np.float64)
    tun = np.asarray(T.in_tunnel, dtype=bool)
    tree = cKDTree(xz)
    P = pos[:, [0, 2]].astype(np.float64)
    Y = pos[:, 1].astype(np.float64)
    cell = math.hypot(terr.dx, terr.dz)
    reach = float(hw.max()) + BENCH_REACH_M + 2.0 * MAX_FILL_M
    k = min(48, len(xz))
    d, j = tree.query(P, k=k, distance_upper_bound=reach)
    valid = np.isfinite(d)
    jj = np.where(valid, j, 0)
    dd = np.where(valid, d, np.inf)
    # fill demand per (vertex, station): road low - drop, minus the 1:2 fade beyond the bench
    demand = low[jj] - BENCH_DROP_M - FILL_SLOPE * np.maximum(0.0, dd - (hw[jj] + BENCH_REACH_M))
    demand = np.where(valid & ~tun[jj], demand, -np.inf)
    target = demand.max(axis=1)
    # pit lane embankment: the pit/exit lane (heights from the DTM at its own position) can sit above the benched
    # ground beside the track; same rule around the pit polyline (pit Y - 0.34 within pit hw + PIT_REACH_M, 1:2 beyond)
    pit_d = np.asarray(getattr(T, "pit_xyz", np.zeros((0, 3))), dtype=np.float64)
    if len(pit_d) >= 2:
        phw_d = 0.5 * float(getattr(T, "pit_width_m", 10.4) or 10.4)
        dp, jp = cKDTree(pit_d[:, [0, 2]]).query(P, k=min(16, len(pit_d)), distance_upper_bound=phw_d + PIT_REACH_M + 2.0 * MAX_FILL_M)
        okp = np.isfinite(dp)
        jpp = np.where(okp, jp, 0)
        dem_p = pit_d[jpp, 1] - BENCH_DROP_M - FILL_SLOPE * np.maximum(0.0, np.where(okp, dp, np.inf) - (phw_d + PIT_REACH_M))
        target = np.maximum(target, np.where(okp, dem_p, -np.inf).max(axis=1))
    # envelope cap: never above road low - drop of ANY station whose asphalt a triangle at this vertex can reach
    near = valid & (dd <= cell + hw[jj] + 0.5)
    cap = np.where(near, low[jj] - BENCH_DROP_M, np.inf).min(axis=1)
    # declared underpasses: leave the motorway embankment over them untouched
    touch_tun = (valid & tun[jj] & (dd <= hw[jj] + BENCH_REACH_M + 12.0)).any(axis=1)
    # pit lane: never above the pit surface - drop near the pit corridor
    pit = np.asarray(getattr(T, "pit_xyz", np.zeros((0, 3))), dtype=np.float64)
    if len(pit) >= 2:
        ptree = cKDTree(pit[:, [0, 2]])
        phw = 0.5 * float(getattr(T, "pit_width_m", 10.4) or 10.4)
        hits = ptree.query_ball_point(P, r=cell + phw + 1.5)
        pcap = np.array([pit[h, 1].min() - BENCH_DROP_M if h else np.inf for h in hits])
        cap = np.minimum(cap, pcap)
    new = np.minimum(target, cap)
    raise_by = np.clip(new - Y, 0.0, MAX_FILL_M)
    raise_by[touch_tun | ~np.isfinite(raise_by)] = 0.0
    m = raise_by > 0.02
    if not m.any():
        return {"raised_vertices": 0, "max_raise_m": 0.0}
    Y2 = Y + np.where(m, raise_by, 0.0)
    _commit(ctx, Y2)
    return {"raised_vertices": int(m.sum()), "max_raise_m": round(float(raise_by.max()), 2),
            "mean_raise_m": round(float(raise_by[m].mean()), 2)}


def _envelope_cap(ctx: Any, P: np.ndarray) -> np.ndarray:
    """Highest allowed terrain Y per vertex: road low - 0.34 for every station (and pit sample) whose surface a
    terrain triangle at this vertex can reach (bench envelope rule); +inf elsewhere."""
    T = ctx.track
    terr = ctx.terrain_y
    cell = math.hypot(terr.dx, terr.dz)
    xz = np.asarray(T.center, dtype=np.float64)[:, [0, 2]]
    cy = np.asarray(T.center, dtype=np.float64)[:, 1]
    low = np.minimum(cy, np.minimum(np.asarray(T.left_edge)[:, 1], np.asarray(T.right_edge)[:, 1]))
    hw = np.maximum(np.asarray(T.half_width_l), np.asarray(T.half_width_r)).astype(np.float64)
    tree = cKDTree(xz)
    d, j = tree.query(P, k=min(48, len(xz)), distance_upper_bound=cell + float(hw.max()) + 0.5)
    valid = np.isfinite(d)
    jj = np.where(valid, j, 0)
    near = valid & (np.where(valid, d, np.inf) <= cell + hw[jj] + 0.5)
    cap = np.where(near, low[jj] - BENCH_DROP_M, np.inf).min(axis=1)
    pit = np.asarray(getattr(T, "pit_xyz", np.zeros((0, 3))), dtype=np.float64)
    if len(pit) >= 2:
        ptree = cKDTree(pit[:, [0, 2]])
        phw = 0.5 * float(getattr(T, "pit_width_m", 10.4) or 10.4)
        hits = ptree.query_ball_point(P, r=cell + phw + 1.5)
        cap = np.minimum(cap, np.array([pit[h, 1].min() - BENCH_DROP_M if h else np.inf for h in hits]))
    return cap


def _commit(ctx: Any, Y2: np.ndarray) -> None:
    """Write new terrain heights into Permanent_Terrain_Ground and ctx.terrain_y; recompute grid normals."""
    terr = ctx.terrain_y
    buf = ctx.bufs["Permanent_Terrain_Ground"]
    pos = buf.pos[0]
    gn = int(terr.gn)
    pos[:, 1] = Y2.astype(np.float32)
    terr.Y[...] = np.asarray(Y2, dtype=np.float64).reshape(gn, gn)
    gi = np.arange(gn - 1, dtype=np.int64)
    a, b = np.meshgrid(gi, gi, indexing="ij")
    v00 = (a * gn + b).ravel()
    v10, v01 = v00 + 1, v00 + gn
    v11 = v01 + 1
    tris = np.column_stack([v00, v01, v11, v00, v11, v10]).reshape(-1, 3)
    p64 = pos.astype(np.float64)
    fn = np.cross(p64[tris[:, 1]] - p64[tris[:, 0]], p64[tris[:, 2]] - p64[tris[:, 0]])
    nrm = np.zeros_like(p64)
    for c in range(3):
        np.add.at(nrm, tris[:, c], fn)
    ln = np.linalg.norm(nrm, axis=1)
    nrm[ln < 1e-9] = (0.0, 1.0, 0.0)
    nrm /= np.maximum(1e-9, np.linalg.norm(nrm, axis=1))[:, None]
    nrm[nrm[:, 1] < 0] *= -1.0
    buf.norm[0][:, :] = nrm.astype(np.float32)


def _stand_platforms(ctx: Any) -> dict[str, Any]:
    """Earthwork pads under the explicit grandstands[]: environment._grandstands() seats every 6-station module
    at gy = min(ground under its 6 track-edge points, ground under its front-row point) and builds each tier box
    from gy - 0.3 m; where the ground falls away behind the stand (outside of the raised bowl) the rear tiers would
    float. Raise the terrain under each stand footprint (setback - 2 .. setback + depth + one grid cell, same module
    geometry) to the module gy - 0.2 m, fading at 1:2 beyond. Raising the pad can lift the interpolated ground at
    the module's own edge points (coarse grid), so gy is re-evaluated on the padded terrain until it is stable.
    Only raises; never above the road/pit envelope (same rule as the bench)."""
    T = ctx.track
    terr = ctx.terrain_y
    buf = ctx.bufs.get("Permanent_Terrain_Ground")
    if terr is None or buf is None or not buf.pos:
        return {"stands": 0}
    ov = ctx.overrides
    bc = ov.get("barriers") or {}
    street = bool((ov.get("profile") or {}).get("street"))
    off = {-1.0: float(bc.get("offset_left_m", 3.6 if street else 7.0)), 1.0: float(bc.get("offset_right_m", 3.6 if street else 7.0))}
    xz = np.asarray(T.center, dtype=np.float64)[:, [0, 2]]
    n = len(xz)
    tree = cKDTree(xz)
    rv = np.asarray(T.right_vec, dtype=np.float64)[:, [0, 2]]
    le = np.asarray(T.left_edge, dtype=np.float64)[:, [0, 2]]
    re = np.asarray(T.right_edge, dtype=np.float64)[:, [0, 2]]
    pos = buf.pos[0]
    P = pos[:, [0, 2]].astype(np.float64)
    Y0 = pos[:, 1].astype(np.float64)
    cell = math.hypot(terr.dx, terr.dz)
    stands = []
    for st in ov.get("grandstands") or []:
        if st.get("footprint_id") or "from" not in st or "to" not in st:
            continue
        try:
            ends = []
            for key in ("from", "to"):
                a_ = st[key]
                if isinstance(a_, dict) and "ll" in a_:
                    x, z = ctx.frame.lonlat_to_xz(float(a_["ll"][0]), float(a_["ll"][1]))
                    ends.append(int(tree.query([float(x), float(z)])[1]))
                else:
                    ends.append(int(np.argmin(np.abs(np.asarray(T.station_s) - float(a_)))))
        except Exception:  # noqa: BLE001
            continue
        i0, i1 = ends
        run = np.array([(i0 + k) % n for k in range(((i1 - i0) % n) + 1)])
        sd = 1.0 if st.get("side", "left") == "right" else -1.0
        setback = float(st.get("setback_m", off[sd] + 2.5))
        depth = (int(st.get("tiers", 6)) - 1) * 2.1 + 2.2
        E = (re if sd > 0 else le)[run]
        W = rv[run] * sd
        W /= np.maximum(1e-9, np.linalg.norm(W, axis=1))[:, None]
        rt = cKDTree(E)
        dd, k = rt.query(P, distance_upper_bound=setback + depth + 3 * cell + 40.0)
        ok = np.isfinite(dd)
        kk = np.where(ok, k, 0)
        lat = np.einsum("ij,ij->i", P - E[kk], W[kk])
        tdir = np.zeros_like(W)
        tdir[1:-1] = E[2:] - E[:-2]
        tdir[0], tdir[-1] = E[1] - E[0], E[-1] - E[-2]
        tdir /= np.maximum(1e-9, np.linalg.norm(tdir, axis=1))[:, None]
        along = np.einsum("ij,ij->i", P - E[kk], tdir[kk])
        over = np.where(kk == 0, np.maximum(0.0, -along), 0.0) + np.where(kk == len(run) - 1, np.maximum(0.0, along), 0.0)
        back = setback + depth + cell
        d_out = np.maximum(0.0, lat - back) + np.maximum(0.0, over - cell)
        sel = ok & (lat >= setback - 2.0)
        # module chunks exactly as environment._grandstands: run[c0:c0+6] every 5 stations
        chunks = [np.arange(c0, min(len(run), c0 + 6)) for c0 in range(0, len(run) - 1, 5)]
        chunks = [c for c in chunks if len(c) >= 2]
        stands.append({"name": st.get("name"), "run": run, "E": E, "W": W, "setback": setback, "kk": kk, "d_out": d_out,
                       "sel": sel, "chunks": chunks})
    if not stands:
        return {"stands": []}
    cap = _envelope_cap(ctx, P)
    Ycur = Y0.copy()
    it_log = []
    for it in range(14):
        Ynew = Ycur.copy()
        for sdat in stands:
            E, W, chunks = sdat["E"], sdat["W"], sdat["chunks"]
            tgt_st = np.full(len(E), -np.inf)
            for c in chunks:
                edge = E[c]
                w = W[c].mean(axis=0)
                w /= max(1e-9, float(np.hypot(*w)))
                F = edge.mean(axis=0) + w * (sdat["setback"] + 1.1)
                gy = float(min(np.min(terr(edge[:, 0], edge[:, 1])), float(terr(F[0], F[1])[0])))
                tgt_st[c] = np.maximum(tgt_st[c], gy - 0.1)
            tgt = tgt_st[sdat["kk"]] - FILL_SLOPE * sdat["d_out"]
            m = sdat["sel"] & (tgt > Ynew)
            Ynew = np.where(m, tgt, Ynew)
        Ynew = np.maximum(Ycur, np.minimum(Ynew, cap))
        delta = float(np.max(Ynew - Ycur))
        it_log.append(round(delta, 3))
        if delta < 0.005:
            break
        _commit(ctx, Ynew)
        Ycur = Ynew
    raised = Ycur - Y0
    return {"stands": [s_["name"] for s_ in stands], "iterations": it_log, "raised_vertices": int((raised > 0.01).sum()),
            "max_raise_m": round(float(raised.max()), 2)}


def _pit_wall_footing(ctx: Any) -> dict[str, Any]:
    """environment._pit_lane() extrudes the pit wall from the pit-lane centre height (0 .. 1.15 m). Where the pit lane
    runs above the track (main straight s ~100-200, the climbing exit lane) the track-side face hangs above the
    benched ground between the two surfaces. Lower each wall face's bottom edge to the (filled) terrain - 0.25 m
    so the wall stands on a concrete footing (MAD-10). Faces only (top caps untouched); never raises."""
    buf = ctx.bufs.get("Permanent_Track_PitWall")
    terr = ctx.terrain_y
    if buf is None or terr is None or not buf.pos:
        return {"lowered_vertices": 0}
    moved, dmax = 0, 0.0
    for k, p in enumerate(buf.pos):
        if len(p) != 4 or float(np.ptp(p[:, 1])) < 0.5:
            continue  # top cap / anything that is not a wall face quad
        bot = np.argsort(p[:, 1], kind="stable")[:2]
        gy = np.asarray(terr(p[bot, 0].astype(np.float64), p[bot, 2].astype(np.float64)), dtype=np.float64)
        ny = np.minimum(p[bot, 1].astype(np.float64), gy - WALL_SINK_M)
        d = p[bot, 1] - ny
        if float(d.max()) > 0.01:
            p[bot, 1] = ny.astype(np.float32)
            moved += int((d > 0.01).sum())
            dmax = max(dmax, float(d.max()))
            # face stays vertical: keep the quad normal (horizontal) but re-derive it from the new corners
            nn = np.cross(p[1] - p[0], p[2] - p[0]).astype(np.float64)
            ln = float(np.linalg.norm(nn))
            if ln > 1e-7:
                buf.norm[k][:, :] = (nn / ln).astype(np.float32)
    return {"lowered_vertices": moved, "max_drop_m": round(dmax, 2)}


def _tunnel_lights(ctx: Any) -> dict[str, Any]:
    T = ctx.track
    spans = [sp for sp in (getattr(T, "tunnel_spans", None) or []) if sp.get("explicit", True)]
    decks = [o for o in (getattr(T, "overpasses", None) or []) if o.get("source") == "override" and o.get("kind") == "road"]
    if not spans or not decks:
        return {"strips": 0}
    s = np.asarray(T.station_s, dtype=np.float64)
    lap = float(T.lap_length_m)
    n = len(s)
    c = np.asarray(T.center, dtype=np.float64)
    top = np.maximum(c[:, 1], np.maximum(np.asarray(T.left_edge)[:, 1], np.asarray(T.right_edge)[:, 1]))
    rv = np.asarray(T.right_vec, dtype=np.float64)
    tg = np.asarray(T.tangent, dtype=np.float64)
    hwl, hwr = np.asarray(T.half_width_l), np.asarray(T.half_width_r)
    buf = MeshBuf()
    strips = 0

    def ring(a: float, b: float) -> np.ndarray:
        a, b = a % lap, b % lap
        return ((s >= a) & (s <= b)) if a <= b else ((s >= a) | (s <= b))

    for o in decks:
        so, w = float(o["s"]), float(o.get("width_m") or 12.0)
        clr = float(o.get("clearance_m") or 5.5)
        foot = ring(so - 0.5 * w - 2.0, so + 0.5 * w + 2.0)
        under = float(top[foot].max()) + clr if foot.any() else None
        if under is None:
            continue
        cover = np.zeros(n, dtype=bool)
        for sp in spans:
            cover |= ring(float(sp["s0"]), float(sp["s1"]))
        run = np.flatnonzero(ring(so - 0.5 * w + 1.0, so + 0.5 * w - 1.0) & cover)
        if len(run) < 2:
            continue
        # order along the lap from the deck start
        order = np.argsort((s[run] - (so - 0.5 * w)) % lap)
        run = run[order]
        for side in (-1.0, 1.0):
            off = np.where(side < 0, -(hwl[run] - 0.8), hwr[run] - 0.8)
            pts = c[run] + rv[run] * off[:, None]
            for k in range(len(run) - 1):
                p0, p1 = pts[k], pts[k + 1]
                mid = 0.5 * (p0 + p1)
                d = p1 - p0
                ln = float(math.hypot(d[0], d[2]))
                if ln < 0.2:
                    continue
                yaw = math.atan2(d[0], d[2])
                y = under - STRIP_DROP_M - 0.5 * STRIP_H_M
                buf.add_box(np.array([mid[0], y, mid[2]]), STRIP_W_M, STRIP_H_M, ln + 0.05, yaw, color=(1.0, 0.92, 0.72, 1.0))
            strips += 1
    if not buf.empty():
        ctx.emit("Permanent_Madrid_M11TunnelLights", buf, "TunnelLight")
    return {"strips": strips}


# Hospitality pavilions on the inside of the banked bowl (generic low glass-and-panel blocks, no branding):
# (lon, lat) centre ~32 m inside the centreline, aligned with the track tangent; length x depth x height.
HOSPITALITY = (
    ((-3.6240102, 40.4803185), 36.0, 16.0, 7.5),
    ((-3.6233153, 40.4803151), 36.0, 16.0, 7.5),
    ((-3.6227275, 40.4799207), 36.0, 16.0, 7.5),
)


def _hospitality(ctx: Any) -> dict[str, Any]:
    T = ctx.track
    terr = ctx.terrain_y
    xz = np.asarray(T.center, dtype=np.float64)[:, [0, 2]]
    tree = cKDTree(xz)
    hw = np.maximum(np.asarray(T.half_width_l), np.asarray(T.half_width_r))
    body, roof = MeshBuf(), MeshBuf()
    built = []
    for (lon, lat), L, D, H in HOSPITALITY:
        x, z = ctx.frame.lonlat_to_xz(lon, lat)
        c = np.array([float(x), float(z)])
        _, i = tree.query(c)
        t = np.asarray(T.tangent, dtype=np.float64)[int(i)][[0, 2]]
        t /= max(1e-9, float(np.hypot(*t)))
        r = np.array([t[1], -t[0]])
        pts = np.array([c + t * a * 0.5 * L + r * b * 0.5 * D for a in (-1, 0, 1) for b in (-1, 0, 1)])
        # keep clear of the road envelope (hw + 3 m)
        dmin, jn = tree.query(pts)
        if np.any(dmin < hw[jn] + 3.0):
            continue
        g = terr(pts[:, 0], pts[:, 1]) if terr is not None else ctx.elev.sample(pts[:, 0], pts[:, 1])
        base = float(np.min(g)) - 0.3
        top = float(np.max(g)) + H
        yaw = math.atan2(t[0], t[1])
        body.add_box(np.array([c[0], 0.5 * (base + top), c[1]]), D, top - base, L, yaw, color=(0.86, 0.87, 0.88, 1.0))
        roof.add_box(np.array([c[0], top + 0.2, c[1]]), D + 2.0, 0.4, L + 2.0, yaw, color=(0.95, 0.95, 0.96, 1.0))
        built.append([round(float(c[0]), 1), round(float(c[1]), 1), round(top - base, 1)])
    if not body.empty():
        ctx.emit("Permanent_Madrid_Landmark_Hospitality", body, "GlassDark")
        ctx.emit("Permanent_Madrid_Landmark_HospitalityRoof", roof, "Concrete")
    return {"pavilions": built}


def build(ctx: Any) -> None:
    fill = _fill_terrain(ctx)
    pads = _stand_platforms(ctx)
    wall = _pit_wall_footing(ctx)
    lights = _tunnel_lights(ctx)
    hosp = _hospitality(ctx)
    ctx.state["madrid"] = {"fill": fill, "stand_pads": pads, "pit_wall": wall, "lights": lights, "hospitality": hosp}
    print(f"[venue:madrid] earthwork fill {fill}; grandstand pads {pads}; pit wall footing {wall}; M-11 underpass lights {lights}; bowl hospitality {hosp}")
