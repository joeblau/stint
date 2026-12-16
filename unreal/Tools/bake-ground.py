# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy", "scipy", "rasterio", "pyproj", "shapely"]
# ///
"""Build trackside surfaces and instance transforms in the exact coordinate frame of each venue.

    uv run unreal/Tools/bake-ground.py                         all circuits, canonical outputs
    uv run unreal/Tools/bake-ground.py --only monza spielberg   merge two circuits into the canonical outputs
    uv run unreal/Tools/bake-ground.py --only monza --scratch build/track-audit/monza/stage

Outputs                    canonical                                   --scratch DIR
    Ground.glb             build/cinema/art/Ground.glb                 DIR/Ground.glb
    instance batches       unreal/StintUE5/Content/StintLand/<Stem>.bin  DIR/StintLand/<Stem>.bin
Ground.glb holds the shared prototypes (Post, Tuft, Fir/Spruce/Broadleaf Near/Far) plus
Shoulder_<Stem> and Land_<Stem> for every circuit. With --only the target Ground.glb is merged:
the named circuits' meshes are replaced and every other mesh is copied unchanged (a missing target
starts empty). Files are replaced atomically and the merge holds a lock on <target>.lock.

Inputs per circuit, from unreal/Assets/<cid>/ (or --assets DIR/<cid>/): <Stem>Venue.glb,
<Stem>Road.bin (5 float32 per station: leftX, leftZ, rightX, rightZ, centerY), <Stem>Pit.bin
(4 float32 per sample: x, y, z, pitStartStation), optional <Stem>Bank.bin (3 float32 per station:
leftY, rightY, bank_rad), the track manifest, and the circuit overrides
(circuit_builder/circuits/<cid>.json): vegetation{forest, forest_step_m, conifer_share, species,
palms, tree_source, exclude_polygons_ll}, aprons{surface, gravel_prior}, runoff[] and
bridges{track_on_bridge, crossover.upper}.

Shoulder_<Stem> is one primitive. Its first 2 * stations * 6 vertices are the top surface in
(side, station, band) order: side 0 left, side 1 right, bands at BANDS * apron width from the road
edge. Skirt vertices follow as (top, bottom) pairs. UV0 is (metres from the road edge, surface:
+1 grass, -1 gravel, 0 paved). The inner edge sits 2 cm below the asphalt edge (Bank.bin left/right
Y when present). The shoulder falls away from the inner edge to drape its outer edge onto the
conformed Land_<Stem>, and a vertical skirt reaches into the land where a gap of more than SKIRT_GAP
remains. Where a shoulder would cover another part of the circuit at a different height its outer
edge is pulled in. Land_<Stem> keeps environment.py's regular grid, triangle split and holes; only
heights change (one linear programme: lowered under the asphalt, pit lane and shoulders, raised
toward the shoulder outer edge with an embankment that fades over BLEND_M).
"""

import argparse
import contextlib
import fcntl
import json
import os
import struct
import sys
import warnings
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import rasterio
import shapely
from scipy.ndimage import binary_closing, binary_opening, gaussian_filter1d, minimum_filter1d
from scipy.spatial import cKDTree

from circuit_builder import overrides
from circuit_builder.underpass import supported_height
from miami_glb import GLB

ROOT = Path(__file__).resolve().parents[2]
ART = ROOT / "build/cinema/art"
DATA = ROOT / "telemetry/reports/season-2026/data"
LAND = ROOT / "unreal/StintUE5/Content/StintLand"
ASSETS = ROOT / "unreal/Assets"
warnings.filterwarnings("ignore", category=rasterio.errors.NotGeoreferencedWarning)

# Shoulder bands as fractions of the apron width (UV0.x = metres from the road edge).
BANDS = np.array([0, 0.08, 0.22, 0.45, 0.70, 1.0])
# Terrain clearances below the asphalt / pit lane, the shoulder interior and the shoulder outer edge.
ROAD_CLEARANCE = 0.105
SHOULDER_CLEARANCE = 0.04
EDGE_CLEARANCE = 0.02
# Raise land to within these distances below its clearance under the shoulder rows, the outer edge,
# land vertices under the shoulder and land vertices under the asphalt or pit lane.
INNER_WINDOW = 0.10
EDGE_WINDOW = 0.03
SHOULDER_WINDOW = 0.06
UNDER_WINDOW = 0.15
UNDER_MOBILITY = 0.05
# Embankment beyond the outer edge: raise targets fade out over BLEND_M.
BLEND_M = 6.0
BLEND_AT = (1.5, 3.0, 4.5)
# The shoulder falls away from the inner edge (band c drops drape * BANDS[c]) to follow the land, by at
# most DRAPE_MAX_OPEN and a DRAPE_SLOPE cross fall; where a barrier stands on it, down to the barrier
# base or DRAPE_MAX_BARRIER, whichever is lower.
# A skirt covers what remains.
DRAPE_MAX_OPEN = 1.5
DRAPE_SLOPE = 0.35
DRAPE_MAX_BARRIER = 0.35
BARRIER_NEAR = 3.0
BARRIER_HEIGHT_TOL = 0.25
BARRIER_MESHES = ("Temporary_Track_Barriers_Armco", "Temporary_Track_Barriers_Concrete", "Temporary_Track_Tecpro")
SKIRT_GAP = 0.05
# A shoulder stops OVERLAP_MARGIN short of another part of the circuit (more than OVERLAP_STATIONS
# away along the lap) whose surface differs in height by more than OVERLAP_DY; it keeps >= TRIM_MIN.
OVERLAP_STATIONS = 12
OVERLAP_DY = 0.15
OVERLAP_MARGIN = 0.5
TRIM_MIN = 0.15
DECK_SHOULDER_M = 0.6  # shoulder kept on deck stations (= deck slab overhang in environment.py)
SKIRT_EMBED = 0.15
# Linear programme costs: per metre of land movement (divided by mobility), per metre of gap left at
# a lower bound, and per metre the outer edge drops.
GAP_COST = 100.0
DRAPE_COST_OPEN = 2.0
DRAPE_COST_BARRIER = 20.0
# Tufts stay this far outside the asphalt (Road.bin edges) and the pit lane.
TUFT_CLEARANCE = 0.30
TUFT_MARGIN = 0.05
TUFT_HALF_WIDTH = 0.535  # lateral half extent of the Tuft prototype at scale 1
RUNOFF_KIND = {"grass": 1.0, "gravel": -1.0, "sadu": 0.0, "asphalt": 0.0, "painted": 0.0}  # sadu = painted run-off
TREE_KIND = {"fir": "Fir", "spruce": "Spruce", "conifer": "Conifer", "broadleaf": "Broadleaf"}


# --------------------------------------------------------------------------------------------
# Inputs
# --------------------------------------------------------------------------------------------


def scene(path):
    wanted = {
        "Permanent_Track_PitLane",
        "Permanent_Track_EscapeLanes",
        "Permanent_Track_Aprons",
        "Permanent_Terrain_Ground",
        "Temporary_Track_Barriers_Armco",
        "Temporary_Track_Barriers_Concrete",
        "Temporary_Track_Tecpro",
        "Temporary_Grandstands",
        "Temporary_Paddock_Complex",
        "Temporary_Track_CatchFences",
        "Temporary_PedestrianBridges",
        "Permanent_Water",
    }
    indexed = {"Permanent_Terrain_Ground": "terrain_indices", "Permanent_Water": "water_indices"}
    out = {}
    with path.open("rb") as f:
        size = struct.unpack_from("<I", f.read(20), 12)[0]
        doc = json.loads(f.read(size))
        start = f.tell() + 8
        for mesh in doc["meshes"]:
            name = mesh["name"]
            if name.endswith("_PitTunnel_Box"):
                indexed[name] = "pit_box_indices"
                wanted.add(name)
            if name not in wanted and not name.startswith("Permanent_Buildings_"):
                continue
            p = mesh["primitives"][0]
            a = doc["accessors"][p["attributes"]["POSITION"]]
            v = doc["bufferViews"][a["bufferView"]]
            assert a["componentType"] == 5126 and "byteStride" not in v
            f.seek(start + v.get("byteOffset", 0) + a.get("byteOffset", 0))
            out[name] = np.fromfile(f, "<f4", a["count"] * 3).reshape(-1, 3).astype(float)
            if name in indexed and "indices" in p:
                a = doc["accessors"][p["indices"]]
                v = doc["bufferViews"][a["bufferView"]]
                f.seek(start + v.get("byteOffset", 0) + a.get("byteOffset", 0))
                out[indexed[name]] = np.fromfile(
                    f, {5121: "<u1", 5123: "<u2", 5125: "<u4"}[a["componentType"]], a["count"]
                ).astype(np.int64)
    return out


def read_pit(path):
    raw = np.fromfile(path, "<f4")
    assert raw.size * 4 == path.stat().st_size and raw.size % 4 == 0, (path, raw.size)
    # x, y, z, pitStartStation per sample (track.py write_track_binaries).
    return raw.reshape(-1, 4).astype(float)


def read_bank(path, stations):
    if not path.is_file():
        return None
    raw = np.fromfile(path, "<f4")
    if raw.size != stations * 3:
        print(path.name, "ignored: expected", stations * 3, "float32, found", raw.size, flush=True)
        return None
    return raw.reshape(-1, 3).astype(float)


def ground_config(cid):
    doc = overrides.load(cid)
    veg = doc.get("vegetation") or {}
    aprons = doc.get("aprons") or {}
    bridges = doc.get("bridges") or {}
    decks = [{"from": b["from"], "to": b["to"]} for b in bridges.get("track_on_bridge") or []]
    upper = (bridges.get("crossover") or {}).get("upper")
    if upper:
        decks.append({"from": upper["from"], "to": upper["to"]})
    return SimpleNamespace(
        cid=cid,
        forest=bool(veg.get("forest", False)) and veg.get("tree_source", "auto") != "none",
        forest_step=float(veg.get("forest_step_m", 6.7)),
        conifer_share=float(veg.get("conifer_share", 0.0)),
        species={k: float(v) for k, v in (veg.get("species") or {}).items()},
        palms=bool(veg.get("palms", False)),
        exclude=[list(r) for r in veg.get("exclude_polygons_ll") or []],
        paved=aprons.get("surface", "classified") == "paved",
        gravel_prior=bool(aprons.get("gravel_prior", False)),
        apron_m=(aprons.get("left_m"), aprons.get("right_m")),
        runoff=list(doc.get("runoff") or []),
        decks=decks,
    )


def conifer_split(cfg):
    """Probability of a conifer and the (Fir, Spruce) split for the forest scatter.

    vegetation.species weights win over conifer_share when they name a tree this baker draws
    (fir, spruce, conifer, broadleaf); other species, such as palm, are placed by environment.py.
    """
    weights = {TREE_KIND[k]: v for k, v in cfg.species.items() if k in TREE_KIND and v > 0}
    if not weights:
        return cfg.conifer_share, (0.73, 0.27)
    fir = weights.get("Fir", 0.0) + 0.73 * weights.get("Conifer", 0.0)
    spruce = weights.get("Spruce", 0.0) + 0.27 * weights.get("Conifer", 0.0)
    conifer = fir + spruce
    share = conifer / sum(weights.values())
    return share, ((fir / conifer, spruce / conifer) if conifer > 0 else (0.73, 0.27))


def exclusion(cfg, origin):
    """Point test for vegetation.exclude_polygons_ll in the venue frame (+X east, +Z south)."""
    polygons = []
    for ring in cfg.exclude:
        lon, lat = np.asarray(ring, float)[:, :2].T
        x = (lon - origin["longitude"]) * origin["lonMetersPerDeg"]
        z = -(lat - origin["latitude"]) * origin["latMetersPerDeg"]
        polygons.append(shapely.Polygon(np.column_stack((x, z))).buffer(0))
    if not polygons:
        return lambda xz: np.zeros(len(xz), bool)
    union = shapely.union_all(polygons)
    shapely.prepare(union)
    return lambda xz: shapely.contains_xy(union, xz[:, 0], xz[:, 1]) if len(xz) else np.zeros(0, bool)


def lap_resolver(cid, manifest, center):
    """overrides.Resolver over the Road.bin edge midline, arc length scaled to the manifest lap."""
    o = manifest["origin"]
    frame = overrides.ManifestFrame(cid, o["latitude"], o["longitude"], o["latMetersPerDeg"], o["lonMetersPerDeg"])
    seg = np.hypot(*(np.roll(center, -1, axis=0) - center).T)
    s = np.concatenate([[0.0], np.cumsum(seg[:-1])])
    lap = float(seg.sum())
    target = manifest.get("lapLengthMeters")
    if target:
        s, lap = s * (float(target) / lap), float(target)
    return overrides.Resolver(frame, center, s, lap)


def apron_ribbon(geo, road, bank, cfg):
    """(2 sides, stations, inner/outer, xyz) shoulder footprint; side 0 is left.

    Uses environment.py's Permanent_Track_Aprons ribbon (closed, 2 vertices per station). The
    inner edge height is the asphalt edge minus 2 cm, taken from Bank.bin when present.
    """
    n = len(road)
    rib = geo.get("Permanent_Track_Aprons")
    if rib is not None and len(rib) == 2 * (n + 1) * 2:
        rib = rib.reshape(2, n + 1, 2, 3)[:, :n]
        inner = np.stack([rib[0, :, 1], rib[1, :, 0]])
        outer = np.stack([rib[0, :, 0], rib[1, :, 1]])
    else:
        # Layout changed: rebuild the footprint from the road edges and the apron widths.
        left = np.column_stack((road[:, 0], road[:, 4] - 0.02, road[:, 1]))
        right = np.column_stack((road[:, 2], road[:, 4] - 0.02, road[:, 3]))
        across = right - left
        across[:, 1] = 0
        across /= np.maximum(np.linalg.norm(across, axis=1)[:, None], 1e-6)
        default = 4.2 if overrides.profile(cfg.cid).get("street") else 7.5
        widths = [float(w) if w is not None else default for w in cfg.apron_m]
        inner = np.stack([left, right])
        outer = np.stack([left - across * widths[0], right + across * widths[1]]) - [0, 0.01, 0]
        print(cfg.cid, "apron ribbon layout changed; rebuilt from Road.bin", flush=True)
    inner, outer = inner.copy(), outer.copy()
    if bank is not None:
        drop = outer[:, :, 1] - inner[:, :, 1]
        inner[0, :, 1], inner[1, :, 1] = bank[:, 0] - 0.02, bank[:, 1] - 0.02
        outer[:, :, 1] = inner[:, :, 1] + drop
    return inner, outer


class Aerial:
    def __init__(self, cid):
        # newest cache = the one the last build_circuit run used (a national ortho raises the size, so a stale
        # ortho_2048_v1 can sit next to ortho_8192_v1; directory order is arbitrary)
        path = max((ROOT / "build/geospatial" / cid).glob("ortho_*_v1.json"), key=lambda q: q.stat().st_mtime)
        bounds = json.loads(path.read_text())
        self.lo = np.array([bounds["x_min"], bounds["z_min"]])
        self.span = np.array([bounds["x_max"], bounds["z_max"]]) - self.lo
        with rasterio.open(
            ART / "SpaOrtho.jpg" if cid == "spafrancorchamps" else path.with_suffix(".jpg")
        ) as src:
            self.rgb = src.read([1, 2, 3]).transpose(1, 2, 0)
        self.detailed = cid == "spafrancorchamps" or "Sentinel" not in bounds["source_desc"]

    def sample(self, xz):
        ij = np.clip(((xz - self.lo) / self.span * self.rgb.shape[0]).astype(int), 0, self.rgb.shape[0] - 1)
        return self.rgb[ij[..., 1], ij[..., 0]].astype(float)


# --------------------------------------------------------------------------------------------
# Land grid
# --------------------------------------------------------------------------------------------


class Terrain:
    """environment.py's n x n land grid: vertex k = j * n + i (i along +X, j along +Z).

    Quad (i, j) is split into (k, k + n, k + n + 1) and (k, k + n + 1, k + 1); quads missing from
    the index buffer (tunnel cut-outs) stay missing.
    """

    def __init__(self, grid, indices):
        self.grid = grid
        self.tri = indices.reshape(-1, 3)
        self.n = int(round(np.sqrt(len(grid))))
        assert self.n * self.n == len(grid)
        self.lo = grid[0, [0, 2]].copy()
        self.cell = (grid[-1, [0, 2]] - self.lo) / (self.n - 1)
        self.quad = np.zeros(len(grid), bool)
        self.quad[self.tri.min(axis=1)] = True
        self.used = np.zeros(len(grid), bool)
        self.used[self.tri.ravel()] = True

    def uv(self, xz):
        return (np.asarray(xz, float) - self.lo) / self.cell

    def locate(self, xz):
        n = self.n
        uv = self.uv(xz)
        ij = np.clip(np.floor(uv).astype(int), 0, n - 2)
        u, v = (uv - ij).T
        k = ij[:, 1] * n + ij[:, 0]
        ok = (uv >= -1e-6).all(1) & (uv <= n - 1 + 1e-6).all(1) & self.quad[k]
        verts = np.column_stack((k, k + np.where(u > v, 1, n), k + n + 1))
        weights = np.clip(np.column_stack((1.0 - np.maximum(u, v), abs(u - v), np.minimum(u, v))), 0.0, 1.0)
        return verts, weights, ok

    def height(self, xz, h=None):
        h = self.grid[:, 1] if h is None else h
        verts, weights, ok = self.locate(np.asarray(xz, float).reshape(-1, 2))
        return np.where(ok, (h[verts] * weights).sum(1), np.nan)


def terrain_height(grid, xz):
    # Use the two exact triangles emitted by environment.py, even where the
    # road bench is lower than the source elevation model.
    n = int(np.sqrt(len(grid)))
    xyz = grid.reshape(n, n, 3)
    uv = (xz - grid[0, [0, 2]]) / (grid[-1, [0, 2]] - grid[0, [0, 2]]) * (n - 1)
    ij = np.clip(uv.astype(int), 0, n - 2)
    i, j = ij.T
    u, v = (uv - ij).T
    h = xyz[:, :, 1]
    return (
        (1 - np.maximum(u, v)) * h[j, i]
        + np.minimum(u, v) * h[j + 1, i + 1]
        + np.maximum(u - v, 0) * h[j, i + 1]
        + np.maximum(v - u, 0) * h[j + 1, i]
    )


def surface_probes(land, rows, closed, clearance, window=None, inside_window=np.nan):
    """Probe points that bound (land - surface) over a quad strip.

    rows (S, C, 3) are the strip vertices (quads join station s to s + 1 and column c to c + 1;
    closed wraps the last station to the first). Land and surface are both piecewise planar, so
    the largest excess lies at a strip vertex, where a strip edge crosses a land edge, or at a land
    vertex inside the strip: all three are probed. clearance (S, C) is the required gap below the
    surface; window (S, C), optional, asks the land at the strip vertices to rise to within that
    distance below the surface (NaN: no request) and inside_window asks the same of land vertices
    under the strip, below their clearance.

    Returns verts/weights (land triangle of each probe), upper, lower, station, under (land
    vertices under the strip) and sidx/sbeta: the surface at a probe is sum(sbeta * strip vertex
    height[sidx]) with strip vertex ids s * C + c.
    """
    S, C, _ = rows.shape
    y = rows[..., 1].ravel()
    cl = clearance.ravel()
    ids = np.arange(S * C).reshape(S, C)
    cur, nxt = (ids, np.roll(ids, -1, axis=0)) if closed else (ids[:-1], ids[1:])
    flat = rows.reshape(-1, 3)
    groups = []
    # Strip vertices.
    groups.append((flat[:, [0, 2]], np.column_stack((ids.ravel(),) * 3), np.tile([1.0, 0.0, 0.0], (S * C, 1))))
    # Strip edges (along and across) crossing land grid lines.
    for a, b in ((cur.ravel(), nxt.ravel()), (ids[:, :-1].ravel(), ids[:, 1:].ravel())):
        ua, ub = land.uv(flat[a][:, [0, 2]]), land.uv(flat[b][:, [0, 2]])
        for fa, fb in ((ua[:, 0], ub[:, 0]), (ua[:, 1], ub[:, 1]), (ua[:, 0] - ua[:, 1], ub[:, 0] - ub[:, 1])):
            first = np.floor(np.minimum(fa, fb)) + 1
            count = (np.floor(np.maximum(fa, fb)) - first + 1).astype(int)
            for m in range(int(count.max(initial=0))):
                sel = count > m
                t = (first[sel] + m - fa[sel]) / (fb[sel] - fa[sel])
                pa, pb = flat[a[sel]], flat[b[sel]]
                groups.append(
                    (
                        (pa + t[:, None] * (pb - pa))[:, [0, 2]],
                        np.column_stack((a[sel], b[sel], a[sel])),
                        np.column_stack((1.0 - t, t, np.zeros_like(t))),
                    )
                )
    xz = np.concatenate([g[0] for g in groups])
    sidx = np.concatenate([g[1] for g in groups])
    sbeta = np.concatenate([g[2] for g in groups])
    lower = np.full(len(xz), -np.inf)
    if window is not None:
        lower[: S * C] = y - window.ravel()
    verts, weights, ok = land.locate(xz)
    verts, weights, sidx, sbeta, lower = verts[ok], weights[ok], sidx[ok], sbeta[ok], lower[ok]

    # Land vertices inside the strip triangles.
    n = land.n
    found = []
    for t0, t1, t2 in ((cur[:, :-1], cur[:, 1:], nxt[:, 1:]), (cur[:, :-1], nxt[:, 1:], nxt[:, :-1])):
        t0, t1, t2 = t0.ravel(), t1.ravel(), t2.ravel()
        p0, p1, p2 = flat[t0][:, [0, 2]], flat[t1][:, [0, 2]], flat[t2][:, [0, 2]]
        u0, u1, u2 = land.uv(p0), land.uv(p1), land.uv(p2)
        lo = np.ceil(np.minimum(np.minimum(u0, u1), u2)).astype(int)
        hi = np.floor(np.maximum(np.maximum(u0, u1), u2)).astype(int)
        span = np.clip(hi - lo + 1, 0, None)
        e0, e1 = p1 - p0, p2 - p0
        d00, d01, d11 = (e0 * e0).sum(1), (e0 * e1).sum(1), (e1 * e1).sum(1)
        denom = d00 * d11 - d01 * d01
        for di in range(int(span[:, 0].max(initial=0))):
            for dj in range(int(span[:, 1].max(initial=0))):
                sel = (span[:, 0] > di) & (span[:, 1] > dj) & (np.abs(denom) > 1e-9)
                i, j = lo[sel, 0] + di, lo[sel, 1] + dj
                inside_grid = (i >= 0) & (i < n) & (j >= 0) & (j < n)
                idx = np.flatnonzero(sel)[inside_grid]
                i, j = i[inside_grid], j[inside_grid]
                q = land.lo + np.column_stack((i, j)) * land.cell - p0[idx]
                d20, d21 = (q * e0[idx]).sum(1), (q * e1[idx]).sum(1)
                b1 = (d11[idx] * d20 - d01[idx] * d21) / denom[idx]
                b2 = (d00[idx] * d21 - d01[idx] * d20) / denom[idx]
                b0 = 1.0 - b1 - b2
                hit = (b0 >= -1e-9) & (b1 >= -1e-9) & (b2 >= -1e-9)
                k = (j * n + i)[hit]
                keep = land.used[k]
                idx, k = idx[hit][keep], k[keep]
                beta = np.column_stack((b0[hit][keep], b1[hit][keep], b2[hit][keep]))
                found.append((k, np.column_stack((t0[idx], t1[idx], t2[idx])), beta))
    under = np.zeros(0, int)
    if found:
        under = np.concatenate([f[0] for f in found])
        verts = np.vstack((verts, np.column_stack((under, under, under))))
        weights = np.vstack((weights, np.tile([1.0, 0.0, 0.0], (len(under), 1))))
        sidx = np.vstack([sidx] + [f[1] for f in found])
        sbeta = np.vstack([sbeta] + [f[2] for f in found])
        top = ((y[sidx[-len(under) :]] - cl[sidx[-len(under) :]]) * sbeta[-len(under) :]).sum(1)
        lower = np.concatenate((lower, top - inside_window))
    upper = ((y[sidx] - cl[sidx]) * sbeta).sum(1)
    return SimpleNamespace(
        verts=verts, weights=weights, upper=upper, lower=lower, station=sidx[:, 0] // C, under=under, sidx=sidx, sbeta=sbeta
    )


def lower_to(h, verts, weights, upper, mobility=None):
    """Lower land so every probe sits at least at its upper bound.

    Each probe asks for the displacement of least sum(delta^2 / mobility) that meets it, and every
    vertex takes the largest request: that meets all probes at once because every weight is
    non-negative. Low mobility (land under the surfaces) makes the open slopes beside the road
    take the cut.
    """
    excess = (h[verts] * weights).sum(1) - upper
    hit = excess > 0
    if not hit.any():
        return h, 0
    w = weights[hit]
    mw = w if mobility is None else w * mobility[verts[hit]]
    delta = np.zeros(len(h))
    np.maximum.at(delta, verts[hit], mw * ((excess[hit] + 1e-3) / (mw * w).sum(1))[:, None])
    return h - delta, int(hit.sum())


def shoulder_rows(inner, outer):
    """Top surface of both shoulders: (2, stations, bands, xyz)."""
    return inner[:, :, None, :] + BANDS[None, None, :, None] * (outer - inner)[:, :, None, :]


def strip_triangles(rows, closed, station):
    """Triangles (T, 3, 3) of a quad strip (S, C, 3) and the station of each."""
    S, C, _ = rows.shape
    a, b = (rows, np.roll(rows, -1, axis=0)) if closed else (rows[:-1], rows[1:])
    st = np.broadcast_to(np.asarray(station)[: len(a), None], (len(a), C - 1))
    t1 = np.stack((a[:, :-1], a[:, 1:], b[:, 1:]), axis=2)
    t2 = np.stack((a[:, :-1], b[:, 1:], b[:, :-1]), axis=2)
    return np.concatenate((t1.reshape(-1, 3, 3), t2.reshape(-1, 3, 3))), np.concatenate((st.ravel(), st.ravel()))


def trim_overlaps(inner, outer, edges, lane, decks):
    """Pull a shoulder's outer edge in where it would cover another part of the circuit.

    In hairpins and where two parts of the lap run side by side, the shoulder of one carriageway
    can reach over the asphalt, the shoulder or the pit lane of another at a different height. No
    land fits under both, so the outer edge stops OVERLAP_MARGIN short of the first overlap. Same
    height overlaps (the inside of a tight hairpin) and bridge decks are left alone. Returns the
    new outer edge and the kept fraction of the width per (side, station).
    """
    n = inner.shape[1]
    stations = np.arange(n)
    tris, owner = [], []
    road_rows = edges.transpose(1, 0, 2)
    for rows, closed, st in (
        (road_rows, True, stations),
        (shoulder_rows(inner, outer)[0], True, stations),
        (shoulder_rows(inner, outer)[1], True, stations),
    ):
        t, o = strip_triangles(rows, closed, st)
        tris.append(t)
        owner.append(o)
    if lane is not None and len(lane) >= 4:
        t, o = strip_triangles(lane.reshape(-1, 2, 3), False, np.full(len(lane) // 2, -1))
        tris.append(t)
        owner.append(o)
    tris, owner = np.concatenate(tris), np.concatenate(owner)
    skip = (owner >= 0) & decks[np.clip(owner, 0, n - 1)]
    tris, owner = tris[~skip], owner[~skip]
    mid = tris[:, :, [0, 2]].mean(1)
    radius = np.linalg.norm(tris[:, :, [0, 2]] - mid[:, None], axis=2).max()
    tree = cKDTree(mid)
    fractions = np.linspace(0.1, 1.0, 10)
    keep = np.ones((2, n))
    for side in range(2):
        pts = inner[side][:, None] + fractions[None, :, None] * (outer[side] - inner[side])[:, None]
        flat = pts.reshape(-1, 3)
        pst = np.repeat(stations, len(fractions))
        pairs = tree.query_ball_point(flat[:, [0, 2]], radius + 1e-3)
        pi = np.repeat(np.arange(len(flat)), [len(q) for q in pairs])
        if not len(pi):
            continue
        ti = np.concatenate([np.asarray(q, int) for q in pairs])
        gap = np.abs(owner[ti] - pst[pi])
        far = (owner[ti] < 0) | (np.minimum(gap, n - gap) > OVERLAP_STATIONS)
        pi, ti = pi[far], ti[far]
        v0, v1, v2 = tris[ti, 0], tris[ti, 1], tris[ti, 2]
        e0, e1, e2 = (v1 - v0)[:, [0, 2]], (v2 - v0)[:, [0, 2]], flat[pi][:, [0, 2]] - v0[:, [0, 2]]
        d00, d01, d11 = (e0 * e0).sum(1), (e0 * e1).sum(1), (e1 * e1).sum(1)
        denom = d00 * d11 - d01 * d01
        safe = np.where(np.abs(denom) > 1e-12, denom, 1.0)
        b1 = (d11 * (e2 * e0).sum(1) - d01 * (e2 * e1).sum(1)) / safe
        b2 = (d00 * (e2 * e1).sum(1) - d01 * (e2 * e0).sum(1)) / safe
        inside = (np.abs(denom) > 1e-12) & (b1 >= 0) & (b2 >= 0) & (b1 + b2 <= 1)
        y = v0[:, 1] * (1 - b1 - b2) + v1[:, 1] * b1 + v2[:, 1] * b2
        clash = inside & (np.abs(y - flat[pi][:, 1]) > OVERLAP_DY)
        first = np.full(len(flat), np.inf)
        np.minimum.at(first, pi[clash], 0)
        hit = np.isfinite(first).reshape(n, len(fractions))
        k = np.where(hit.any(1), hit.argmax(1), len(fractions))
        reach = np.where(k < len(fractions), fractions[np.minimum(k, len(fractions) - 1)] - 0.1, 1.0)
        width = np.linalg.norm((outer[side] - inner[side])[:, [0, 2]], axis=1)
        reach = np.where(k < len(fractions), np.maximum(reach - OVERLAP_MARGIN / np.maximum(width, 1e-6), 0.0), 1.0)
        # Smooth along the lap without ever growing back over the overlap.
        eased = gaussian_filter1d(minimum_filter1d(reach, 9, mode="wrap"), 2.0, mode="wrap")
        keep[side] = np.clip(np.minimum(eased, reach), TRIM_MIN, 1.0)
        # On a deck there is no ground shoulder: keep only the strip the deck slab carries (environment.py
        # _track_decks builds the underside DECK_SHOULDER_M beyond each edge), so no grass hangs in the air.
        keep[side, decks] = np.clip(DECK_SHOULDER_M / np.maximum(width[decks], 1e-6), 0.0, 1.0)
    trimmed = inner + keep[..., None] * (outer - inner)
    return trimmed, keep


def barrier_stations(geo, pos):
    """Lowest barrier base within BARRIER_NEAR of each shoulder outer edge, (2, stations); NaN if none.

    Barriers of another carriageway standing above this shoulder (higher than the edge by more than
    BARRIER_HEIGHT_TOL) do not count.
    """
    walls = [geo[k] for k in BARRIER_MESHES if k in geo and len(geo[k])]
    base = np.full(pos.shape[:2], np.nan)
    if not walls:
        return base
    walls = np.vstack(walls)
    tree = cKDTree(walls[:, [0, 2]])
    edge = pos[:, :, -1].reshape(-1, 3)
    flat = base.reshape(-1)
    for i, ids in enumerate(tree.query_ball_point(edge[:, [0, 2]], BARRIER_NEAR)):
        if ids:
            low = walls[ids, 1].min()
            if low <= edge[i, 1] + BARRIER_HEIGHT_TOL:
                flat[i] = low
    return flat.reshape(pos.shape[:2])


def fit_lp(h0, upper, lower, drop_limit, drop_cost, pinned, mobility):
    """Two-way fit as one linear programme (HiGHS).

    Variables: land rise p and fall q per active vertex, a slack per lower bound and the drop of
    each shoulder outer-edge vertex (side * stations + station).
    upper: (verts, weights, bound, drop_cols, drop_coef) rows   probe(h) + coef * drop <= bound
    lower: (verts, weights, bound, drop_cols, drop_coef) rows   probe(h) + coef * drop + slack >= bound
    Minimises sum((p + q) / mobility) + GAP_COST * sum(slack) + sum(drop_cost * drop). Pinned
    vertices never rise, and no vertex rises above the highest lower bound that touches it.
    """
    from scipy.optimize import linprog
    from scipy.sparse import coo_matrix, csr_matrix, hstack, identity, vstack

    uv_, uw, ub, ud, uc = upper
    lv, lw, lb, ld, lc = lower
    cap = np.full(len(h0), -np.inf)
    np.maximum.at(cap, lv, np.where(lw > 0.02, lb[:, None], -np.inf))
    rise = np.where(pinned, 0.0, np.clip(cap - h0, 0.0, None))
    nd = len(drop_limit)

    def drops(cols, coef, rows):
        cols = np.asarray(cols).reshape(rows, -1)
        coef = np.asarray(coef, float).reshape(rows, -1)
        use = (cols >= 0) & (coef != 0)
        r = np.repeat(np.arange(rows), cols.shape[1]).reshape(cols.shape)
        return csr_matrix((coef[use], (r[use], cols[use])), shape=(rows, nd))

    D_u = drops(ud, uc, len(ub))
    # Upper bounds that no admissible rise or drop can break are dropped.
    reach = (np.maximum(h0, h0 + rise)[uv_] * uw).sum(1) + D_u @ drop_limit
    live = reach > ub - 1e-6
    uv_, uw, ub, D_u = uv_[live], uw[live], ub[live], D_u[live]
    D_l = drops(ld, lc, len(lb))
    active, inverse = np.unique(np.concatenate((uv_.ravel(), lv.ravel())), return_inverse=True)
    iu, il = inverse[: uv_.size].reshape(uv_.shape), inverse[uv_.size :].reshape(lv.shape)
    V, nu, nl = len(active), len(ub), len(lb)
    A_u = coo_matrix((uw.ravel(), (np.repeat(np.arange(nu), 3), iu.ravel())), shape=(nu, V)).tocsr()
    A_l = coo_matrix((lw.ravel(), (np.repeat(np.arange(nl), 3), il.ravel())), shape=(nl, V)).tocsr()
    base = h0[active]
    A = vstack(
        (
            hstack((A_u, -A_u, csr_matrix((nu, nl)), D_u)),
            hstack((-A_l, A_l, -identity(nl, format="csr"), -D_l)),
        )
    ).tocsr()
    b = np.concatenate((ub - A_u @ base, A_l @ base - lb))
    move = 1.0 / mobility[active]
    cost = np.concatenate((move, move, np.full(nl, GAP_COST), drop_cost))
    hi = np.concatenate((rise[active], np.full(V + nl, np.inf), drop_limit))
    out = linprog(cost, A_ub=A, b_ub=b, bounds=np.column_stack((np.zeros(len(cost)), hi)), method="highs")
    assert out.status == 0, out.message
    h = h0.copy()
    h[active] = base + out.x[:V] - out.x[V : 2 * V]
    return h, np.clip(out.x[2 * V + nl :], 0.0, drop_limit)


def ground_fit(cid, land, geo, edges, pos, decks):
    """Conform Land_ to the road, pit lane and shoulders and drape the shoulder outer edge.

    One linear programme lowers land that would cross the asphalt, the pit lane or the shoulder,
    raises land toward the shoulder outer edge with an embankment that fades over BLEND_M, and lets
    the outer edge follow the land down where the land cannot rise (another carriageway, the pit
    lane or water close by). Mutates land.grid heights and the outer-edge heights in pos. Returns
    the land height under the outer edge, the remaining gap, the skirt mask (2, stations) and stats.
    """
    n = pos.shape[1]
    C = pos.shape[2]
    h0 = land.grid[:, 1].copy()
    none3 = lambda k: (np.full((k, 3), -1), np.zeros((k, 3)))
    # Asphalt: 11 lines across between the asphalt edges. Land under the asphalt and the pit lane
    # may rise to within UNDER_WINDOW of its clearance, so the land plane reaches the shoulder.
    across = np.linspace(0.0, 1.0, 11)[None, :, None]
    road_rows = edges[0][:, None, :] * (1.0 - across) + edges[1][:, None, :] * across
    surfaces = [surface_probes(land, road_rows, True, np.full(road_rows.shape[:2], ROAD_CLEARANCE), None, UNDER_WINDOW)]
    lane = geo.get("Permanent_Track_PitLane")
    if lane is not None and len(lane) >= 4:
        lane = lane.reshape(-1, 2, 3)
        if "pit_box_indices" in geo:
            # Include the 0.5 m safety margin and a little extra for the
            # curved ramp. Terrain rises very steeply beside the retaining wall.
            span = lane[:, 1] - lane[:, 0]
            pad = 0.65 / np.maximum(np.linalg.norm(span[:, [0, 2]], axis=1), 1.0)
            across = np.concatenate((-pad[:, None, None], np.broadcast_to(across, (len(lane), 11, 1)),
                                     1 + pad[:, None, None]), axis=1)
        pit_rows = lane[:, None, 0] * (1.0 - across) + lane[:, None, 1] * across
        surfaces.append(surface_probes(land, pit_rows, False, np.full(pit_rows.shape[:2], ROAD_CLEARANCE), None, UNDER_WINDOW))
    upper, lower = [], []
    for probe in surfaces:
        upper.append((probe.verts, probe.weights, probe.upper, *none3(len(probe.upper))))
        lower.append((probe.verts, probe.weights, probe.lower, *none3(len(probe.lower))))

    clearance = np.full(pos.shape[1:3], SHOULDER_CLEARANCE)
    clearance[:, -1] = EDGE_CLEARANCE
    window = np.full(pos.shape[1:3], INNER_WINDOW)
    window[:, 0] = np.nan
    window[:, -1] = EDGE_WINDOW
    window[decks] = np.nan
    for side in range(2):
        probe = surface_probes(land, pos[side], True, clearance, window, SHOULDER_WINDOW)
        probe.lower[decks[probe.station] & (probe.lower > -np.inf)] = np.nan
        # A drape d lowers band c by d * BANDS[c] (a cross fall from the inner edge), so the
        # surface at a probe drops by sum(sbeta * BANDS[c]) * d.
        cols = side * n + probe.sidx // C
        coef = probe.sbeta * BANDS[probe.sidx % C]
        upper.append((probe.verts, probe.weights, probe.upper, cols, coef))
        lower.append((probe.verts, probe.weights, probe.lower, cols, coef))
        surfaces.append(probe)
    # Embankment: fade from the outer edge height to the original land over BLEND_M.
    outward = pos[:, :, -1] - pos[:, :, 0]
    outward[..., 1] = 0
    outward /= np.maximum(np.linalg.norm(outward, axis=-1)[..., None], 1e-6)
    top = pos[:, :, -1, 1] - EDGE_WINDOW
    columns = np.arange(2 * n).reshape(2, n)
    for d in BLEND_AT:
        p = pos[:, :, -1] + outward * d
        base = land.height(p[..., [0, 2]].reshape(-1, 2), h0).reshape(2, n)
        f = np.clip(d / BLEND_M, 0, 1)
        keep = 1.0 - f * f * (3 - 2 * f)
        goal = base + (top - base) * keep
        goal[:, decks] = np.nan
        goal = np.where(np.isfinite(base) & (goal > base), goal, np.nan)
        verts, weights, ok = land.locate(p[..., [0, 2]].reshape(-1, 2))
        ok &= np.isfinite(goal.ravel())
        # The embankment follows the draped edge down: probe + keep * drape >= goal.
        cols = np.column_stack((columns.ravel()[ok], np.full((int(ok.sum()), 2), -1)))
        coef = np.column_stack((np.full(int(ok.sum()), keep), np.zeros((int(ok.sum()), 2))))
        lower.append((verts[ok], weights[ok], goal.ravel()[ok], cols, coef))

    # How far the outer edge may follow the land down (a cross fall over the whole shoulder width),
    # and what it costs.
    width = np.linalg.norm((pos[:, :, -1] - pos[:, :, 0])[..., [0, 2]], axis=-1)
    limit = np.minimum(DRAPE_MAX_OPEN, DRAPE_SLOPE * width)
    cost = np.full((2, n), DRAPE_COST_OPEN)
    # A barrier on the shoulder never ends up more than DRAPE_MAX_BARRIER above it: the edge may
    # fall to the barrier base, or DRAPE_MAX_BARRIER below the base where the base sits higher.
    base = barrier_stations(geo, pos)
    barrier = np.isfinite(base)
    seat = np.maximum(DRAPE_MAX_BARRIER, pos[:, :, -1, 1] - np.nan_to_num(base, nan=np.inf))
    limit = np.where(barrier, np.minimum(limit, seat), limit)
    cost = np.where(barrier, DRAPE_COST_BARRIER, cost)
    limit[:, decks] = 0.0

    pinned = water_vertices(land, geo, h0)
    # An upper road's embankment must not fill in a graded bypass below it.
    # Protect ground already seated under the pavement, including the coarse
    # triangle corners just beyond its edge. Keep the high street itself free
    # to fit its own shoulder.
    escape = geo.get("Permanent_Track_EscapeLanes")
    if escape is not None and len(escape):
        distance, nearest = cKDTree(escape[:, ::2]).query(land.grid[:, ::2])
        grade = escape[nearest, 1]
        upper_road = np.full(len(h0), -np.inf)
        for verts, weights, bound, _, _ in lower:
            np.maximum.at(upper_road, verts, np.where(weights > .02, np.nan_to_num(bound[:, None], nan=-np.inf), -np.inf))
        pinned |= (distance <= np.linalg.norm(land.cell)) & (h0 <= grade) & (upper_road > grade + 3.)
    # Land under a surface moves reluctantly, so cuts and fills happen on the open slope beside it.
    mobility = np.ones(len(h0))
    for probe in surfaces:
        mobility[probe.under] = UNDER_MOBILITY
    stack = lambda rows: tuple(np.concatenate(x) for x in zip(*rows))
    upper_all, lower_all = stack(upper), stack(lower)
    keep = np.isfinite(lower_all[2])
    lower_all = tuple(x[keep] for x in lower_all)
    edge_xz = pos[:, :, -1][..., [0, 2]].reshape(-1, 2)
    before = pos[:, :, -1, 1] - land.height(edge_xz, h0).reshape(2, n)
    h, drop = fit_lp(h0, upper_all, lower_all, limit.ravel(), cost.ravel(), pinned, mobility)
    pos[..., 1] -= drop.reshape(2, n)[:, :, None] * BANDS[None, None, :]

    # Every upper bound holds on the final geometry (round-off is pushed down here).
    checks = [surfaces[i] for i in range(len(surfaces) - 2)]
    checks += [surface_probes(land, pos[side], True, clearance) for side in range(2)]
    hard = stack([(c.verts, c.weights, c.upper) for c in checks])
    h, fixed = lower_to(h, *hard, mobility)
    residual = (h[hard[0]] * hard[1]).sum(1) - hard[2]
    assert residual.max(initial=-1) <= 1e-6, (cid, residual.max())
    ground = land.height(edge_xz, h).reshape(2, n)
    gap = pos[:, :, -1, 1] - ground
    land.grid[:, 1] = h
    skirt = np.nan_to_num(gap, nan=0.0) > SKIRT_GAP
    skirt[:, decks] = False
    moved = h - h0

    def pct(x):
        x = x[np.isfinite(x)]
        return [round(float(np.percentile(x, 50)), 3), round(float(np.percentile(x, 95)), 3), round(float(x.max()), 3)]

    ground_st = ~np.tile(decks, (2, 1))  # deck stations have no ground under the shoulder: not a gap
    stats = dict(
        gap_before=pct(np.where(ground_st, before, np.nan)),
        gap=pct(np.where(ground_st, gap, np.nan)),
        gap_over_10cm=int(((gap > 0.10) & ground_st).sum()),
        raised_max=round(float(moved.max()), 3),
        lowered_max=round(float(-moved.min()), 3),
        raised_vertices=int((moved > 0.01).sum()),
        roundoff_fixes=fixed,
        drape=pct(drop),
        drape_over_10cm=int((drop > 0.10).sum()),
        skirt_stations=int(skirt.sum()),
        skirt_max=round(float(np.where(skirt, gap, 0).max()), 3),
        pinned=int(pinned.sum()),
    )
    return SimpleNamespace(ground=ground, gap=gap, skirt=skirt, stats=stats)


def water_vertices(land, geo, h0):
    """Land vertices inside the Permanent_Water footprint and below its surface never rise."""
    pinned = np.zeros(len(h0), bool)
    water = geo.get("Permanent_Water")
    if water is None or not len(water):
        return pinned
    tris = water[geo["water_indices"]] if "water_indices" in geo else water[: len(water) // 3 * 3]
    tris = tris.reshape(-1, 3, 3)
    n = land.n
    uv = land.uv(tris[:, :, [0, 2]].reshape(-1, 2)).reshape(-1, 3, 2)
    lo = np.clip(np.ceil(uv.min(1)).astype(int), 0, n - 1)
    hi = np.clip(np.floor(uv.max(1)).astype(int), 0, n - 1)
    for t in np.flatnonzero((hi >= lo).all(1)):
        i, j = np.meshgrid(np.arange(lo[t, 0], hi[t, 0] + 1), np.arange(lo[t, 1], hi[t, 1] + 1))
        q = np.column_stack((i.ravel(), j.ravel())).astype(float)
        a, b, c = uv[t]
        e0, e1, e2 = b - a, c - a, q - a
        d00, d01, d11 = e0 @ e0, e0 @ e1, e1 @ e1
        denom = d00 * d11 - d01 * d01
        if abs(denom) < 1e-12:
            continue
        b1 = (d11 * (e2 @ e0) - d01 * (e2 @ e1)) / denom
        b2 = (d00 * (e2 @ e1) - d01 * (e2 @ e0)) / denom
        inside = (b1 >= -1e-9) & (b2 >= -1e-9) & (b1 + b2 <= 1 + 1e-9)
        k = (j.ravel() * n + i.ravel())[inside]
        pinned[k[h0[k] < tris[t, :, 1].max()]] = True
    return pinned


# --------------------------------------------------------------------------------------------
# Vegetation, runoff, shoulders and tufts
# --------------------------------------------------------------------------------------------


def monaco_gardens(land, road, pits, excluded, instances):
    """Fill visible gaps in the hillside gardens using IGN canopy returns.

    Pick local canopy peaks in the surveyed city, excluding roofs, road decks,
    the racing corridor and trees already in the imported venue. Root each
    tree in the actual land triangles. The street and the hillside can have
    quite different elevations at the same plan position.
    """
    from scipy.ndimage import maximum_filter

    grid = ROOT / "build/geospatial/monaco/lidar_grid_1.0m_v2.npz"
    if not grid.is_file() or not grid.with_suffix(".json").is_file():
        return {}
    bounds = json.loads(grid.with_suffix(".json").read_text())
    with np.load(grid) as survey:
        crowns = survey["canopy"]
        blocked = np.isfinite(survey["classified_roof"]) | np.isfinite(survey["bridge_deck"])
        peaks = (crowns >= 3.) & (crowns == maximum_filter(crowns, size=7))
        peaks &= ~maximum_filter(blocked, size=7)
        # The wooded banks around Sainte Dévote are narrower than a full
        # street tree crown. Use the smaller measured crowns in this ravine
        # and keep the roof and bridge masks on both sides of the chapel.
        x, z = bounds["x_min"], bounds["z_min"]
        ravine = np.s_[int(-350-z):int(-269-z), int(-75-x):int(42-x)]
        bank = crowns[ravine]
        peaks[ravine] |= ((bank >= 2.5) & (bank == maximum_filter(bank, size=3))
                          & ~maximum_filter(blocked[ravine], size=3))
        j, i = np.nonzero(peaks)
        ground = survey["dtm"][j, i]
    points = np.column_stack((i+.5, j+.5))*bounds["cell_m"] + [bounds["x_min"], bounds["z_min"]]
    height = np.clip(crowns[j, i], 3., 13.)
    base = land.height(points)
    dist = road.query(points)[0]
    keep = (dist > 18.) & (dist < 180.) & (pits.query(points)[0] > 14.)
    keep &= ~excluded(points) & (np.abs(base-ground-1.10) < 3.5)
    existing = [row[:3:2] for name in ("Palm", "Island") for row in instances.get(name, ())]
    if existing:
        keep &= cKDTree(existing).query(points)[0] > 4.
    # Keep the visible crown away from the Larvotto viaduct under the tree canopy.
    keep &= ~((np.abs(points[:, 1]+265.+.5*points[:, 0]) < 9.) & (np.abs(points[:, 0]) < 85.))
    scale = height[keep]/6.
    width = np.minimum(1.65, scale*.95)
    yaw = (i[keep]*137 + j[keep]*83) % 360
    rows = np.column_stack((points[keep, 0], base[keep]-.6, points[keep, 1], yaw, width, width, scale))
    near = dist[keep] <= 110.
    return {"BroadleafNear": rows[near], "BroadleafFar": rows[~near]}


def vegetation(cfg, geo, photo, origin, road, pits, rng, excluded):
    if not cfg.forest:
        return {}
    cid = cfg.cid
    terrain = geo["Permanent_Terrain_Ground"]
    # Jittered stratification. Densest on the forested hills at Spa.
    step = cfg.forest_step
    xz = (
        np.mgrid[
            terrain[0, 0] + step : terrain[-1, 0] - step : step,
            terrain[0, 2] + step : terrain[-1, 2] - step : step,
        ]
        .reshape(2, -1)
        .T
    )
    xz = xz + rng.uniform(-0.42 * step, 0.42 * step, xz.shape)
    # One stable draw per candidate, so an exclusion only changes the trees it removes.
    density_draw, conifer_draw, kind_draw = rng.random(len(xz)), rng.random(len(xz)), rng.random(len(xz))
    scale_draw, wide_draw, yaw_draw = rng.uniform(0.79, 1.51, len(xz)), rng.uniform(0.94, 1.36, len(xz)), rng.uniform(-180, 180, len(xz))
    d, station = road.query(xz)
    keep = (d > 30.0) & (d < 520.0) & (pits.query(xz)[0] > 22.0)
    keep[keep] &= ~excluded(xz[keep])
    # Exclude buildings, stands, footbridges and pit structures, including
    # the spaces between widely separated corner vertices.
    for key, points in geo.items():
        if key.startswith("Permanent_Buildings_") or key in (
            "Temporary_Grandstands",
            "Temporary_Paddock_Complex",
            "Temporary_PedestrianBridges",
        ):
            if len(points) % 4 == 0:
                faces = points.reshape(-1, 4, 3)[:, :, [0, 2]]
                lower, upper = faces.min(1) - 7, faces.max(1) + 7
                ids_keep = np.flatnonzero(keep)
                bins = cKDTree(xz[ids_keep])
                for lo, hi in np.unique(np.c_[lower, upper].round().reshape(-1, 4), axis=0).reshape(-1, 2, 2):
                    ix = bins.query_ball_point((lo + hi) * 0.5, np.linalg.norm(hi - lo) * 0.5)
                    if ix:
                        ids = ids_keep[np.asarray(ix)]
                        keep[ids[np.all((xz[ids] >= lo) & (xz[ids] <= hi), 1)]] = False
    with rasterio.open(DATA / cid / "landcover.tif") as src:
        lon = origin["longitude"] + xz[:, 0] / origin["lonMetersPerDeg"]
        lat = origin["latitude"] - xz[:, 1] / origin["latMetersPerDeg"]
        x, y = (~src.transform) * (lon, lat)
        x, y = np.floor(x).astype(int), np.floor(y).astype(int)
        ok = (x >= 0) & (x < src.width) & (y >= 0) & (y < src.height)
        cover = np.zeros(len(xz), int)
        cover[ok] = src.read(1)[y[ok], x[ok]]
    r, g, b = photo.sample(xz).T
    trees = keep & (cover == 10) & (g > r * 0.88) & (g < 125) & (g > b * 0.78)
    if cid == "spafrancorchamps":
        # In the SPW imagery the spruce canopy is dark blue-green and the
        # surrounding pastures are brighter. Retain clearings and service roads.
        trees &= (g < 85) & (g - r > 4)
    trees &= density_draw < np.interp(d, [30, 120, 240, 520], [1, 0.99, 0.67, 0.19])
    sel = np.flatnonzero(trees)
    xz, d = xz[sel], d[sel]
    if not len(d):
        return {}
    y = terrain_height(terrain, xz)
    conifer, (fir, spruce) = conifer_split(cfg)
    species = np.where(
        conifer_draw[sel] < conifer, np.where(kind_draw[sel] < fir, "Fir", "Spruce"), "Broadleaf"
    )
    scale = scale_draw[sel] * np.where(species == "Broadleaf", 2.46, 1.07)
    wide = wide_draw[sel] * scale
    yaw = yaw_draw[sel]
    batch = {}
    for key in np.unique(species):
        for far in [False, True]:
            pick = (species == key) & ((d > 115) == far)
            batch[key + ("Far" if far else "Near")] = np.column_stack(
                (xz[:, 0], y - 1.0, xz[:, 1], yaw, wide, wide, scale)
            )[pick]
    # Vary the height of the woodland edge with a second storey of small
    # crowns. Reuse tested anchors, so this adds no new occupied footprint.
    understory = np.random.default_rng(73429)
    fringe = (d < 85.0) & (understory.random(len(d)) < np.interp(d, [30, 50, 85], [0.70, 0.47, 0.11]))
    if fringe.any():
        height = understory.uniform(0.66, 1.78, len(d))
        spread = height * understory.uniform(1.22, 1.85, len(d))
        small = np.column_stack((xz[:, 0], y - 1.49 * height, xz[:, 1], yaw + 89.0, spread, spread, height))
        batch["BroadleafFar"] = np.vstack((batch.get("BroadleafFar", np.empty((0, 7))), small[fringe]))
    if cid == "spafrancorchamps":
        simplify_spa_forest(batch, road)
    return batch


def simplify_spa_forest(batches, road):
    """Limit overdraw on wooded slopes at Spa while retaining the tree line and nearby shadows."""
    rng = np.random.default_rng(5927)
    for name in ("Broadleaf", "Fir", "Spruce"):
        near, far = name + "Near", name + "Far"
        # Thin the distant group before adding the outer rows from the near
        # group. The outer rows then receive the single-layer mesh only once.
        for key in (far, near):
            rows = batches.get(key)
            if rows is None or not len(rows):
                continue
            distance = road.query(rows[:, [0, 2]])[0]
            density = np.interp(distance, [40, 62, 100, 160, 300, 520], [1, 0.94, 0.60, 0.38, 0.23, 0.13])
            select = rng.random(len(rows)) < density
            keep = rows[select].copy()
            distance = distance[select]
            # Wider distant crowns preserve the silhouette with fewer layers.
            keep[:, 4:6] *= np.interp(distance, [50, 95, 205, 390], [1.0, 1.08, 1.2, 1.35])[:, None]
            if key == near:
                front = distance < rng.uniform(43, 60, len(distance))
                batches[near] = keep[front]
                batches[far] = np.vstack((batches.get(far, keep[:0]), keep[~front]))
            else:
                batches[far] = keep


def runoff(cfg, inner, outer, photo, pit, center, resolver):
    # Sample each shoulder independently. Positive values mean grass,
    # negative values mean gravel and zero is paved. Reject isolated pixels
    # from kerbs, spectators or passing vehicles. The closure is periodic.
    n = len(center)
    width = np.median(np.linalg.norm((outer - inner)[..., [0, 2]], axis=-1), axis=1)
    offsets = BANDS[None, :] * width[:, None]
    pos = shoulder_rows(inner, outer)
    weights = np.zeros(pos.shape[:-1])
    if not cfg.paved:
        # Low-resolution Sentinel pixels cannot resolve a 3 m verge. Use a
        # conservative racing-circuit prior and exclude pit merges instead.
        tangent = np.roll(center, -3, axis=0) - np.roll(center, 3, axis=0)
        tangent /= np.maximum(np.linalg.norm(tangent, axis=1)[:, None], 0.001)
        change = np.roll(tangent, -5, axis=0) - np.roll(tangent, 5, axis=0)
        curvature = (tangent[:, 0] * change[:, 1] - tangent[:, 1] * change[:, 0]) / 20.0
        for side in range(2):
            outside = curvature * (1 if side == 0 else -1)
            rgb = photo.sample(pos[side, :, :, [0, 2]].transpose(1, 2, 0))
            r, g, b = rgb.transpose(2, 0, 1)
            if photo.detailed:
                green = (g - r > 6) & (g > b * 0.92) & (g < 173)
                gravel = (r > 156) & (r - b > 18) & (g - b > 10) & (r - g < 35)
                turf = gaussian_filter1d(green.astype(float), 3.5, axis=0, mode="wrap") > 0.37
                stones = gaussian_filter1d(gravel.astype(float), 4.5, axis=0, mode="wrap") > 0.52
                if cfg.cid == "spafrancorchamps":
                    # Resolve the shadowed section of Kemmel using both
                    # edges of the green strip rather than a single pixel.
                    kemmel = (np.arange(n) / n > 0.224) & (np.arange(n) / n < 0.302)
                    turf[kemmel, :4] = True
                turf[:, :2] = turf[:, 2:4].any(1)[:, None]
                stones[:, :2] = stones[:, 2:4].all(1)[:, None]
            else:
                turf = np.broadcast_to((outside < 0.009)[:, None], g.shape).copy()
                stones = (outside[:, None] > 0.011) & (BANDS > 0.23) & cfg.gravel_prior
            for k in range(len(BANDS)):
                for field, val in ((stones, -1.0), (turf, 1.0)):
                    values = np.pad(field[:, k], 20, mode="wrap")
                    segment = binary_opening(binary_closing(values, np.ones(8)), np.ones(9))[20:-20]
                    weights[side, segment, k] = val
    # Declared run-off surfaces (circuits/<cid>.json runoff[]) replace the estimate.
    for item in cfg.runoff:
        mask = np.asarray(resolver.mask([{"from": item["from"], "to": item["to"]}]), bool)
        reach = float(item.get("width_m", np.inf)) + 1e-6
        for side in {"left": (0,), "right": (1,), "both": (0, 1)}[item["side"]]:
            weights[side][np.ix_(mask, offsets[side] <= reach)] = RUNOFF_KIND[item["kind"]]
    if not cfg.paved or cfg.runoff:
        for side in range(2):
            weights[side][pit.query(pos[side][:, :, [0, 2]])[0] < 6.0] = 0.0
        weights = gaussian_filter1d(weights, 1.4, axis=1, mode="wrap")
    return pos, offsets, weights


def shoulders(pos, offsets, cover, fit, inner, pit_tunnel=None):
    # Reuse the source edge, bank and station ordering. Encode distance from
    # the white line and the surface blend in UV0. No lookup texture per lap.
    _, n, cols, _ = pos.shape
    ix = np.arange(n * cols).reshape(n, cols)
    j = np.roll(ix, -1, axis=0)
    faces = np.stack((ix[:, :-1], ix[:, 1:], j[:, :-1], ix[:, 1:], j[:, 1:], j[:, :-1]), axis=2).reshape(
        -1, 3
    )
    indices = np.vstack((faces[:, ::-1], faces + n * cols))
    xyz = pos.reshape(-1, 3)
    cross = np.cross(xyz[indices[:, 1]] - xyz[indices[:, 0]], xyz[indices[:, 2]] - xyz[indices[:, 0]])
    cross *= np.sign(cross[:, 1:2])
    normal = np.zeros_like(xyz)
    for col in indices.T:
        np.add.at(normal, col, cross)
    normal /= np.maximum(1.0e-7, np.linalg.norm(normal, axis=1)[:, None])
    uv = np.column_stack((np.broadcast_to(offsets[:, None, :], cover.shape).ravel(), cover.ravel()))

    # Vertical skirt from the outer edge into the land wherever a gap remains.
    parts = [(xyz, normal, uv, indices)]
    base = len(xyz)
    for side in range(2):
        need = fit.skirt[side]
        segment = need | np.roll(need, -1)
        used = np.flatnonzero(segment | np.roll(segment, 1))
        if not len(segment.nonzero()[0]):
            continue
        slot = np.full(n, -1)
        slot[used] = np.arange(len(used))
        top = pos[side, used, -1]
        ground = supported_height(top, fit.ground[side, used], pit_tunnel)
        bottom = top.copy()
        bottom[:, 1] = np.where(np.isfinite(ground), np.minimum(ground, top[:, 1]), top[:, 1] - SKIRT_GAP) - SKIRT_EMBED
        out = top - inner[side, used]
        out[:, 1] = 0
        out /= np.maximum(np.linalg.norm(out, axis=1)[:, None], 1e-6)
        verts = np.empty((2 * len(used), 3))
        verts[0::2], verts[1::2] = top, bottom
        norms = np.repeat(out, 2, axis=0)
        depth = np.column_stack((np.zeros(len(used)), top[:, 1] - bottom[:, 1])).ravel()
        tuv = np.column_stack((offsets[side, -1] + depth, np.repeat(cover[side, used, -1], 2)))
        a = slot[np.flatnonzero(segment)]
        b = slot[(np.flatnonzero(segment) + 1) % n]
        t0, b0, t1, b1 = base + 2 * a, base + 2 * a + 1, base + 2 * b, base + 2 * b + 1
        tri = np.concatenate((np.column_stack((t0, b0, t1)), np.column_stack((t1, b0, b1))))
        # Face outward (counter-clockwise seen from outside).
        all_v = np.vstack([q[0] for q in parts] + [verts])
        fn = np.cross(all_v[tri[:, 1]] - all_v[tri[:, 0]], all_v[tri[:, 2]] - all_v[tri[:, 0]])
        flip = (fn * np.vstack((out[a], out[a]))).sum(1) < 0
        tri[flip] = tri[flip][:, ::-1]
        parts.append((verts, norms, tuv, tri))
        base += len(verts)
    xyz = np.vstack([q[0] for q in parts])
    normal = np.vstack([q[1] for q in parts])
    uv = np.vstack([q[2] for q in parts])
    indices = np.vstack([q[3] for q in parts])
    return xyz, normal, uv, indices


def strip_distance(points, rows, closed):
    """Distance from each xz point to a quad strip given by (stations, 2 edges, xyz); 0 inside."""
    out = np.full(len(points), np.inf)
    if not len(points) or len(rows) < 2:
        return out
    a = rows[:, 0, :][:, [0, 2]]
    b = rows[:, 1, :][:, [0, 2]]
    a1, b1 = (np.roll(a, -1, axis=0), np.roll(b, -1, axis=0)) if closed else (a[1:], b[1:])
    a0, b0 = (a, b) if closed else (a[:-1], b[:-1])
    quads = np.stack((a0, a1, b1, b0), axis=1)
    mid = quads.mean(1)
    reach = np.linalg.norm(quads - mid[:, None], axis=2).max(1)
    tree = cKDTree(mid)
    pairs = tree.query_ball_point(points, reach.max() + TUFT_CLEARANCE + 1.0)
    pi = np.repeat(np.arange(len(points)), [len(p) for p in pairs])
    qi = np.concatenate([np.asarray(p, int) for p in pairs]) if len(pi) else np.zeros(0, int)
    if not len(pi):
        return out
    p = points[pi]
    best = np.full(len(pi), np.inf)
    for t in ((0, 1, 2), (0, 2, 3)):
        v0, v1, v2 = (quads[qi, k] for k in t)
        e0, e1, e2 = v1 - v0, v2 - v0, p - v0
        d00, d01, d11 = (e0 * e0).sum(1), (e0 * e1).sum(1), (e1 * e1).sum(1)
        denom = d00 * d11 - d01 * d01
        safe = np.where(np.abs(denom) > 1e-12, denom, 1.0)
        s = (d11 * (e2 * e0).sum(1) - d01 * (e2 * e1).sum(1)) / safe
        r = (d00 * (e2 * e1).sum(1) - d01 * (e2 * e0).sum(1)) / safe
        inside = (np.abs(denom) > 1e-12) & (s >= 0) & (r >= 0) & (s + r <= 1)
        best[inside] = 0.0
        for x0, x1 in ((v0, v1), (v1, v2), (v2, v0)):
            seg = x1 - x0
            t_ = np.clip(((p - x0) * seg).sum(1) / np.maximum((seg * seg).sum(1), 1e-12), 0, 1)
            best = np.minimum(best, np.linalg.norm(p - (x0 + seg * t_[:, None]), axis=1))
    np.minimum.at(out, pi, best)
    return out


def blades(pos, cover, offsets, rng):
    # Local grass verge clusters use the bank and slope of each 2 m station.
    side, i = np.where(cover[:, :, 2] > 0.9)
    j = (i + 1) % pos.shape[1]
    keep = cover[side, j, 2] > 0.9
    side, i, j = side[keep], i[keep], j[keep]
    if not len(i):
        return np.empty((0, 8))
    edge = pos[side, i, 0]
    d = pos[side, j, 0] - edge
    length = np.linalg.norm(d, axis=1)
    along = np.degrees(np.arctan2(d[:, 2], d[:, 0]))
    width = offsets[side, -1]
    outward = (pos[side, i, -1] - edge) / width[:, None]
    outward[:, 1] = 0.0
    pitch = np.degrees(np.arcsin(np.clip(d[:, 1] / np.maximum(0.001, length), -1, 1)))
    # Shoulder band heights midway between the two stations (the outer edge may be draped).
    mid = 0.5 * (pos[side, i, :, 1] + pos[side, j, :, 1])
    result = []
    for a in (0.56, 1.53, 2.55, 3.61, 4.65, 5.63):
        reach = a + rng.uniform(-0.18, 0.18, len(i))
        xyz = edge + d * 0.5 + outward * reach[:, None]
        band = np.ones(len(i), int)
        for s_ in range(2):
            on = side == s_
            band[on] = np.searchsorted(offsets[s_], reach[on])
        band = np.clip(band, 1, len(BANDS) - 1)
        rows = np.arange(len(i))
        lo, hi = offsets[side, band - 1], offsets[side, band]
        f = np.clip((reach - lo) / np.maximum(hi - lo, 1e-6), 0, 1)
        xyz[:, 1] = mid[rows, band - 1] * (1 - f) + mid[rows, band] * f
        probe = np.minimum(np.searchsorted(BANDS, a / width), len(BANDS) - 1)
        valid = (
            (a + 0.45 <= width)
            & (cover[side, i, probe] > 0.85)
            & (length > 0.55)
            & (length < 3.5)
            & (np.abs(pitch) < 16)
        )
        result.append(
            np.column_stack(
                (
                    xyz,
                    along,
                    length * 0.5,
                    rng.uniform(0.76, 1.16, len(i)),
                    rng.uniform(0.62, 1.1, len(i)),
                    pitch,
                )
            )[valid]
        )
    return np.vstack(result)


def clip_tufts(rows, road_rows, pit_rows, excluded):
    """Drop tufts within TUFT_CLEARANCE of the asphalt or the pit lane; narrow the ones close to it."""
    if not len(rows):
        return rows
    xz = rows[:, [0, 2]]
    clear = strip_distance(xz, road_rows, True)
    if pit_rows is not None:
        clear = np.minimum(clear, strip_distance(xz, pit_rows, False))
    keep = (clear >= TUFT_CLEARANCE + TUFT_MARGIN) & ~excluded(xz)
    rows, clear = rows[keep].copy(), clear[keep]
    # Lateral half width of a cluster is TUFT_HALF_WIDTH * scale: keep its blades off the asphalt.
    rows[:, 5] = np.minimum(rows[:, 5], np.maximum((clear - 0.1) / TUFT_HALF_WIDTH, 0.3))
    return rows


def fence_posts(geo):
    faces = geo.get("Temporary_Track_CatchFences", np.empty((0, 3))).reshape(-1, 4, 3)
    if not len(faces):
        return np.empty((0, 7))
    a, b = faces[::2, 0], faces[::2, 1]
    yaw = np.degrees(np.arctan2((b - a)[:, 2], (b - a)[:, 0]))
    return np.column_stack((a, yaw, np.ones((len(a), 3))))


def prototypes(glb):
    glb.mat("Base", color=(0.082, 0.098, 0.036))
    glb.mat("Zinc", color=(0.105, 0.113, 0.13), rough=0.44, metal=0.66)
    # A steel upright and return over the fence. The existing fence faces
    # determine placement, so the same gaps remain open at marshal posts.
    p = []
    for start, end in [((0, -0.06, 0), (0, 2.46, 0)), ((0, 2.46, 0), (0, 2.9, -0.36))]:
        ring = np.array([[-1, 0, -1], [1, 0, -1], [1, 0, 1], [-1, 0, 1]]) * 0.047
        for a, b in zip(ring, np.roll(ring, -1, axis=0)):
            p.extend((a + start, b + start, b + end, a + end))
    pts = np.array(p).reshape(-1, 4, 3)
    n = np.cross(pts[:, 1] - pts[:, 0], pts[:, 2] - pts[:, 0])
    n /= np.linalg.norm(n, axis=1)[:, None]
    idx = (4 * np.arange(len(pts))[:, None] + [0, 1, 2, 0, 2, 3]).flatten()
    glb.mesh(
        "Post",
        [
            glb.primitive(
                np.array(p),
                n.repeat(4, axis=0),
                np.tile([[0, 1], [1, 1], [1, 0], [0, 0]], (len(pts), 1)),
                idx,
                "Zinc",
            )
        ],
    )

    rng = np.random.default_rng(466)
    roots = np.column_stack((rng.uniform(-1, 1, 150), np.full(150, -0.018), rng.uniform(-0.5, 0.5, 150)))
    roots = np.repeat(roots, 3, axis=0)
    angle = rng.uniform(0, 6.28, len(roots))
    stretch = np.column_stack((np.cos(angle), np.zeros(len(angle)), np.sin(angle)))
    tip = roots + np.column_stack(
        (
            rng.uniform(-0.032, 0.032, len(roots)),
            rng.uniform(0.036, 0.104, len(roots)),
            rng.uniform(-0.035, 0.035, len(roots)),
        )
    )
    xyz = np.stack((roots - 0.006 * stretch, roots + 0.006 * stretch, tip), axis=1).reshape(-1, 3)
    uv = np.tile([[0, 0], [1, 0], [0.5, 1]], (len(roots), 1))
    glb.mesh(
        "Tuft", [glb.primitive(xyz, np.tile([0.0, 1.0, 0.0], (len(xyz), 1)), uv, np.arange(len(xyz)), "Base")]
    )

    for tree in ("Fir", "Spruce", "Broadleaf"):
        h = 6 if tree == "Broadleaf" else 15
        w = 6 if tree == "Broadleaf" else 7.5
        for far in (False, True):
            chunks = []
            for layer in [0] if far else [1, 2, 3]:
                name = tree + str(layer)
                glb.mat(name, diffuse=ART / (name + ".png"), mask=True)
                vertices, normals, uv, indices = [], [], [], []
                depth = {0: 0, 1: -0.20, 2: 0, 3: 0.2}[layer] * w
                for angle in (0, np.pi * 0.5):
                    right = np.array([np.cos(angle), 0.0, np.sin(angle)])
                    forward = np.array([-np.sin(angle), 0.0, np.cos(angle)])
                    base = len(vertices)
                    for v in (0.0, 0.48, 1.0):
                        for u in (-0.5, 0.0, 0.5):
                            vertices.append(
                                u * w * right
                                + (depth * (1.0 - 1.3 * u * u)) * forward
                                + np.array([0, h * (v - 0.01), 0])
                            )
                            n = right * u + forward * depth / w + np.array([0, 0.77, 0])
                            normals.append(n / np.linalg.norm(n))
                            uv.append((u + 0.5, 1.0 - v))
                    for i in (0, 1, 3, 4):
                        indices.extend(np.array([0, 1, 3, 3, 1, 4]) + base + i)
                chunks.append(
                    glb.primitive(
                        np.array(vertices), np.array(normals), np.array(uv), np.array(indices), name
                    )
                )
            glb.mesh(tree + ("Far" if far else "Near"), chunks)


def land_mesh(land, photo):
    grid, triangles = land.grid, land.tri
    norm = np.zeros_like(grid)
    a, b, c = grid[triangles].transpose(1, 0, 2)
    fn = np.cross(b - a, c - a)
    for col in triangles.T:
        np.add.at(norm, col, fn)
    length = np.linalg.norm(norm, axis=1)
    norm = np.where(length[:, None] > 1.0e-9, norm / np.maximum(length, 1.0e-9)[:, None], [0.0, 1.0, 0.0])
    uv = np.clip((grid[:, [0, 2]] - photo.lo) / photo.span, 0.002, 0.998)
    return grid, norm, uv, triangles


# --------------------------------------------------------------------------------------------
# Driver
# --------------------------------------------------------------------------------------------


def write_atomic(path, data):
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def instance_bytes(batches):
    out = bytearray(b"SL01")
    for key, rows in batches.items():
        if not len(rows):
            continue
        if rows.shape[1] == 7:
            rows = np.column_stack((rows, np.zeros(len(rows))))
        assert rows.shape[1] == 8 and np.isfinite(rows).all() and len(rows) < 100000, key
        out += struct.pack("<16sI", key.encode(), len(rows))
        out += rows.astype("<f4").tobytes()
    return bytes(out)


def bake(cid, assets, land_dir):
    folder = assets / cid
    stem = cid.capitalize()
    m = json.loads((folder / (cid + "-track-manifest.json")).read_text())
    cfg = ground_config(cid)
    rng = np.random.default_rng(m["round"] + 1058)
    tuft_rng = np.random.default_rng(m["round"] + 2117)
    geo = scene(folder / (stem + "Venue.glb"))
    road = np.fromfile(folder / (stem + "Road.bin"), "<f4").reshape(-1, 5).astype(float)
    pit = read_pit(folder / (stem + "Pit.bin"))
    bank = read_bank(folder / (stem + "Bank.bin"), len(road))
    center = (road[:, :2] + road[:, 2:4]) * 0.5
    pits = cKDTree(pit[:, [0, 2]])
    photo = Aerial(cid)
    resolver = lap_resolver(cid, m, center)
    decks = np.zeros(len(road), bool)
    if cfg.decks:
        decks = np.asarray(resolver.mask(cfg.decks), bool)
    # The builder's own deck stations (manifest deckSpans, W1-TRACK) are authoritative: they include decks that
    # the override does not spell out as a Range (e.g. a crossover without 'upper', Suzuka).
    for d in m.get("deckSpans") or []:
        st = d.get("stations") if isinstance(d, dict) else None
        if isinstance(st, list) and len(st) == 2 and all(isinstance(v, int) for v in st):
            i0, i1 = st[0] % len(road), st[1] % len(road)
            idx = np.arange(i0, i1 + 1) if i0 <= i1 else np.r_[np.arange(i0, len(road)), np.arange(0, i1 + 1)]
            decks[idx] = True
    inner, outer = apron_ribbon(geo, road, bank, cfg)
    edges = inner.copy()
    edges[:, :, 1] += 0.02
    outer, kept = trim_overlaps(inner, outer, edges, geo.get("Permanent_Track_PitLane"), decks)
    pos, offsets, cover = runoff(cfg, inner, outer, photo, pits, center, resolver)
    land = Terrain(geo["Permanent_Terrain_Ground"], geo["terrain_indices"])
    fit = ground_fit(cid, land, geo, edges, pos, decks)
    # At a pit underpass, skirts end in the roof slab rather than crossing the lane.
    box = geo.get("Permanent_" + stem + "_PitTunnel_Box")
    tunnel = (box, geo["pit_box_indices"]) if box is not None else None
    meshes = {
        "Shoulder_" + stem: [(*shoulders(pos, offsets, cover, fit, inner, tunnel), "Base")],
        "Land_" + stem: [(*land_mesh(land, photo), "Base")],
    }
    excluded = exclusion(cfg, m["origin"])
    batches = vegetation(cfg, geo, photo, m["origin"], cKDTree(center), pits, rng, excluded)
    if cid == "monaco":
        instances = json.loads((folder / "MonacoInstances.json").read_text())
        batches.update(monaco_gardens(land, cKDTree(center), pits, excluded, instances))
    road_rows = np.stack((road[:, [0, 4, 1]], road[:, [2, 4, 3]]), axis=1)
    lane = geo.get("Permanent_Track_PitLane")
    pit_rows = lane.reshape(-1, 2, 3) if lane is not None and len(lane) >= 4 else None
    batches["Tuft"] = clip_tufts(blades(pos, cover, offsets, tuft_rng), road_rows, pit_rows, excluded)
    batches["Post"] = fence_posts(geo)
    write_atomic(land_dir / (stem + ".bin"), instance_bytes(batches))
    report = dict(
        circuit=cid,
        stations=len(road),
        pit_rows=len(pit),
        bank=bank is not None,
        decks=int(decks.sum()),
        trimmed=int((kept < 0.999).sum()),
        turf_pct=round(float((cover > 0.5).mean() * 100), 1),
        gravel_pct=round(float((cover < -0.5).mean() * 100), 1),
        instances={k: len(v) for k, v in batches.items()},
        **{k: round(v, 3) if isinstance(v, float) else v for k, v in fit.stats.items()},
    )
    print(json.dumps(report), flush=True)
    return meshes, report


def read_ground(path):
    """{mesh name: [(positions, normals, uv, indices, material)]} for the Shoulder_/Land_ meshes."""
    meshes = {}
    if not path.is_file():
        return meshes
    with path.open("rb") as f:
        size = struct.unpack_from("<I", f.read(20), 12)[0]
        doc = json.loads(f.read(size))
        f.read(8)
        buf = f.read()

    def data(i, dtype=None):
        a = doc["accessors"][i]
        v = doc["bufferViews"][a["bufferView"]]
        dt = {5126: "<f4", 5125: "<u4", 5123: "<u2"}[a["componentType"]]
        width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
        return np.frombuffer(buf, dt, a["count"] * width, v.get("byteOffset", 0) + a.get("byteOffset", 0)).reshape(
            a["count"], width
        )

    for mesh in doc["meshes"]:
        if not mesh["name"].startswith(("Shoulder_", "Land_")):
            continue
        prims = []
        for p in mesh["primitives"]:
            attr = p["attributes"]
            material = doc["materials"][p["material"]]["name"].removeprefix("M_")
            prims.append(
                (data(attr["POSITION"]), data(attr["NORMAL"]), data(attr["TEXCOORD_0"]), data(p["indices"]).ravel(), material)
            )
        meshes[mesh["name"]] = prims
    return meshes


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--only", nargs="+", metavar="CID", help="bake only these circuits (merged into Ground.glb)")
    parser.add_argument("--scratch", type=Path, metavar="DIR", help="write DIR/Ground.glb and DIR/StintLand/ instead")
    parser.add_argument("--assets", type=Path, default=ASSETS, metavar="DIR", help="read DIR/<cid>/ (default unreal/Assets)")
    args = parser.parse_args()
    ids = list(overrides.CIRCUIT_IDS)
    chosen = list(dict.fromkeys(args.only or ids))
    unknown = [c for c in chosen if c not in ids]
    if unknown:
        parser.error(f"unknown circuit ids: {unknown}")
    if args.scratch:
        art = args.scratch.resolve()
        land_dir = art / "StintLand"
        if art in (ART.resolve(), LAND.resolve(), LAND.parent.resolve()) or art.is_relative_to(LAND.parent.resolve()):
            parser.error("--scratch must not point at the canonical outputs")
    else:
        art, land_dir = ART, LAND
    art.mkdir(parents=True, exist_ok=True)
    land_dir.mkdir(parents=True, exist_ok=True)
    assets = args.assets.resolve()

    baked, reports = {}, []
    for cid in chosen:
        meshes, report = bake(cid, assets, land_dir)
        baked.update(meshes)
        reports.append(report)

    target = art / "Ground.glb"
    with open(art / ".Ground.glb.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        kept = read_ground(target) if args.only else {}
        glb = GLB()
        prototypes(glb)
        for cid in ids:
            stem = cid.capitalize()
            for name in ("Shoulder_" + stem, "Land_" + stem):
                prims = baked.get(name, kept.get(name))
                if prims is None:
                    continue
                glb.mesh(
                    name,
                    [
                        glb.primitive(
                            np.asarray(p, np.float32), np.asarray(nrm, np.float32), np.asarray(uv, np.float32),
                            np.asarray(idx).reshape(-1, 3), mat,
                        )
                        for p, nrm, uv, idx, mat in prims
                    ],
                )
        tmp = target.with_name(f".Ground.{os.getpid()}.tmp.glb")
        glb.write(tmp)
        os.replace(tmp, target)
    copied = sorted({n.split("_", 1)[1] for n in kept} - {c.capitalize() for c in chosen})
    print(target, "baked", len(chosen), "circuits", ("kept " + str(len(copied))) if args.only else "", flush=True)
    if args.scratch:
        (art / "ground-report.json").write_text(json.dumps(reports, indent=1) + "\n")


if __name__ == "__main__":
    main()
