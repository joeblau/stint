# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "scipy>=1.14", "shapely>=2.0"]
# ///
"""Offline geometry QA for a built circuit (no Unreal).

Usage (repository root):
    uv run unreal/Tools/circuit_builder/qa/qa_geometry.py monaco --out build/track-audit/monaco/qa.json
    uv run unreal/Tools/circuit_builder/qa/qa_geometry.py monaco --assets build/_snapshot-2026-12-14-pre-trackfix/unreal/Assets/monaco --out /tmp/old.json
    uv run unreal/Tools/circuit_builder/qa/qa_geometry.py suzuka --film build/track-audit/suzuka/stage --out ...
    uv run unreal/Tools/circuit_builder/qa/qa_geometry.py monaco --film canonical --out ...

BASE mode reads unreal/Assets/<cid>/ (or --assets DIR): <Stem>Road.bin, <Stem>Pit.bin, optional
<Stem>Bank.bin, <Stem>Venue.glb, <Stem>Instances.json and <cid>-track-manifest.json. Shoulder and
Land_ meshes come from build/cinema/art/Ground.glb (or --ground GLB) and StintLand/<Stem>.bin.

FILM mode (--film STAGE_DIR) checks what cinema mode shows: the film road (FilmRoads, SpaSurvey for
Spa), Film<Stem>.glb + Trim<Stem>.glb (Ardennes.glb for Spa), FilmRoads/<Stem>Instances.json and
StintLand/Film<Stem>.bin. Every file is looked up by name anywhere under STAGE_DIR first (scratch
bakes) and falls back to the canonical location. ``--film canonical`` uses only canonical files.
Meshes that StintLook hides in cinema (Permanent_Terrain_Ground when Land_ exists, aprons when the
shoulder exists, escape roads, spectators/yachts replaced by Detail_) are skipped.

Output keys (all always present; None when the input is missing):
  corridor_intrusion_tris  distinct triangles of non-road layers inside the road envelope
                           (|lateral| <= half width + 1.0 m, road_y - 0.2 .. road_y + 5.5 m),
                           excluding declared tunnel shells (inside declared spans) and overhead
                           layers above their clearance. Layer rules:
                             obstruction (buildings, grandstands, paddock, landmarks, detail ...)
                                         full envelope;
                             ground (terrain, Land_, water) only where it rises above the road:
                                         h > 0.05 m over the asphalt, h > 0.30 m in the 1 m margin;
                             edge furniture (barriers, fences, Tecpro, sponsors, pit wall) only on
                                         the asphalt itself (|lat| < hw - 0.05);
                             secondary surfaces (pit lane, escape roads/lanes, runoff) only on the
                                         asphalt and > 0.05 m above it;
                             overhead (overpasses, footbridges, gantry, trim) only below the
                                         required clearance (declared clearance_m, else 4.5 m);
                             tunnel shells: excluded inside declared tunnel spans (+/- 12 m).
  corridor_intrusion_by_layer, corridor_intrusion_spans, tunnel_bore_intrusion_tris,
  corridor_intrusion_instances, corridor_intrusion_audit_envelope (the track-audit intrusion.py
  envelope: hw + 0.5 m, 0.05 .. 4.5 m, its own layer exclusions; for comparison with
  build/track-audit/<cid>/intrusions_summary.json),
  terrain_holes_50m        missing terrain grid quads within 50 m of the centerline, outside the
                           declared tunnel cut (shell half width + 3 m around declared spans);
  lap_delta_pct            (Road.bin midline lap - FIA length) / FIA length * 100;
  centerline_dev_mean_m / _p95_m / _max_m vs the ref centerline (circuits/<cid>.ref.geojson
                           role=centerline, or --ref);
  start_line_dev_m         station 0 vs the ref control_line (else vs the override start_line.ll);
  grid_slots               grid boxes in Permanent_Track_StartGrid;
  pit_side, pit_length_m, pit_ref_length_m, pit_intrusion_tris (pit corridor = width_m / 2 + 0.5 m,
                           points past the open ends of the pit polyline are not pit lane), with
                           pit_intrusion_by_layer and pit_intrusion_spans (pit samples, metres along);
  pit_tunnel_separation_m  minimum vertical separation between the two driving surfaces where a
                           covered pit lane crosses under the track. The first 4 m of the bore
                           must also be clear of terrain, tunnel walls and road geometry.
  barrier_coverage_left / _right   fraction of non-opening stations with a barrier on that side
                           (openings: declared escape_openings, barriers.gaps, pit merges, declared
                           tunnels, manifest barrierOpenings when present);
  overhead_structures      [{kind, station, s_m, clearance_m, layers, stations}] over the asphalt;
  tunnel_spans_m           measured tunnel-shell coverage [{s0_m, s1_m, length_m}], plus
                           tunnel_shell_outside_declared_m (shell over open road) and
                           declared_tunnel_shell_coverage per declared span;
  instance_dy_p99_m        |instance y - surface under it| p99 (Instances.json rows);
  water_levels_per_body    max distinct water levels in one connected water body;
  shoulder_gap_p95_m       |shoulder outer edge y - terrain y| p95 (and shoulder_gap_max_m);
  escape_lane_spikes       paved triangles with a discontinuity between streets at different heights;
  bank_deg_at              [{anchor, name, expected_deg, deg, deg_max, raised}] per banking entry;
  sha256                   {road, pit, bank, venue, film_glb, trim_glb}.

evaluate(metrics, cid) -> list of {check, message} issues using overrides qa.thresholds over
overrides.QA_DEFAULTS (validator.py calls it).
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import struct
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable

import numpy as np
from scipy.spatial import cKDTree

TOOLS_DIR = Path(__file__).resolve().parents[2]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))
from circuit_builder import overrides  # noqa: E402

ROOT = overrides.ROOT
ASSETS = ROOT / "unreal/Assets"
CONTENT = ROOT / "unreal/StintUE5/Content"
FILM_ROADS = CONTENT / "FilmRoads"
SPA_SURVEY = CONTENT / "SpaSurvey"
STINT_LAND = CONTENT / "StintLand"
SEASON_SETS = ROOT / "build/season-film/sets"
CINEMA_ART = ROOT / "build/cinema/art"
SPA_LIVE = ROOT / "build/raidillon/live"

ENVELOPE_MARGIN_M = 1.0
BAND_LO_M = -0.2
BAND_HI_M = 5.5
GROUND_ON_ROAD_M = 0.05
GROUND_MARGIN_M = 0.30
DEFAULT_OVERHEAD_CLEARANCE_M = 4.5
TUNNEL_PORTAL_MARGIN_M = 12.0
PIT_MARGIN_M = 0.5
PIT_BORE_CLEARANCE_M = 4.0
SAMPLE_STEP_M = 0.35
AUDIT_MARGIN_M, AUDIT_LO_M, AUDIT_HI_M = 0.5, 0.05, 4.5

PROTOTYPE_NAMES = {"Palm", "Floodlight", "Island", "Shrub", "Lamp", "Blocks", "Hedge", "BasisEast", "BasisSouth",
                   "Lamps", "Post", "Tuft"}
ROAD_PREFIXES = ("Permanent_Track_Asphalt", "Permanent_Track_WhiteLines", "Permanent_Track_StartGrid",
                 "Permanent_Track_Kerbs", "Permanent_Track_Drainage", "Permanent_Track_Aprons",
                 "Permanent_Track_TrackLimit", "Permanent_Track_LimitLines", "Permanent_Track_PaintedLines",
                 "Permanent_Track_Markings", "Permanent_TrackDecks",
                 "Shoulder_", "Track_Asphalt", "Track_WhiteLines", "Track_Kerbs")
SECONDARY_PREFIXES = ("Permanent_Track_PitLane", "Permanent_Track_EscapeRoads", "Permanent_Track_EscapeLanes",
                      "Permanent_Runoff_", "Permanent_Track_PitBox")
EDGE_TOKENS = ("Barrier", "Armco", "Tecpro", "CatchFence", "Sponsor", "PitWall", "Tyre", "Guardrail", "Fence")
BARRIER_TOKENS = ("Barrier", "Armco", "Tecpro", "Tyre", "PitWall", "Guardrail")
GROUND_PREFIXES = ("Permanent_Terrain_Ground", "Land_", "Permanent_Water", "Permanent_Seabed")
OVERHEAD_TOKENS = ("Overpass", "PedestrianBridge", "StartGantry", "StartLights", "Gantry", "Footbridge",
                   "Gondola", "Monorail", "AdArch", "Highway", "Viaduct", "Bridge")
# The audit's intrusion.py exclusions (for corridor_intrusion_audit_envelope only).
AUDIT_ROADLIKE = {"Permanent_Track_Asphalt", "Permanent_Track_Asphalt_Resurfaced", "Permanent_Track_WhiteLines",
                  "Permanent_Track_StartGrid", "Permanent_Track_Kerbs_A", "Permanent_Track_Kerbs_B",
                  "Permanent_Track_Drainage", "Permanent_Track_Aprons", "BasisEast", "BasisSouth"}


def stem_of(cid: str) -> str:
    return cid[0].upper() + cid[1:]


# ---------------------------------------------------------------------------
# GLB
# ---------------------------------------------------------------------------

@dataclass
class Prim:
    V: np.ndarray            # (N, 3) float64, node transform applied
    T: np.ndarray            # (M, 3) int64
    uv: np.ndarray | None    # (N, 2) TEXCOORD_0 or None
    material: str


def _quat_mat(q):
    x, y, z, w = q
    return np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                     [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                     [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


def _node_matrix(n: dict) -> np.ndarray:
    if "matrix" in n:
        return np.array(n["matrix"], dtype=np.float64).reshape(4, 4).T
    M = np.eye(4)
    S = np.diag(list(n.get("scale", [1, 1, 1])) + [1])
    R = np.eye(4)
    if "rotation" in n:
        R[:3, :3] = _quat_mat(n["rotation"])
    M[:3, 3] = n.get("translation", [0, 0, 0])
    return M @ R @ S


def read_glb(path: Path, want: Callable[[str], bool] | None = None, uv: bool = False) -> dict[str, list[Prim]]:
    """{mesh name: [Prim]} for the meshes `want` accepts (all when None)."""
    data = Path(path).read_bytes()
    if data[:4] != b"glTF":
        raise ValueError(f"{path} is not a GLB")
    jlen = struct.unpack_from("<I", data, 12)[0]
    doc = json.loads(data[20:20 + jlen])
    off = 20 + jlen
    blen = struct.unpack_from("<I", data, off)[0] if off + 8 <= len(data) else 0
    buf = memoryview(data)[off + 8:off + 8 + blen]

    def acc(i: int) -> np.ndarray:
        a = doc["accessors"][i]
        bv = doc["bufferViews"][a["bufferView"]]
        dt = {5126: "<f4", 5125: "<u4", 5123: "<u2", 5121: "u1", 5122: "<i2", 5120: "i1"}[a["componentType"]]
        nc = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}[a["type"]]
        o = a.get("byteOffset", 0) + bv.get("byteOffset", 0)
        isz = np.dtype(dt).itemsize * nc
        stride = bv.get("byteStride")
        if stride and stride != isz:
            raw = np.frombuffer(buf, "u1", stride * (a["count"] - 1) + isz, o)
            raw = np.lib.stride_tricks.as_strided(raw, (a["count"], isz), (stride, 1))
            return raw.copy().view(dt).reshape(a["count"], nc)
        return np.frombuffer(buf, dt, a["count"] * nc, o).reshape(a["count"], nc).copy()

    mats = [m.get("name", "") for m in doc.get("materials", [])]
    world: dict[int, np.ndarray] = {}

    def walk(ni: int, P: np.ndarray) -> None:
        n = doc["nodes"][ni]
        M = P @ _node_matrix(n)
        world.setdefault(ni, M)
        for c in n.get("children", []):
            walk(c, M)

    if doc.get("scenes"):
        for ni in doc["scenes"][doc.get("scene", 0)].get("nodes", []):
            walk(ni, np.eye(4))
    else:
        for ni in range(len(doc.get("nodes", []))):
            walk(ni, np.eye(4))
    out: dict[str, list[Prim]] = {}
    seen_mesh: set[tuple[int, int]] = set()
    for ni, M in world.items():
        n = doc["nodes"][ni]
        if "mesh" not in n:
            continue
        m = doc["meshes"][n["mesh"]]
        name = m.get("name") or n.get("name") or f"mesh{n['mesh']}"
        if want is not None and not want(name):
            continue
        if (ni, n["mesh"]) in seen_mesh:
            continue
        seen_mesh.add((ni, n["mesh"]))
        ident = np.allclose(M, np.eye(4))
        for p in m.get("primitives", []):
            if p.get("mode", 4) != 4 or "POSITION" not in p.get("attributes", {}):
                continue
            pos = acc(p["attributes"]["POSITION"]).astype(np.float64)
            if not ident:
                pos = (np.c_[pos, np.ones(len(pos))] @ M.T)[:, :3]
            idx = acc(p["indices"]).reshape(-1, 3).astype(np.int64) if "indices" in p else np.arange(len(pos)).reshape(-1, 3)
            tex = acc(p["attributes"]["TEXCOORD_0"]).astype(np.float64) if (uv and "TEXCOORD_0" in p["attributes"]) else None
            out.setdefault(name, []).append(Prim(pos, idx, tex, mats[p["material"]] if "material" in p and p["material"] < len(mats) else ""))
    return out


def merged(prims: list[Prim]) -> tuple[np.ndarray, np.ndarray]:
    Vs, Ts, off = [], [], 0
    for p in prims:
        Vs.append(p.V)
        Ts.append(p.T + off)
        off += len(p.V)
    if not Vs:
        return np.zeros((0, 3)), np.zeros((0, 3), np.int64)
    return np.vstack(Vs), np.vstack(Ts)


# ---------------------------------------------------------------------------
# Road / pit
# ---------------------------------------------------------------------------

@dataclass
class Road:
    L: np.ndarray        # (n, 3) left edge x, y, z
    R: np.ndarray        # (n, 3) right edge
    C: np.ndarray        # (n, 3) midline
    hw: np.ndarray       # (n,) half width
    right: np.ndarray    # (n, 3) unit horizontal left -> right
    s: np.ndarray        # (n,) station distance in the builder's s (rescaled to the manifest lap)
    lap: float           # manifest lap (or midline lap)
    lap_midline: float   # closed midline polyline length
    bank_rad: np.ndarray | None

    @property
    def n(self) -> int:
        return len(self.C)


def load_road(road_path: Path, bank_path: Path | None = None, manifest_lap: float | None = None,
              base: tuple[Path, Path] | None = None) -> Road:
    """base = (base Road.bin, base Bank.bin): used when bank_path is missing (a film road without its own
    Bank.bin, e.g. Spa's set.py --live): the edge heights keep the base edge offsets from the centre."""
    raw = np.fromfile(road_path, "<f4")
    if raw.size % 5:
        raise ValueError(f"{road_path} is not a multiple of 20 bytes")
    r = raw.reshape(-1, 5).astype(np.float64)
    n = len(r)
    yl = yr = r[:, 4].copy()
    bank = None
    if bank_path is not None and Path(bank_path).is_file():
        b = np.fromfile(bank_path, "<f4")
        if b.size == n * 3:
            b = b.reshape(-1, 3).astype(np.float64)
            yl, yr, bank = b[:, 0], b[:, 1], b[:, 2]
    elif base is not None and all(q is not None and Path(q).is_file() for q in base):
        br = np.fromfile(base[0], "<f4")
        bb = np.fromfile(base[1], "<f4")
        if br.size == n * 5 and bb.size == n * 3:
            br, bb = br.reshape(-1, 5).astype(np.float64), bb.reshape(-1, 3).astype(np.float64)
            yl, yr, bank = r[:, 4] + bb[:, 0] - br[:, 4], r[:, 4] + bb[:, 1] - br[:, 4], bb[:, 2]
    L = np.c_[r[:, 0], yl, r[:, 1]]
    R = np.c_[r[:, 2], yr, r[:, 3]]
    C = np.c_[(r[:, 0] + r[:, 2]) * 0.5, r[:, 4], (r[:, 1] + r[:, 3]) * 0.5]
    lr = (R - L)[:, [0, 2]]
    W = np.maximum(np.linalg.norm(lr, axis=1), 1e-6)
    right = np.zeros((n, 3))
    right[:, 0], right[:, 2] = lr[:, 0] / W, lr[:, 1] / W
    seg = np.linalg.norm(np.roll(C[:, [0, 2]], -1, axis=0) - C[:, [0, 2]], axis=1)
    s = np.concatenate([[0.0], np.cumsum(seg[:-1])])
    lap_mid = float(seg.sum())
    lap = lap_mid
    if manifest_lap and lap_mid > 0:
        s = s * (float(manifest_lap) / lap_mid)
        lap = float(manifest_lap)
    return Road(L, R, C, W * 0.5, right, s, lap, lap_mid, bank)


class Projector:
    """Nearest-centerline lookup over a densified (0.5 m) polyline; candidates handle crossovers."""

    def __init__(self, P: np.ndarray, closed: bool, step: float = 0.5):
        self.P = np.asarray(P, dtype=np.float64)
        self.closed = closed
        n = len(self.P)
        idx = np.arange(n if closed else n - 1)
        j = (idx + 1) % n
        seg = self.P[j][:, [0, 2]] - self.P[idx][:, [0, 2]]
        m = np.maximum(1, np.ceil(np.linalg.norm(seg, axis=1) / step).astype(int))
        self.di = np.repeat(idx, m)
        start = np.repeat(np.cumsum(m) - m, m)
        self.du = (np.arange(len(self.di)) - start) / np.repeat(m, m)
        if not closed:
            self.di = np.r_[self.di, n - 2]
            self.du = np.r_[self.du, 1.0]
        dj = (self.di + 1) % n if closed else np.minimum(self.di + 1, n - 1)
        D = self.P[self.di][:, [0, 2]] + (self.P[dj] - self.P[self.di])[:, [0, 2]] * self.du[:, None]
        self.D = D
        self.tree = cKDTree(D)

    def query(self, xz: np.ndarray, k: int = 6, rmax: float = np.inf) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """(dist, station i, u), each (Q, k); invalid entries have i == -1."""
        d, ix = self.tree.query(xz, k=k, distance_upper_bound=rmax)
        if k == 1:
            d, ix = d[:, None], ix[:, None]
        ok = ix < len(self.D)
        ixc = np.where(ok, ix, 0)
        i = np.where(ok, self.di[ixc], -1)
        u = np.where(ok, self.du[ixc], 0.0)
        return d, i, u

    def nearest(self, xz: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        d, i, u = self.query(xz, k=1)
        return d[:, 0], i[:, 0], u[:, 0]


def road_local(road: Road, i: np.ndarray, u: np.ndarray, pts: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(lateral (+ right), half width, road surface y at that lateral) for points relative to station i + u."""
    n = road.n
    j = (i + 1) % n
    uu = u[..., None]
    Lp = road.L[i] * (1 - uu) + road.L[j] * uu
    Rp = road.R[i] * (1 - uu) + road.R[j] * uu
    lr = (Rp - Lp)[..., [0, 2]]
    W = np.maximum(np.linalg.norm(lr, axis=-1), 1e-6)
    cen = (Lp + Rp)[..., [0, 2]] * 0.5
    lat = ((pts[..., [0, 2]] - cen) * lr).sum(-1) / W
    t = np.clip(lat / W + 0.5, 0.0, 1.0)
    ry = Lp[..., 1] * (1 - t) + Rp[..., 1] * t
    return lat, W * 0.5, ry


def pit_local(pit: np.ndarray, i: np.ndarray, u: np.ndarray, pts: np.ndarray,
              with_lon: bool = False) -> tuple[np.ndarray, ...]:
    """(lateral, pit y[, longitudinal offset]) relative to open pit polyline segment i + u. The
    longitudinal offset lets callers reject points beyond the ends of the open polyline, which
    otherwise project onto the end sample with a small lateral offset."""
    j = np.minimum(i + 1, len(pit) - 1)
    a, b = pit[i], pit[j]
    uu = u[..., None]
    p = a * (1 - uu) + b * uu
    d = (b - a)[..., [0, 2]]
    L = np.maximum(np.linalg.norm(d, axis=-1), 1e-6)
    rx, rz = -d[..., 1] / L, d[..., 0] / L  # right of travel in +X east / +Z south: (-dz, dx)
    v = pts[..., [0, 2]] - p[..., [0, 2]]
    lat = v[..., 0] * rx + v[..., 1] * rz
    if with_lon:
        lon = (v[..., 0] * d[..., 0] + v[..., 1] * d[..., 1]) / L
        return lat, p[..., 1], lon
    return lat, p[..., 1]


# ---------------------------------------------------------------------------
# Triangle sampling and height sampling
# ---------------------------------------------------------------------------

def sample_triangles(V: np.ndarray, T: np.ndarray, step: float = SAMPLE_STEP_M, max_k: int = 300,
                     batch: int = 2_000_000) -> Iterable[tuple[np.ndarray, np.ndarray]]:
    """Yield (points (S, 3), owner triangle index (S,)) covering each triangle at ~step spacing."""
    if len(T) == 0:
        return
    a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
    e = np.maximum(np.maximum(np.linalg.norm(b - a, axis=1), np.linalg.norm(c - b, axis=1)), np.linalg.norm(a - c, axis=1))
    K = np.clip(np.ceil(e / step).astype(int), 1, max_k)
    for k in np.unique(K):
        sel = np.flatnonzero(K == k)
        ii, jj = np.meshgrid(np.arange(k + 1), np.arange(k + 1), indexing="ij")
        m = (ii + jj) <= k
        w1 = ii[m] / k
        w2 = jj[m] / k
        w0 = 1 - w1 - w2
        per = len(w0)
        chunk = max(1, batch // per)
        for c0 in range(0, len(sel), chunk):
            s = sel[c0:c0 + chunk]
            P = (a[s, None, :] * w0[None, :, None] + b[s, None, :] * w1[None, :, None] + c[s, None, :] * w2[None, :, None]).reshape(-1, 3)
            yield P, np.repeat(s, per)


class TriSampler:
    """Vertical ray sampler: y of the mesh surface at (x, z) via a uniform grid hash over XZ."""

    def __init__(self, V: np.ndarray, T: np.ndarray, cell: float | None = None):
        self.empty = len(T) == 0
        if self.empty:
            return
        V = np.asarray(V, dtype=np.float64)
        a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
        # drop vertical/degenerate triangles (zero XZ area)
        ab = (b - a)[:, [0, 2]]
        ac = (c - a)[:, [0, 2]]
        den = ab[:, 0] * ac[:, 1] - ab[:, 1] * ac[:, 0]
        keep = np.abs(den) > 1e-9
        a, b, c, ab, ac, den = a[keep], b[keep], c[keep], ab[keep], ac[keep], den[keep]
        self.empty = len(a) == 0
        if self.empty:
            return
        xs = np.stack([a[:, 0], b[:, 0], c[:, 0]], 1)
        zs = np.stack([a[:, 2], b[:, 2], c[:, 2]], 1)
        x0, x1, z0, z1 = xs.min(1), xs.max(1), zs.min(1), zs.max(1)
        if cell is None:
            cell = float(np.clip(np.median(np.maximum(x1 - x0, z1 - z0)) * 1.5, 0.5, 25.0))
        self.cell = cell
        self.ox, self.oz = float(x0.min()) - cell, float(z0.min()) - cell
        ix0 = np.floor((x0 - self.ox) / cell).astype(np.int64)
        ix1 = np.floor((x1 - self.ox) / cell).astype(np.int64)
        iz0 = np.floor((z0 - self.oz) / cell).astype(np.int64)
        iz1 = np.floor((z1 - self.oz) / cell).astype(np.int64)
        nx = ix1 - ix0 + 1
        nz = iz1 - iz0 + 1
        cnt = nx * nz
        tri = np.repeat(np.arange(len(a)), cnt)
        local = np.arange(len(tri)) - np.repeat(np.cumsum(cnt) - cnt, cnt)
        nxr = np.repeat(nx, cnt)
        kx = np.repeat(ix0, cnt) + local % nxr
        kz = np.repeat(iz0, cnt) + local // nxr
        self.KZ = int(kz.max()) + 2
        keys = kx * self.KZ + kz
        order = np.argsort(keys, kind="stable")
        self.keys, self.tris = keys[order], tri[order]
        self.a, self.ab, self.ac, self.den = a, ab, ac, den
        self.ya, self.yb, self.yc = a[:, 1], b[:, 1], c[:, 1]

    def sample(self, x: np.ndarray, z: np.ndarray, ref_y: np.ndarray | None = None, mode: str = "max") -> np.ndarray:
        """Surface y under each (x, z); NaN where no triangle. mode: max | min | closest (to ref_y)."""
        x = np.asarray(x, dtype=np.float64)
        z = np.asarray(z, dtype=np.float64)
        out = np.full(len(x), np.nan)
        if self.empty or len(x) == 0:
            return out
        kx = np.floor((x - self.ox) / self.cell).astype(np.int64)
        kz = np.floor((z - self.oz) / self.cell).astype(np.int64)
        ok = (kx >= 0) & (kz >= 0) & (kz < self.KZ)
        q = np.where(ok, kx * self.KZ + kz, -1)
        lo = np.searchsorted(self.keys, q, "left")
        hi = np.searchsorted(self.keys, q, "right")
        cnt = np.where(ok, hi - lo, 0)
        best = np.full(len(x), np.inf)
        active = np.flatnonzero(cnt > 0)
        j = 0
        while len(active):
            t = self.tris[lo[active] + j]
            px = x[active] - self.a[t, 0]
            pz = z[active] - self.a[t, 2]
            v = (px * self.ac[t, 1] - pz * self.ac[t, 0]) / self.den[t]
            w = (self.ab[t, 0] * pz - self.ab[t, 1] * px) / self.den[t]
            inside = (v >= -1e-7) & (w >= -1e-7) & (v + w <= 1 + 1e-7)
            if inside.any():
                qa = active[inside]
                tt = t[inside]
                y = self.ya[tt] + v[inside] * (self.yb[tt] - self.ya[tt]) + w[inside] * (self.yc[tt] - self.ya[tt])
                if mode == "max":
                    cur = out[qa]
                    out[qa] = np.where(np.isnan(cur) | (y > cur), y, cur)
                elif mode == "min":
                    cur = out[qa]
                    out[qa] = np.where(np.isnan(cur) | (y < cur), y, cur)
                else:
                    dd = np.abs(y - ref_y[qa])
                    better = dd < best[qa]
                    out[qa[better]] = y[better]
                    best[qa[better]] = dd[better]
            j += 1
            active = active[cnt[active] > j]
        return out


# ---------------------------------------------------------------------------
# Layer classes
# ---------------------------------------------------------------------------

def layer_class(name: str, protos: set[str]) -> str:
    base = name
    if base in protos or base in PROTOTYPE_NAMES or base.startswith("Basis") or \
            any(base.startswith(p + "_") and base[len(p) + 1:].isdigit() for p in protos | PROTOTYPE_NAMES):
        return "prototype"
    if base.startswith(ROAD_PREFIXES):
        return "road"
    if base.startswith(SECONDARY_PREFIXES):
        return "secondary"
    if "Tunnel" in base:
        return "tunnel"
    if base.startswith(GROUND_PREFIXES):
        return "ground"
    if base.startswith("Trim") or any(t in base for t in OVERHEAD_TOKENS):
        return "overhead"
    if any(t in base for t in EDGE_TOKENS):
        return "edge"
    return "obstruction"


def overhead_kind(name: str, cls: str) -> str:
    if cls == "tunnel":
        return "tunnel"
    if cls == "road":
        return "track_deck"
    if "Overpass" in name:
        return "overpass"
    if "PedestrianBridge" in name or "Footbridge" in name:
        return "footbridge"
    if "Gantry" in name or "StartLights" in name:
        return "gantry"
    if name.startswith("Trim"):
        return "bridge_trim"
    if "Monorail" in name:
        return "monorail"
    if "Gondola" in name:
        return "gondola"
    if name.startswith(("Permanent_Buildings", "Permanent_Roofs")):
        return "building"
    if name.startswith(("Permanent_Terrain", "Land_")):
        return "terrain"
    if name.startswith("Detail_"):
        return "detail"
    if "Grandstand" in name or "Spectators" in name:
        return "grandstand"
    if "Paddock" in name or "Garage" in name:
        return "paddock"
    if "Water" in name:
        return "water"
    if "Landmark" in name:
        return "landmark"
    return "other:" + name


# StintLook hides these in every mode (older bakes' rectangular clearance masks).
ALWAYS_HIDDEN = {"Permanent_Track_EscapeRoads"}


def hidden_in_cinema(name: str, names: set[str], stem: str) -> bool:
    if name == "Permanent_Terrain_Ground" and f"Land_{stem}" in names:
        return True
    if name == "Permanent_Track_Aprons" and f"Shoulder_{stem}" in names:
        return True
    if name == "Permanent_Track_EscapeRoads":
        return True
    detail = f"Detail_{stem}" in names
    if detail and (name == "Temporary_Spectators" or name.startswith(("Temporary_Monaco_Superyachts_", "Temporary_Miami_MarinaYachts_"))):
        return True
    return False


# ---------------------------------------------------------------------------
# Inputs
# ---------------------------------------------------------------------------

@dataclass
class Inputs:
    cid: str
    mode: str                       # base | film
    road: Path
    pit: Path | None
    bank: Path | None
    manifest: Path | None
    venue: list[Path]               # GLBs whose meshes are checked
    instances: Path | None          # Instances.json (HISM)
    stintland: Path | None          # SL01 instance file
    ground: Path | None             # GLB holding Land_/Shoulder_ (base mode)
    ref: Path | None


def _find(stage: Path | None, names: list[str], canonical: list[Path]) -> Path | None:
    if stage is not None and stage.is_dir():
        for nm in names:
            hits = sorted(stage.rglob(nm))
            if hits:
                return hits[0]
    for p in canonical:
        if p.is_file():
            return p
    return None


def assets_folder(cid: str, assets: Path | str | None = None) -> Path:
    """--assets accepts the circuit folder (holding <Stem>Road.bin) OR an assets root holding <cid>/ (the
    build_circuit.py --assets-dir / bake-ground.py --assets convention)."""
    if not assets:
        return ASSETS / cid
    a = Path(assets)
    if not (a / f"{stem_of(cid)}Road.bin").is_file() and (a / cid / f"{stem_of(cid)}Road.bin").is_file():
        return a / cid
    return a


def resolve_inputs(cid: str, assets: Path | None = None, film: str | None = None, ground: Path | None = None,
                   ref: Path | None = None) -> Inputs:
    stem = stem_of(cid)
    adir = assets_folder(cid, assets)
    ref_p = Path(ref) if ref else overrides.ref_path(cid)
    if film is None:
        return Inputs(
            cid, "base", adir / f"{stem}Road.bin",
            (adir / f"{stem}Pit.bin") if (adir / f"{stem}Pit.bin").is_file() else None,
            (adir / f"{stem}Bank.bin") if (adir / f"{stem}Bank.bin").is_file() else None,
            (adir / f"{cid}-track-manifest.json") if (adir / f"{cid}-track-manifest.json").is_file() else None,
            [adir / f"{stem}Venue.glb"],
            (adir / f"{stem}Instances.json") if (adir / f"{stem}Instances.json").is_file() else None,
            _find(None, [], [STINT_LAND / f"{stem}.bin"]),
            Path(ground) if ground else _find(None, [], [CINEMA_ART / "Ground.glb"]),
            ref_p)
    stage = None if film in ("canonical", "-", "") else Path(film)
    spa = cid == "spafrancorchamps"
    survey = SPA_SURVEY if spa else FILM_ROADS
    road = _find(stage, [f"{stem}Road.bin"], [survey / f"{stem}Road.bin"])
    if road is None:
        raise FileNotFoundError(f"No film road for {cid} under {stage} or {survey}")
    glbs = []
    if spa:
        g = _find(stage, ["Ardennes.glb"], [SPA_LIVE / "Ardennes.glb"])
        if g:
            glbs.append(g)
        # The LiveSpa dressing (truss start gantry, Kemmel sign bridge, boards) is part of the film set too.
        # Same stage rule as the Season Trim below: a stage holding its own Ardennes.glb is self-contained.
        stage_has_set = stage is not None and g is not None and stage in g.parents
        d = _find(stage, ["Dressing.glb"], [] if stage_has_set else [SPA_LIVE / "Dressing.glb"])
        if d:
            glbs.append(d)
    else:
        g = _find(stage, [f"Film{stem}.glb"], [SEASON_SETS / f"Film{stem}.glb"])
        if g:
            glbs.append(g)
        # A scratch Season bake that declares no bridges writes NO Trim<Stem>.glb (the canonical bake deletes
        # the stale one). So when the stage holds its own Film<Stem>.glb, never fall back to the canonical
        # SEASON_SETS Trim: it belongs to an older set (e.g. the wave-1 fake footbridges).
        stage_has_film = stage is not None and g is not None and stage in g.parents
        t = _find(stage, [f"Trim{stem}.glb"], [] if stage_has_film else [SEASON_SETS / f"Trim{stem}.glb"])
        if t:
            glbs.append(t)
    if not glbs:
        raise FileNotFoundError(f"No film set GLB for {cid}")
    inst = _find(stage, [f"{stem}Instances.json"], [survey / f"{stem}Instances.json", adir / f"{stem}Instances.json"])
    land = _find(stage, ["SpaArdennes.bin" if spa else f"Film{stem}.bin"],
                 [STINT_LAND / ("SpaArdennes.bin" if spa else f"Film{stem}.bin")])
    return Inputs(
        cid, "film", road,
        _find(stage, [f"{stem}Pit.bin"], [survey / f"{stem}Pit.bin"]),
        _find(stage, [f"{stem}Bank.bin"], [survey / f"{stem}Bank.bin"]),
        _find(stage, [f"{cid}-track-manifest.json"], [survey / f"{cid}-track-manifest.json", adir / f"{cid}-track-manifest.json"]),
        glbs, inst, land, None, ref_p)


def _sha(p: Path | None) -> str | None:
    if p is None or not Path(p).is_file():
        return None
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _load_doc(cid: str) -> dict[str, Any]:
    try:
        return overrides.load(cid)
    except Exception as exc:  # noqa: BLE001 - QA must still run on a broken override file
        print(f"[qa] warning: overrides.load({cid}) failed: {exc}", file=sys.stderr)
        return {}


class _Frame:
    def __init__(self, origin: dict[str, float]):
        self.lat0, self.lon0 = float(origin["latitude"]), float(origin["longitude"])
        self.lat_m, self.lon_m = float(origin["latMetersPerDeg"]), float(origin["lonMetersPerDeg"])

    def lonlat_to_xz(self, lon, lat):
        lon = np.asarray(lon, dtype=np.float64)
        lat = np.asarray(lat, dtype=np.float64)
        return (lon - self.lon0) * self.lon_m, -(lat - self.lat0) * self.lat_m

    def xz_to_lonlat(self, x, z):
        return self.lon0 + np.asarray(x) / self.lon_m, self.lat0 - np.asarray(z) / self.lat_m


# ---------------------------------------------------------------------------
# Measurement context
# ---------------------------------------------------------------------------

class Ctx:
    def __init__(self, inp: Inputs, doc: dict[str, Any] | None = None):
        self.inp = inp
        self.cid = inp.cid
        self.stem = stem_of(inp.cid)
        self.doc = doc if doc is not None else _load_doc(inp.cid)
        self.manifest = json.loads(inp.manifest.read_text()) if inp.manifest else {}
        base = None
        if inp.mode == "film" and inp.bank is None:
            adir = ASSETS / inp.cid
            base = (adir / f"{self.stem}Road.bin", adir / f"{self.stem}Bank.bin")
        self.road = load_road(inp.road, inp.bank, self.manifest.get("lapLengthMeters"), base)
        self.proj = Projector(self.road.C, closed=True)
        self.frame = _Frame(self.manifest["origin"]) if "origin" in self.manifest else None
        self.resolver = overrides.Resolver(self.frame, self.road.C[:, [0, 2]], self.road.s, self.road.lap) if self.frame else None
        self.pit = None
        if inp.pit is not None and inp.pit.is_file():
            raw = np.fromfile(inp.pit, "<f4")
            if raw.size % 4 == 0 and raw.size >= 8:
                self.pit = raw.reshape(-1, 4).astype(np.float64)
        self.warnings: list[str] = []
        self.declared_tunnels = self._declared_tunnels()
        self.tunnel_mask = self._mask(self.declared_tunnels, 0.0)
        self.tunnel_mask_portal = self._mask(self.declared_tunnels, TUNNEL_PORTAL_MARGIN_M)
        self.declared_overpasses = self._declared_overpasses()
        self.req_clearance = np.full(self.road.n, DEFAULT_OVERHEAD_CLEARANCE_M)
        for o in self.declared_overpasses:
            if o.get("clearance_m") is None or o.get("s_m") is None:
                continue
            half = 0.5 * float(o.get("width_m") or 12.0) + 6.0
            m = self._mask([(o["s_m"] - half, o["s_m"] + half)], 0.0)
            self.req_clearance[m] = max(float(o["clearance_m"]) - 0.05, 0.0)
        names: set[str] = set()
        self._glb_cache: dict[Path, dict[str, list[Prim]]] = {}
        for g in inp.venue:
            names |= set(self._meshes(g).keys())
        self.mesh_names = names
        self.protos: set[str] = set()
        if inp.instances and inp.instances.is_file():
            try:
                self.protos = set(json.loads(inp.instances.read_text()).keys())
            except Exception:  # noqa: BLE001
                pass

    # -- helpers -----------------------------------------------------------
    def _meshes(self, path: Path) -> dict[str, list[Prim]]:
        if path not in self._glb_cache:
            meshes = read_glb(path, uv=True)
            if path.name == "Dressing.glb":
                # LiveSpa Film/dressing.py writes ONE mesh 'Dressing'. Its distance boards are trackside obstructions;
                # everything else (truss start gantry, Kemmel sign bridge, poles) is checked as overhead geometry.
                boards = ("M_A150", "M_A100", "M_A50")
                prims = [p for v in meshes.values() for p in v]
                meshes = {}
                bd = [p for p in prims if p.material in boards]
                ov = [p for p in prims if p.material not in boards]
                if bd:
                    meshes["Dressing_Boards"] = bd
                if ov:
                    meshes["Dressing_Gantry"] = ov
            self._glb_cache[path] = meshes
        return self._glb_cache[path]

    def venue_meshes(self) -> Iterable[tuple[Path, str, list[Prim]]]:
        for g in self.inp.venue:
            for name, prims in self._meshes(g).items():
                yield g, name, prims

    def _mask(self, spans: list[tuple[float, float]], margin: float) -> np.ndarray:
        m = np.zeros(self.road.n, bool)
        lap = self.road.lap
        for s0, s1 in spans:
            a, b = s0 - margin, s1 + margin
            if (b - a) >= lap:
                m[:] = True
                continue
            a %= lap
            b %= lap
            m |= (self.road.s >= a) & (self.road.s <= b) if a <= b else ((self.road.s >= a) | (self.road.s <= b))
        return m

    def resolve_anchor(self, anchor: Any) -> float | None:
        if self.resolver is None:
            return None
        try:
            return float(self.resolver.s(anchor))
        except Exception as exc:  # noqa: BLE001
            self.warnings.append(f"anchor {anchor!r} not resolved: {exc}")
            return None

    def resolve_range(self, rng: Any) -> tuple[float, float] | None:
        if self.resolver is None:
            return None
        try:
            s0, s1 = self.resolver.range(rng)
            return float(s0), float(s1)
        except Exception as exc:  # noqa: BLE001
            self.warnings.append(f"range {rng!r} not resolved: {exc}")
            return None

    def _declared_tunnels(self) -> list[tuple[float, float]]:
        spans = []
        ms = self.manifest.get("tunnelSpans")
        if isinstance(ms, list) and ms:
            for t in ms:
                try:
                    s0 = t.get("s0", t.get("s0M", t.get("from")))
                    s1 = t.get("s1", t.get("s1M", t.get("to")))
                    spans.append((float(s0), float(s1)))
                except Exception:  # noqa: BLE001
                    continue
            self.tunnel_source = "manifest.tunnelSpans"
            return spans
        tun = self.doc.get("tunnels") or {}
        if tun.get("mode") == "explicit":
            for sp in tun.get("spans", []) or []:
                r = self.resolve_range({"from": sp["from"], "to": sp["to"]})
                if r:
                    spans.append(r)
            self.tunnel_source = "overrides.tunnels.spans"
        else:
            self.tunnel_source = "none"
        return spans

    def _declared_overpasses(self) -> list[dict[str, Any]]:
        out = []
        mo = self.manifest.get("overpasses")
        if isinstance(mo, list) and mo:
            for o in mo:
                if not isinstance(o, dict) or o.get("confirmed", True) is False:
                    continue
                s = o.get("s", o.get("sM", o.get("s_m")))
                if s is None and o.get("station") is not None:
                    st = int(o["station"]) % self.road.n
                    s = float(self.road.s[st])
                clr = o.get("clearance_m", o.get("clearanceM", o.get("clearance")))
                out.append({"kind": o.get("kind"), "s_m": None if s is None else float(s),
                            "clearance_m": None if clr is None else float(clr),
                            "width_m": o.get("width_m", o.get("widthM", o.get("width"))),
                            "yaw_deg": o.get("yawDeg"), "track_yaw_deg": o.get("trackYawDeg"),
                            "label": o.get("label"), "source": "manifest"})
        br = self.doc.get("bridges") or {}
        if not out:
            for o in br.get("over_track", []) or []:
                s = self.resolve_anchor(o["at"]) if "at" in o else self.resolve_anchor({"ll": o["ll"]})
                out.append({"kind": o.get("kind"), "s_m": s, "clearance_m": o.get("clearance_m"),
                            "width_m": o.get("width_m"), "label": o.get("label"), "source": "overrides"})
        # track_on_bridge decks over the track itself (Suzuka's figure-of-eight): the manifest records the lower
        # branch (lowerS/lowerY) and the deck top; checked like a crossover, top-to-top at the lower station.
        for d in self.manifest.get("deckSpans") or []:
            if not isinstance(d, dict) or d.get("kind") != "track_on_bridge":
                continue
            if d.get("clearanceM") is None or d.get("lowerS") is None or d.get("lowerY") is None or d.get("deckY") is None:
                continue
            dy = float(d["deckY"]) - float(d["lowerY"])
            out.append({"kind": "crossover", "s_m": float(d["lowerS"]), "clearance_m": float(d["clearanceM"]),
                        "declared_top_to_top_m": round(dy, 2), "underside_m": round(dy - 1.2, 2), "width_m": None,
                        "label": "track_on_bridge", "source": "manifest.deckSpans"})
        # crossover (track over track): manifest deckSpans kind=crossover first, then the override
        for d in self.manifest.get("deckSpans") or []:
            if not isinstance(d, dict) or d.get("kind") != "crossover":
                continue
            try:
                r = (float(d.get("flatS0", d["s0"])), float(d.get("flatS1", d["s1"])))
            except Exception:  # noqa: BLE001
                continue
            clr = d.get("clearanceM", d.get("clearance_m"))
            out.append({"kind": "crossover", "s_m": None, "upper": r, "clearance_m": None if clr is None else float(clr),
                        "width_m": None, "label": "crossover", "source": "manifest.deckSpans"})
            return out
        cross = br.get("crossover")
        if isinstance(cross, dict) and cross.get("upper"):
            r = self.resolve_range(cross["upper"])
            if r:
                out.append({"kind": "crossover", "s_m": None, "upper": r, "clearance_m": cross.get("clearance_m"),
                            "width_m": None, "label": "crossover", "source": "overrides"})
        return out


# ---------------------------------------------------------------------------
# Corridor / overhead analysis
# ---------------------------------------------------------------------------

def _one_per_branch(I: np.ndarray, n: int, window: int = 4) -> np.ndarray:
    """Valid mask keeping only the NEAREST candidate of each branch (candidates come sorted by distance).

    The k nearest densified centreline points mostly lie on one branch within +-1.5 m along it. Only the nearest
    is the point's real projection; the others ignore the along-track offset, so on a 12 % grade their road
    height is off by up to ~0.2 m (false ground hits on Monaco's hairpins). Candidates within `window` stations
    of a nearer one are dropped; another branch (crossover, hairpin, parallel straight) is kept."""
    valid = I >= 0
    for k in range(1, I.shape[1]):
        for j in range(k):
            dd = np.abs(I[:, k] - I[:, j]) % n
            dup = valid[:, j] & (np.minimum(dd, n - dd) <= window)
            valid[:, k] &= ~dup
    return valid


def _prefilter(V: np.ndarray, T: np.ndarray, proj: Projector, reach: float) -> np.ndarray:
    a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
    cen = (a + b + c) / 3
    rad = np.maximum(np.maximum(np.linalg.norm((a - cen)[:, [0, 2]], axis=1), np.linalg.norm((b - cen)[:, [0, 2]], axis=1)),
                     np.linalg.norm((c - cen)[:, [0, 2]], axis=1))
    d, _ = proj.tree.query(cen[:, [0, 2]])
    return np.flatnonzero(d - rad <= reach)


def corridor_analysis(ctx: Ctx) -> dict[str, Any]:
    road, proj = ctx.road, ctx.proj
    hw_max = float(road.hw.max())
    reach = hw_max + ENVELOPE_MARGIN_M + 0.6
    film = ctx.inp.mode == "film"
    intr: dict[tuple[str, str], dict[str, Any]] = {}
    audit: dict[tuple[str, str], dict[str, Any]] = {}
    bore: set[tuple[str, str, int]] = set()
    over_rows = []   # (layer, cls, station, h)
    shell_rows = []  # (station) tunnel shell above the asphalt
    pit_hits: dict[tuple[str, str], set[int]] = {}
    pit_samples: set[int] = set()
    pit = ctx.pit
    pit_proj = Projector(pit[:, :3], closed=False) if pit is not None and len(pit) >= 3 else None
    pit_hw = 0.5 * float(overrides.get(ctx.doc, "pit.width_m", 10.4) or 10.4)
    mpit = ctx.manifest.get("pit")
    if isinstance(mpit, dict):
        for k in ("widthM", "width_m"):
            if mpit.get(k):
                pit_hw = 0.5 * float(mpit[k])
    pit_tunnel = _pit_tunnel_mask(ctx) if pit_proj is not None else None
    t0 = time.perf_counter()
    for src, name, prims in ctx.venue_meshes():
        cls = layer_class(name, ctx.protos)
        if cls == "prototype":
            continue
        # hidden meshes only feed the audit-compatible envelope (intrusion.py counted them)
        audit_only = name in ALWAYS_HIDDEN or (film and hidden_in_cinema(name, ctx.mesh_names, ctx.stem))
        road_skin = cls == "road" and not name.startswith(("Permanent_Track_Asphalt", "Permanent_TrackDecks", "Track_Asphalt"))
        if road_skin and (pit_tunnel is None or audit_only):
            continue
        V, T = merged(prims)
        if len(T) == 0:
            continue
        cand = [] if road_skin else _prefilter(V, T, proj, reach)
        pit_cand = np.zeros(0, np.int64)
        if pit_proj is not None and cls != "secondary" and (cls != "road" or pit_tunnel is not None) and not audit_only:
            pit_cand = _prefilter(V, T, pit_proj, pit_hw + PIT_MARGIN_M + 0.6)
        step = 1.0 if cls == "road" else SAMPLE_STEP_M
        key = (src.name, name)
        if len(cand):
            for P, own in sample_triangles(V, T[cand], step=step):
                own = cand[own]
                d, I, U = proj.query(P[:, [0, 2]], k=6, rmax=reach)
                valid = _one_per_branch(I, road.n)
                Ic = np.where(valid, I, 0)
                lat, hw, ry = road_local(road, Ic, U, np.broadcast_to(P[:, None, :], I.shape + (3,)))
                h = P[:, None, 1] - ry
                alat = np.abs(lat)
                if cls == "road":
                    ov = valid & (alat <= hw) & (h >= 2.0) & (h <= 60.0)
                    rows = np.argwhere(ov)
                    for qi, kk in rows[::3]:
                        over_rows.append((name, cls, int(Ic[qi, kk]), float(h[qi, kk])))
                    continue
                inband = (h >= BAND_LO_M) & (h <= BAND_HI_M)
                if audit_only:
                    inside = np.zeros_like(valid)
                elif cls == "obstruction":
                    inside = valid & (alat <= hw + ENVELOPE_MARGIN_M) & inband
                elif cls == "ground":
                    inside = valid & (h <= BAND_HI_M) & (((alat <= hw) & (h > GROUND_ON_ROAD_M)) |
                                                         ((alat > hw) & (alat <= hw + ENVELOPE_MARGIN_M) & (h > GROUND_MARGIN_M)))
                elif cls == "edge":
                    inside = valid & (alat < hw - 0.05) & inband
                elif cls == "secondary":
                    inside = valid & (alat < hw - 0.05) & (h > 0.05) & (h <= BAND_HI_M)
                elif cls == "overhead":
                    inside = valid & (alat <= hw + ENVELOPE_MARGIN_M) & inband & (h < ctx.req_clearance[Ic])
                else:  # tunnel
                    inside = valid & (alat <= hw + ENVELOPE_MARGIN_M) & inband & ~ctx.tunnel_mask_portal[Ic]
                hit_q = inside.any(1)
                if hit_q.any():
                    kk = np.argmax(inside, axis=1)
                    q = np.flatnonzero(hit_q)
                    st = Ic[q, kk[q]]
                    rec = intr.setdefault(key, {"tris": set(), "stations": set(), "class": cls, "hmin": 9e9, "hmax": -9e9})
                    rec["tris"].update(own[q].tolist())
                    rec["stations"].update(st.tolist())
                    hh = h[q, kk[q]]
                    rec["hmin"] = min(rec["hmin"], float(hh.min()))
                    rec["hmax"] = max(rec["hmax"], float(hh.max()))
                    in_bore = ctx.tunnel_mask[st]
                    if in_bore.any() and cls != "tunnel":
                        bore.update((src.name, name, int(t)) for t in own[q[in_bore]])
                # overhead structures over the asphalt
                if not audit_only:
                    ov = valid & (alat <= hw) & (h >= 2.0) & (h <= 60.0)
                    if ov.any():
                        rows = np.argwhere(ov)
                        # subsample to keep memory bounded; min clearance kept per station below
                        hh = h[rows[:, 0], rows[:, 1]]
                        st = Ic[rows[:, 0], rows[:, 1]]
                        order = np.lexsort((hh, st))
                        st, hh = st[order], hh[order]
                        first = np.r_[True, st[1:] != st[:-1]]
                        for s_, h_ in zip(st[first], hh[first]):
                            over_rows.append((name, cls, int(s_), float(h_)))
                        if cls == "tunnel":
                            shell_rows.extend(st[first].tolist())
                # audit envelope (intrusion.py compatible)
                if name not in AUDIT_ROADLIKE and not name.startswith("Shoulder_"):
                    ainside = valid & (alat <= hw + AUDIT_MARGIN_M) & (h > AUDIT_LO_M) & (h < AUDIT_HI_M)
                    aq = ainside.any(1)
                    if aq.any():
                        kk = np.argmax(ainside, axis=1)
                        q = np.flatnonzero(aq)
                        rec = audit.setdefault(key, {"tris": set(), "stations": set()})
                        rec["tris"].update(own[q].tolist())
                        rec["stations"].update(Ic[q, kk[q]].tolist())
        # pit corridor
        if len(pit_cand):
            for P, own in sample_triangles(V, T[pit_cand], step=SAMPLE_STEP_M):
                own = pit_cand[own]
                d, I, U = pit_proj.query(P[:, [0, 2]], k=4, rmax=pit_hw + PIT_MARGIN_M + 0.6)
                valid = I >= 0
                Ic = np.where(valid, I, 0)
                lat, py, lon = pit_local(pit[:, :3], Ic, U, np.broadcast_to(P[:, None, :], I.shape + (3,)), with_lon=True)
                valid &= np.abs(lon) <= 0.6   # beyond the open ends of the pit polyline is not pit lane
                h = P[:, None, 1] - py
                alat = np.abs(lat)
                inband = (h >= BAND_LO_M) & (h <= BAND_HI_M)
                if cls == "road":
                    # Road skins include the vertical skirts of the shoulder.
                    # At a crossing they must stop above the pit bore.
                    inside = (valid & pit_tunnel[Ic] & (alat < pit_hw - 0.05) &
                              (h > GROUND_ON_ROAD_M) & (h < PIT_BORE_CLEARANCE_M))
                elif cls == "obstruction" or cls == "overhead":
                    inside = valid & (alat <= pit_hw + PIT_MARGIN_M) & inband
                    if cls == "overhead":
                        inside &= h < DEFAULT_OVERHEAD_CLEARANCE_M
                elif cls == "ground":
                    inside = valid & (h <= BAND_HI_M) & (((alat <= pit_hw) & (h > GROUND_ON_ROAD_M)) |
                                                         ((alat > pit_hw) & (alat <= pit_hw + PIT_MARGIN_M) & (h > GROUND_MARGIN_M)))
                    if pit_tunnel is not None:
                        inside &= ~pit_tunnel[Ic] | (h < PIT_BORE_CLEARANCE_M)
                elif cls == "edge":
                    inside = valid & (alat < pit_hw - 0.05) & inband
                elif cls == "tunnel":
                    inside = valid & (alat <= pit_hw + PIT_MARGIN_M) & inband
                    if pit_tunnel is not None:
                        inside &= ~pit_tunnel[Ic] | ((alat < pit_hw - 0.05) & (h < PIT_BORE_CLEARANCE_M))
                    inside &= ~ctx.tunnel_mask_portal[ctx.proj.nearest(P[:, [0, 2]])[1]][:, None]
                else:
                    continue
                hit_q = inside.any(1)
                if hit_q.any():
                    pit_hits.setdefault(key, set()).update(own[hit_q].tolist())
                    kk = np.argmax(inside, axis=1)
                    q = np.flatnonzero(hit_q)
                    pit_samples.update(Ic[q, kk[q]].tolist())
    n = road.n

    def spans(st: Iterable[int], gap: int = 3) -> list[list[int]]:
        s = sorted(set(st))
        out: list[list[int]] = []
        for x in s:
            if out and x - out[-1][1] <= gap:
                out[-1][1] = x
            else:
                out.append([x, x])
        if len(out) > 1 and out[0][0] == 0 and out[-1][1] == n - 1:
            out[0][0] = out[-1][0]
            out.pop()
        return out

    by_layer = {}
    all_st: set[int] = set()
    total = 0
    for (src, name), rec in sorted(intr.items(), key=lambda kv: -len(kv[1]["tris"])):
        total += len(rec["tris"])
        all_st |= rec["stations"]
        by_layer[f"{src}:{name}"] = {"class": rec["class"], "tris": len(rec["tris"]), "stations": len(rec["stations"]),
                                     "h_range_m": [round(rec["hmin"], 2), round(rec["hmax"], 2)],
                                     "spans": spans(rec["stations"])[:40]}
    audit_total = sum(len(r["tris"]) for r in audit.values())
    audit_layers = {f"{s}:{nm}": {"tris": len(r["tris"]), "stations": len(r["stations"]),
                                  "spans": spans(r["stations"])[:30]} for (s, nm), r in sorted(audit.items(), key=lambda kv: -len(kv[1]["tris"]))}
    pit_total = sum(len(v) for v in pit_hits.values())
    pit_spans = []
    if pit is not None and pit_samples:
        along = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(pit[:, [0, 2]], axis=0), axis=1))]
        for a, b in spans(pit_samples, gap=2):
            pit_spans.append({"samples": [int(a), int(b)], "along_m": [round(float(along[a]), 1), round(float(along[b]), 1)],
                              "pit_length_m": round(float(along[-1]), 1)})
    return {
        "corridor_intrusion_tris": total,
        "corridor_intrusion_by_layer": by_layer,
        "corridor_intrusion_spans": [[a, b, round(float(road.s[a]), 1), round(float(road.s[b]), 1)] for a, b in spans(all_st)],
        "tunnel_bore_intrusion_tris": len(bore),
        "corridor_intrusion_audit_envelope": {"tris": audit_total, "by_layer": audit_layers,
                                              "envelope": f"|lat| <= hw + {AUDIT_MARGIN_M}, {AUDIT_LO_M} < h < {AUDIT_HI_M}"},
        "pit_intrusion_tris": pit_total if pit_proj is not None else None,
        "pit_intrusion_by_layer": {f"{s}:{nm}": len(v) for (s, nm), v in sorted(pit_hits.items(), key=lambda kv: -len(kv[1]))},
        "pit_intrusion_spans": pit_spans[:30],
        "pit_half_width_m": round(pit_hw, 2),
        "_over_rows": over_rows,
        "_shell_rows": shell_rows,
        "_seconds": round(time.perf_counter() - t0, 1),
    }


def _pit_tunnel_mask(ctx: Ctx) -> np.ndarray | None:
    pit = ctx.pit
    tl = overrides.get(ctx.doc, "pit.tunnels", []) or []
    if pit is None or not tl or ctx.frame is None:
        return None
    m = np.zeros(len(pit), bool)
    tree = cKDTree(pit[:, [0, 2]])
    for t in tl:
        try:
            ax, az = ctx.frame.lonlat_to_xz(*t["from_ll"])
            bx, bz = ctx.frame.lonlat_to_xz(*t["to_ll"])
        except Exception:  # noqa: BLE001
            continue
        ia = int(tree.query([float(ax), float(az)])[1])
        ib = int(tree.query([float(bx), float(bz)])[1])
        a, b = sorted((ia, ib))
        m[max(0, a - 5):b + 6] = True
    return m


def overhead_structures(ctx: Ctx, rows: list[tuple[str, str, int, float]]) -> list[dict[str, Any]]:
    n = ctx.road.n
    groups: dict[str, dict[int, tuple[float, set[str]]]] = {}
    for name, cls, st, h in rows:
        kind = overhead_kind(name, cls)
        g = groups.setdefault(kind, {})
        cur = g.get(st)
        if cur is None or h < cur[0]:
            g[st] = (h, (cur[1] if cur else set()) | {name})
        else:
            cur[1].add(name)
    out = []
    for kind, per in groups.items():
        sts = sorted(per)
        runs: list[list[int]] = []
        for s in sts:
            if runs and s - runs[-1][-1] <= 3:
                runs[-1].append(s)
            else:
                runs.append([s])
        if len(runs) > 1 and runs[0][0] == 0 and runs[-1][-1] == n - 1:
            runs[0] = runs[-1] + runs[0]
            runs.pop()
        for r in runs:
            hs = [per[s][0] for s in r]
            k = int(np.argmin(hs))
            layers = set().union(*(per[s][1] for s in r))
            out.append({"kind": kind, "station": int(r[k]), "s_m": round(float(ctx.road.s[r[k]]), 1),
                        "clearance_m": round(float(hs[k]), 2), "stations": [int(r[0]), int(r[-1])],
                        "length_m": round(float(len(r) * ctx.road.lap / n), 1), "layers": sorted(layers)})
    out.sort(key=lambda o: (o["s_m"], o["kind"]))
    return out


# ---------------------------------------------------------------------------
# Other metrics
# ---------------------------------------------------------------------------

def terrain_holes(ctx: Ctx, V: np.ndarray, T: np.ndarray) -> dict[str, Any]:
    n_v = len(V)
    gn = int(round(math.sqrt(n_v)))
    road = ctx.road
    res: dict[str, Any] = {"terrain_holes_50m": None}
    if gn * gn != n_v or gn < 3:
        # irregular mesh: count interior boundary edges within 50 m instead
        e = np.sort(np.vstack([T[:, [0, 1]], T[:, [1, 2]], T[:, [2, 0]]]), axis=1)
        uniq, cnt = np.unique(e, axis=0, return_counts=True)
        b = uniq[cnt == 1]
        mid = (V[b[:, 0]] + V[b[:, 1]]) * 0.5
        bb = (mid[:, 0] > V[:, 0].min() + 1) & (mid[:, 0] < V[:, 0].max() - 1) & (mid[:, 2] > V[:, 2].min() + 1) & (mid[:, 2] < V[:, 2].max() - 1)
        d, i, _ = ctx.proj.nearest(mid[:, [0, 2]])
        near = bb & (d <= 50.0) & ~ctx.tunnel_mask_portal[i]
        res.update(terrain_holes_50m=int(near.sum()), terrain_holes_method="boundary_edges")
        return res
    X = V[:, 0].reshape(gn, gn)
    Z = V[:, 2].reshape(gn, gn)
    present = np.zeros((gn, gn), bool)
    present.ravel()[np.unique(T.min(1))] = True
    miss = ~present[:-1, :-1]
    qx = 0.25 * (X[:-1, :-1] + X[:-1, 1:] + X[1:, :-1] + X[1:, 1:])
    qz = 0.25 * (Z[:-1, :-1] + Z[:-1, 1:] + Z[1:, :-1] + Z[1:, 1:])
    mx, mz = qx[miss], qz[miss]
    cell = float(max(abs(X[0, 1] - X[0, 0]), abs(Z[1, 0] - Z[0, 0]), abs(X[1, 0] - X[0, 0]), abs(Z[0, 1] - Z[0, 0])))
    res.update(terrain_grid=gn, terrain_cell_m=round(cell, 3), terrain_holes_total=int(miss.sum()))
    if not len(mx):
        res.update(terrain_holes_50m=0, terrain_hole_spans=[], terrain_holes_tunnel_cut=0)
        return res
    d, i, _ = ctx.proj.nearest(np.c_[mx, mz])
    near = d <= 50.0
    # declared tunnel cut: within shell half width + 3 m of a declared tunnel station (incl. portal margin)
    cut = np.zeros(len(mx), bool)
    if ctx.tunnel_mask_portal.any():
        tun_st = np.flatnonzero(ctx.tunnel_mask_portal)
        shw = []
        for sp in (overrides.get(ctx.doc, "tunnels.spans", []) or []) + list(ctx.manifest.get("tunnelSpans") or []):
            v = sp.get("shell_half_width_m", sp.get("shellHalfWidthM")) if isinstance(sp, dict) else None
            if v:
                shw.append(float(v))
        allow = (max(shw) if shw else float(ctx.road.hw[tun_st].max()) + 1.5) + 3.0 + 0.75 * cell
        dt, _ = cKDTree(ctx.road.C[tun_st][:, [0, 2]]).query(np.c_[mx, mz])
        cut = dt <= allow
    holes = near & ~cut
    st = np.sort(np.unique(i[holes]))
    spans: list[list[int]] = []
    for s in st:
        if spans and s - spans[-1][1] <= 4:
            spans[-1][1] = int(s)
        else:
            spans.append([int(s), int(s)])
    res.update(terrain_holes_50m=int(holes.sum()), terrain_holes_tunnel_cut=int((near & cut).sum()),
               terrain_hole_spans=spans[:40], terrain_holes_method="grid")
    return res


def lap_metrics(ctx: Ctx) -> dict[str, Any]:
    road = ctx.road
    fia = ctx.manifest.get("fiaLengthMeters")
    if not fia:
        row = overrides.track_row(ctx.cid) or {}
        try:
            fia = float(row.get("fia_m") or 0) or None
        except ValueError:
            fia = None
    y = road.C[:, 1]
    seg = np.linalg.norm(np.roll(road.C[:, [0, 2]], -1, axis=0) - road.C[:, [0, 2]], axis=1)
    g2 = (np.roll(y, -1) - y) / np.maximum(seg, 0.3) * 100.0
    sm = np.concatenate([[0.0], np.cumsum(seg[:-1])])
    L = float(seg.sum())
    yp = lambda q: np.interp(q % L, np.r_[sm, L], np.r_[y, y[0]])  # noqa: E731
    g10 = (yp(sm + 5.0) - yp(sm - 5.0)) / 10.0 * 100.0
    x, z = road.C[:, 0], road.C[:, 2]
    area = 0.5 * float(np.sum(x * np.roll(z, -1) - np.roll(x, -1) * z))
    out = {
        "station_count": road.n,
        "lap_midline_m": round(road.lap_midline, 1),
        "lap_manifest_m": ctx.manifest.get("lapLengthMeters"),
        "fia_length_m": fia,
        "lap_delta_pct": round((road.lap_midline - fia) / fia * 100.0, 3) if fia else None,
        "lap_delta_manifest_pct": round((float(ctx.manifest["lapLengthMeters"]) - fia) / fia * 100.0, 3) if fia and ctx.manifest.get("lapLengthMeters") else None,
        "direction": "cw" if area > 0 else "ccw",
        "elevation_span_m": round(float(np.ptp(y)), 2),
        "max_grade_pct_2m": round(float(np.abs(g2).max()), 2),
        "max_grade_pct_10m": round(float(np.abs(g10).max()), 2),
        "max_grade_station": int(np.argmax(np.abs(g10))),
    }
    spans = []
    for k, sp in enumerate(overrides.get(ctx.doc, "tunnels.spans", []) or []):
        if sp.get("max_grade_pct") is None or k >= len(ctx.declared_tunnels):
            continue
        m = ctx._mask([ctx.declared_tunnels[k]], 0.0)
        spans.append({"name": sp.get("name"), "limit_pct": sp["max_grade_pct"],
                      "max_grade_pct_10m": round(float(np.abs(g10[m]).max()), 2) if m.any() else None})
    out["tunnel_grade"] = spans
    return out


def _ref_features(path: Path | None) -> dict[str, list[dict]]:
    if path is None or not Path(path).is_file():
        return {}
    g = json.loads(Path(path).read_text())
    out: dict[str, list[dict]] = {}
    for f in g.get("features", []):
        role = (f.get("properties") or {}).get("role", "centerline")
        out.setdefault(role, []).append(f.get("geometry") or {})
    return out


def _lines_xz(geoms: list[dict], frame: _Frame) -> list[np.ndarray]:
    lines = []
    for gm in geoms:
        t = gm.get("type")
        cs = gm.get("coordinates")
        if t == "LineString":
            parts = [cs]
        elif t in ("MultiLineString", "Polygon"):
            parts = cs
        elif t == "Point":
            parts = [[cs]]
        elif t == "MultiPoint":
            parts = [cs]
        else:
            continue
        for p in parts:
            a = np.asarray(p, dtype=np.float64)[:, :2]
            x, z = frame.lonlat_to_xz(a[:, 0], a[:, 1])
            lines.append(np.c_[x, z])
    return lines


def _densify(line: np.ndarray, step: float = 0.5) -> np.ndarray:
    if len(line) < 2:
        return line
    out = []
    for a, b in zip(line[:-1], line[1:]):
        k = max(1, int(np.ceil(np.linalg.norm(b - a) / step)))
        out.append(a + (b - a) * (np.arange(k) / k)[:, None])
    out.append(line[-1:])
    return np.vstack(out)


def ref_metrics(ctx: Ctx) -> dict[str, Any]:
    res: dict[str, Any] = {"centerline_ref": None, "centerline_dev_mean_m": None, "centerline_dev_p95_m": None,
                           "centerline_dev_max_m": None, "start_line_dev_m": None, "start_line_ref": None,
                           "pit_ref_length_m": None}
    if ctx.frame is None:
        return res
    feats = _ref_features(ctx.inp.ref)
    C = ctx.road.C[:, [0, 2]]
    if feats.get("centerline"):
        pts = np.vstack([_densify(ln) for ln in _lines_xz(feats["centerline"], ctx.frame)])
        d, _ = cKDTree(pts).query(C)
        back, _ = ctx.proj.tree.query(pts)
        res.update(centerline_ref=str(ctx.inp.ref), centerline_dev_mean_m=round(float(d.mean()), 2),
                   centerline_dev_p95_m=round(float(np.percentile(d, 95)), 2), centerline_dev_max_m=round(float(d.max()), 2),
                   centerline_dev_max_station=int(np.argmax(d)), centerline_ref_to_model_max_m=round(float(back.max()), 2))
    target = None
    if feats.get("control_line"):
        lines = _lines_xz(feats["control_line"], ctx.frame)
        target = np.vstack([_densify(ln, 0.1) for ln in lines])
        res["start_line_ref"] = "ref.control_line"
    elif overrides.get(ctx.doc, "start_line.ll"):
        ll = overrides.get(ctx.doc, "start_line.ll")
        x, z = ctx.frame.lonlat_to_xz(ll[0], ll[1])
        target = np.array([[float(x), float(z)]])
        res["start_line_ref"] = "overrides.start_line"
    if target is not None:
        d0 = float(cKDTree(target).query(C[0])[0])
        dd, ii, uu = ctx.proj.nearest(target)
        k = int(np.argmin(dd))
        s_ref = float(ctx.road.s[ii[k]] + uu[k] * (ctx.road.s[(ii[k] + 1) % ctx.road.n] - ctx.road.s[ii[k]] if ii[k] + 1 < ctx.road.n else ctx.road.lap - ctx.road.s[ii[k]]))
        along = min(s_ref, ctx.road.lap - s_ref)
        res.update(start_line_dev_m=round(d0, 2), start_line_along_m=round(along, 2))
    if feats.get("pit"):
        ls = _lines_xz(feats["pit"], ctx.frame)
        res["pit_ref_length_m"] = round(float(sum(np.linalg.norm(np.diff(l, axis=0), axis=1).sum() for l in ls)), 1)
    return res


def grid_slots(ctx: Ctx) -> dict[str, Any]:
    prims = []
    for src, name, pr in ctx.venue_meshes():
        if name == "Permanent_Track_StartGrid":
            # A stripe across the boundary of a resurfaced section consists of
            # disconnected pieces 12 mm apart vertically. Use the per-stroke
            # index ranges to measure the emitted geometry in plan. This keeps a
            # short fragment of a timing stripe from becoming an extra car.
            with src.open("rb") as f:
                size = struct.unpack_from("<I", f.read(20), 12)[0]
                doc = json.loads(f.read(size))
            mesh = next(m for m in doc["meshes"] if m.get("name") == name)
            ranges = mesh.get("extras", {}).get("stintGrid", {}).get("triangleRanges")
            if ranges:
                vertices, indices = merged(pr)
                bars = []
                cursor = 0
                for begin, count in ranges:
                    if begin != cursor or count < 1 or begin + count > len(indices):
                        raise ValueError("Invalid start grid triangle range")
                    pts = vertices[indices[begin:begin+count].reshape(-1)][:, [0, 2]]
                    cursor += count
                    diameter = np.linalg.norm(np.ptp(pts, axis=0))
                    if diameter < 5.0:
                        bars.append((diameter, .5 * (pts.max(0) + pts.min(0))))
                if cursor != len(indices) or len(bars) % 3:
                    raise ValueError("Incomplete start grid geometry")
                slots = 0
                for i in range(0, len(bars), 3):
                    (wf, front), (wl, left), (wr, right) = bars[i:i+3]
                    if (2.0 < wf < 3.0 and 4.0 < wl < 4.6 and 4.0 < wr < 4.6
                            and 1.9 < np.linalg.norm(left-right) < 2.3
                            and 1.9 < np.linalg.norm(front - .5*(left+right)) < 2.3):
                        slots += 1
                return {"grid_slots": slots, "grid_components": len(ranges)}
            prims.extend(pr)
    if not prims:
        return {"grid_slots": None}
    V, T = merged(prims)
    key = np.round(V * 1000).astype(np.int64)
    _, inv = np.unique(key, axis=0, return_inverse=True)
    inv = inv.ravel()
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    e = np.vstack([inv[T[:, [0, 1]]], inv[T[:, [1, 2]]]])
    nv = int(inv.max()) + 1
    ncomp, lab = connected_components(coo_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), shape=(nv, nv)), directed=False)
    P = np.zeros((nv, 3))
    P[inv] = V
    comps = []
    for c in range(ncomp):
        pts = P[lab == c]
        ext = np.ptp(pts[:, [0, 2]], axis=0)
        if max(ext) > 5.0:   # start/finish line strip spans the track
            continue
        comps.append(pts.mean(0))
    if not comps:
        return {"grid_slots": 0, "grid_components": int(ncomp)}
    comps = np.array(comps)
    tree = cKDTree(comps[:, [0, 2]])
    pairs = tree.query_pairs(3.0, output_type="ndarray")
    nc = len(comps)
    if len(pairs):
        nslots, _ = connected_components(coo_matrix((np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])), shape=(nc, nc)), directed=False)
    else:
        nslots = nc
    return {"grid_slots": int(nslots), "grid_components": int(ncomp)}


def pit_metrics(ctx: Ctx) -> dict[str, Any]:
    pit = ctx.pit
    res: dict[str, Any] = {"pit_side": None, "pit_length_m": None, "pit_declared_side": overrides.get(ctx.doc, "pit.side")}
    mp = ctx.manifest.get("pit")
    if isinstance(mp, dict):
        res["pit_manifest_side"] = mp.get("side")
    if pit is None or len(pit) < 3:
        return res
    P = pit[:, :3]
    res["pit_length_m"] = round(float(np.linalg.norm(np.diff(P[:, [0, 2]], axis=0), axis=1).sum()), 1)
    res["pit_samples"] = int(len(P))
    d, i, u = ctx.proj.nearest(P[:, [0, 2]])
    lat, hw, road_y = road_local(ctx.road, i, u, P)
    # A declared cover may legitimately hide the pit from terrain probes.
    # Test the two actual driving surfaces independently at undercrossings.
    covered = _pit_tunnel_mask(ctx)
    if covered is not None:
        crossing = covered & (np.abs(lat) <= hw)
        if crossing.any():
            res["pit_tunnel_separation_m"] = round(float((road_y - P[:, 1])[crossing].min()), 3)
    beside = np.abs(lat) > hw + 0.5
    use = lat[beside] if beside.sum() >= 3 else lat
    side = float(np.median(np.sign(use)))
    res["pit_side"] = "right" if side > 0 else ("left" if side < 0 else None)
    res["pit_side_fraction"] = round(float((np.sign(use) == np.sign(side)).mean()), 3) if side else None
    res["pit_entry_station"] = int(i[0])
    res["pit_exit_station"] = int(i[-1])
    return res


def barrier_coverage(ctx: Ctx) -> dict[str, Any]:
    road = ctx.road
    n = road.n
    samples_b, samples_f = [], []
    for src, name, prims in ctx.venue_meshes():
        cls = layer_class(name, ctx.protos)
        if cls != "edge":
            continue
        V, T = merged(prims)
        if not len(T):
            continue
        tgt = samples_b if any(t in name for t in BARRIER_TOKENS) else (samples_f if "Fence" in name else None)
        if tgt is None:
            continue
        for P, _ in sample_triangles(V, T, step=0.5, max_k=600):
            tgt.append(P[:, [0, 2]])
    res: dict[str, Any] = {}
    off_l = float(overrides.get(ctx.doc, "barriers.offset_left_m", 7.0) or 7.0)
    off_r = float(overrides.get(ctx.doc, "barriers.offset_right_m", 7.0) or 7.0)
    seg_off = [float(sg.get("offset_m") or 0) for sg in (overrides.get(ctx.doc, "barriers.segments", []) or [])]
    reach = max([off_l, off_r] + seg_off) + 6.0
    reach = max(reach, 12.0)
    open_l, open_r = _openings(ctx)
    res["barrier_openings_left"] = int(open_l.sum())
    res["barrier_openings_right"] = int(open_r.sum())
    res["barrier_probe_reach_m"] = reach
    for label, sams in (("barrier", samples_b), ("fence", samples_f)):
        if not sams:
            res[f"{label}_coverage_left"] = 0.0 if label == "barrier" else None
            res[f"{label}_coverage_right"] = 0.0 if label == "barrier" else None
            continue
        tree = cKDTree(np.vstack(sams))
        ds = np.arange(0.25, reach + 0.01, 0.5)
        for side, E, openm in (("left", road.L, open_l), ("right", road.R, open_r)):
            sign = -1.0 if side == "left" else 1.0
            pts = E[:, None, [0, 2]] + road.right[:, None, [0, 2]] * (sign * ds)[None, :, None]
            d, _ = tree.query(pts.reshape(-1, 2), distance_upper_bound=0.6)
            cov = np.isfinite(d).reshape(n, -1).any(1)
            denom = (~openm).sum()
            res[f"{label}_coverage_{side}"] = round(float((cov & ~openm).sum() / max(1, denom)), 4)
            gaps = []
            idx = np.flatnonzero(~cov & ~openm)
            if len(idx):
                grp = np.split(idx, np.flatnonzero(np.diff(idx) > 1) + 1)
                gaps = sorted(([int(g[0]), int(g[-1]), round(float(len(g) * road.lap / n), 1)] for g in grp), key=lambda g: -g[2])
            res[f"{label}_gaps_{side}"] = gaps[:12]
    return res


def _openings(ctx: Ctx) -> tuple[np.ndarray, np.ndarray]:
    road = ctx.road
    n = road.n
    ol = np.zeros(n, bool)
    orr = np.zeros(n, bool)
    # declared tunnels: shell walls are the barrier
    ol |= ctx.tunnel_mask_portal
    orr |= ctx.tunnel_mask_portal
    # barriers.gaps
    for g in overrides.get(ctx.doc, "barriers.gaps", []) or []:
        r = ctx.resolve_range(g)
        if r is None:
            continue
        m = ctx._mask([r], 0.0)
        sd = g.get("side", "both")
        if sd in ("left", "both"):
            ol |= m
        if sd in ("right", "both"):
            orr |= m
    # escape openings (polygon_ll / local_box)
    try:
        import shapely.geometry as sg
        polys = []
        for e in overrides.get(ctx.doc, "escape_openings", []) or []:
            if e.get("local_box"):
                x0, z0, x1, z1 = e["local_box"]
                polys.append((sg.box(min(x0, x1), min(z0, z1), max(x0, x1), max(z0, z1)), e.get("side", "both")))
            elif e.get("polygon_ll") and ctx.frame is not None:
                a = np.asarray(e["polygon_ll"], dtype=np.float64)
                x, z = ctx.frame.lonlat_to_xz(a[:, 0], a[:, 1])
                polys.append((sg.Polygon(np.c_[x, z]), e.get("side", "both")))
        if polys:
            import shapely
            for side, E, arr in (("left", road.L, ol), ("right", road.R, orr)):
                sign = -1.0 if side == "left" else 1.0
                probe = E[:, [0, 2]] + road.right[:, [0, 2]] * sign * 2.0
                pts = shapely.points(probe)
                for poly, sd in polys:
                    if sd not in (side, "both"):
                        continue
                    arr |= shapely.contains(poly.buffer(2.0), pts)
    except Exception as exc:  # noqa: BLE001
        ctx.warnings.append(f"escape openings not evaluated: {exc}")
    # pit merges (pit side, +/- 40 m around entry and exit)
    if ctx.pit is not None and len(ctx.pit) >= 3:
        pm = pit_metrics(ctx)
        side = pm.get("pit_side")
        for st in (pm.get("pit_entry_station"), pm.get("pit_exit_station")):
            if st is None:
                continue
            s = float(road.s[st])
            m = ctx._mask([(s - 40.0, s + 40.0)], 0.0)
            (ol if side == "left" else orr).__ior__(m)
    # manifest barrierOpenings [{side, s0, s1}] when the builder publishes them
    for o in ctx.manifest.get("barrierOpenings", []) or []:
        try:
            m = ctx._mask([(float(o["s0"]), float(o["s1"]))], 0.0)
        except Exception:  # noqa: BLE001
            continue
        sd = o.get("side", "both")
        if sd in ("left", "both"):
            ol |= m
        if sd in ("right", "both"):
            orr |= m
    return ol, orr


def _ground_surfaces(ctx: Ctx, film: bool, extra: dict[str, list[Prim]] | None = None) -> tuple[TriSampler | None, TriSampler | None, str]:
    """(terrain sampler, terrain+road sampler, terrain mesh name)."""
    terr_name = None
    terr: list[Prim] = []
    road_prims: list[Prim] = []
    meshes: dict[str, list[Prim]] = {}
    for _, name, prims in ctx.venue_meshes():
        meshes.setdefault(name, []).extend(prims)
    for k, v in (extra or {}).items():
        meshes.setdefault(k, []).extend(v)
    land = f"Land_{ctx.stem}"
    if film and land in meshes:
        terr_name = land
    elif "Permanent_Terrain_Ground" in meshes:
        terr_name = "Permanent_Terrain_Ground"
    elif land in meshes:
        terr_name = land
    if terr_name:
        terr = meshes[terr_name]
    for name, prims in meshes.items():
        if name.startswith(("Permanent_Track_Asphalt", "Permanent_Track_PitLane", "Permanent_Track_Kerbs",
                            "Permanent_Track_EscapeLanes", "Permanent_Runoff_", "Permanent_TrackDecks", "Shoulder_")) or \
                (name == "Permanent_Track_Aprons" and not (film and f"Shoulder_{ctx.stem}" in meshes)):
            road_prims.extend(prims)
    ts = TriSampler(*merged(terr)) if terr else None
    allp = terr + road_prims
    rs = TriSampler(*merged(allp)) if allp else None
    return ts, rs, terr_name or ""


def escape_lane_metrics(ctx: Ctx) -> dict[str, Any]:
    """Catch a bypass snapping to the higher of two roads beyond the race corridor."""
    spikes = 0
    for _, name, prims in ctx.venue_meshes():
        if name != "Permanent_Track_EscapeLanes":
            continue
        vertices, faces = merged(prims)
        triangles = vertices[faces]
        edges = triangles - np.roll(triangles, 1, axis=1)
        run = np.linalg.norm(edges[:, :, ::2], axis=2)
        # Allow a 50% grade and 25 cm of survey noise on short, clipped edges.
        jumps = np.abs(edges[:, :, 1]) > .5 * run + .25
        spikes += int(np.count_nonzero(jumps.any(axis=1)))
    return {"escape_lane_spikes": spikes}


def instance_metrics(ctx: Ctx) -> dict[str, Any]:
    film = ctx.inp.mode == "film"
    res: dict[str, Any] = {"instance_dy_p99_m": None}
    extra = None
    if not film and ctx.inp.ground and Path(ctx.inp.ground).is_file():
        extra = None  # Instances.json sit on the venue terrain in base mode
    ts, rs, tname = _ground_surfaces(ctx, film, extra)
    res["instance_ground_mesh"] = tname
    if rs is None:
        return res
    if ctx.inp.instances and ctx.inp.instances.is_file():
        data = json.loads(ctx.inp.instances.read_text())
        rows, keys = [], []
        for k, v in data.items():
            for r in v:
                rows.append(r[:3])
                keys.append(k)
        if rows:
            P = np.asarray(rows, dtype=np.float64)
            g = rs.sample(P[:, 0], P[:, 2], ref_y=P[:, 1], mode="closest")
            ok = np.isfinite(g)
            dy = np.abs(P[ok, 1] - g[ok])
            res.update(instance_source=str(ctx.inp.instances), instance_count=int(len(P)), instance_supported=int(ok.sum()))
            if len(dy):
                res.update(instance_dy_p99_m=round(float(np.percentile(dy, 99)), 3),
                           instance_dy_p50_m=round(float(np.percentile(dy, 50)), 3),
                           instance_dy_max_m=round(float(dy.max()), 3))
                keys_a = np.asarray(keys)[ok]
                res["instance_dy_p99_by_key"] = {k: round(float(np.percentile(dy[keys_a == k], 99)), 3) for k in sorted(set(keys_a.tolist()))}
            # instances inside the road envelope
            d, i, u = ctx.proj.nearest(P[:, [0, 2]])
            lat, hw, ry = road_local(ctx.road, i, u, P)
            h = P[:, 1] - ry
            inside = (np.abs(lat) <= hw + ENVELOPE_MARGIN_M) & (h >= BAND_LO_M - 1.0) & (h <= BAND_HI_M)
            res["corridor_intrusion_instances"] = int(inside.sum())
            res["instances_within_hw_plus_3m"] = int((np.abs(lat) <= hw + 3.0).sum())
    # StintLand (SL01) rows
    land_p = ctx.inp.stintland
    if land_p and Path(land_p).is_file():
        data = Path(land_p).read_bytes()
        rows = []
        if data[:4] == b"SL01":
            off = 4
            while off + 20 <= len(data):
                _, cnt = struct.unpack_from("<16sI", data, off)
                off += 20
                rows.append(np.frombuffer(data, "<f4", cnt * 8, off).reshape(-1, 8)[:, :3].astype(np.float64))
                off += 32 * cnt
        if rows:
            P = np.vstack(rows)
            if len(P) > 200_000:
                P = P[np.random.default_rng(7).choice(len(P), 200_000, replace=False)]
            sam = rs
            if not film and ctx.inp.ground and Path(ctx.inp.ground).is_file():
                gm = read_glb(ctx.inp.ground, want=lambda nm: nm in (f"Land_{ctx.stem}", f"Shoulder_{ctx.stem}"))
                allp = [p for v in gm.values() for p in v]
                if allp:
                    sam = TriSampler(*merged(allp))
            g = sam.sample(P[:, 0], P[:, 2], ref_y=P[:, 1], mode="closest")
            ok = np.isfinite(g)
            if ok.any():
                dy = np.abs(P[ok, 1] - g[ok])
                res.update(instance_dy_stintland_p99_m=round(float(np.percentile(dy, 99)), 3), stintland_source=str(land_p),
                           stintland_supported=int(ok.sum()), stintland_count=int(len(P)))
    return res


def water_metrics(ctx: Ctx) -> dict[str, Any]:
    prims = []
    for _, name, pr in ctx.venue_meshes():
        if name == "Permanent_Water":
            prims.extend(pr)
    if not prims:
        return {"water_levels_per_body": None, "water_bodies": 0}
    V, T = merged(prims)
    a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
    nrm = np.cross(b - a, c - a)
    ln = np.linalg.norm(nrm, axis=1)
    flat = (ln > 1e-9) & (np.abs(nrm[:, 1]) / np.maximum(ln, 1e-12) > 0.9)
    T = T[flat]
    if not len(T):
        return {"water_levels_per_body": None, "water_bodies": 0}
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    import shapely
    key = np.round(V * 1000).astype(np.int64)
    _, inv = np.unique(key, axis=0, return_inverse=True)
    inv = inv.ravel()
    e = np.vstack([inv[T[:, [0, 1]]], inv[T[:, [1, 2]]]])
    nv = int(inv.max()) + 1
    ncomp, lab = connected_components(coo_matrix((np.ones(len(e)), (e[:, 0], e[:, 1])), shape=(nv, nv)), directed=False)
    tri_comp = lab[inv[T[:, 0]]]
    polys, ys = [], []
    for cidx in range(ncomp):
        sel = T[tri_comp == cidx]
        if not len(sel):
            continue
        tris = shapely.polygons(V[sel][:, :, [0, 2]])
        poly = shapely.union_all(shapely.make_valid(tris)).buffer(0.05)
        polys.append(poly)
        ys.append(V[np.unique(sel)][:, 1])
    m = len(polys)
    tree = shapely.STRtree(polys)
    pi, pj = tree.query(polys, predicate="intersects")
    keep = pi != pj
    if keep.any():
        nb, lab2 = connected_components(coo_matrix((np.ones(int(keep.sum())), (pi[keep], pj[keep])), shape=(m, m)), directed=False)
    else:
        nb, lab2 = m, np.arange(m)
    levels = []
    for bidx in range(nb):
        yy = np.sort(np.concatenate([ys[k] for k in np.flatnonzero(lab2 == bidx)]))
        cl = 1 + int((np.diff(yy) > 0.03).sum())
        levels.append({"levels": cl, "y_min": round(float(yy[0]), 3), "y_max": round(float(yy[-1]), 3),
                       "area_m2": round(float(sum(polys[k].area for k in np.flatnonzero(lab2 == bidx))), 0)})
    levels.sort(key=lambda d: -d["area_m2"])
    return {"water_levels_per_body": int(max(lv["levels"] for lv in levels)), "water_bodies": int(nb), "water_body_levels": levels[:20]}


def shoulder_metrics(ctx: Ctx) -> dict[str, Any]:
    film = ctx.inp.mode == "film"
    res: dict[str, Any] = {"shoulder_gap_p95_m": None, "shoulder_gap_max_m": None}
    sh_name, land_name = f"Shoulder_{ctx.stem}", f"Land_{ctx.stem}"
    if film:
        meshes = {}
        for _, name, pr in ctx.venue_meshes():
            if name in (sh_name, land_name):
                meshes.setdefault(name, []).extend(pr)
        res["shoulder_source"] = "film"
    else:
        if not ctx.inp.ground or not Path(ctx.inp.ground).is_file():
            return res
        meshes = read_glb(ctx.inp.ground, want=lambda nm: nm in (sh_name, land_name), uv=True)
        res["shoulder_source"] = str(ctx.inp.ground)
    if sh_name not in meshes or land_name not in meshes:
        return res
    land = TriSampler(*merged(meshes[land_name]))
    gaps = []
    n_st = ctx.road.n
    for p in meshes[sh_name]:
        V = p.V
        top = 2 * n_st * 6
        if p.uv is not None and len(p.uv) == len(V) and len(V) >= top and \
                np.allclose(p.uv[:top, 0].reshape(2, n_st, 6)[:, :, 0], 0.0, atol=1e-3):
            # bake-ground.py layout (W1-GROUND): vertices [0, 2*n*6) are the top surface as (side, station, band);
            # band 5 is the outer edge. Skirt vertices follow (u = width + depth) and must not be measured.
            outer = np.zeros(len(V), dtype=bool)
            outer[:top] = (np.arange(top) % 6) == 5
            # deck stations (manifest deckSpans) have no ground under the shoulder: not a gap
            outer[:top] &= ~np.tile(np.repeat(_deck_station_mask(ctx), 6), 2)
        elif p.uv is not None and len(p.uv) == len(V):
            u = p.uv[:, 0]
            outer = u >= u.max() - 1e-3
        else:
            d, i, uu = ctx.proj.nearest(V[:, [0, 2]])
            lat, hw, _ = road_local(ctx.road, i, uu, V)
            outer = (np.abs(lat) - hw) >= np.percentile(np.abs(lat) - hw, 90)
        P = V[outer]
        if not len(P):
            continue
        # top vertex per XZ position (the shoulder surface edge, not a skirt below it)
        k = np.round(P[:, [0, 2]] * 100).astype(np.int64)
        order = np.lexsort((-P[:, 1], k[:, 1], k[:, 0]))
        k, P = k[order], P[order]
        first = np.r_[True, np.any(k[1:] != k[:-1], axis=1)]
        P = P[first]
        _, i, _ = ctx.proj.nearest(P[:, [0, 2]])
        P = P[~ctx.tunnel_mask_portal[i]]
        t = land.sample(P[:, 0], P[:, 2], ref_y=P[:, 1], mode="closest")
        ok = np.isfinite(t)
        gaps.append(np.abs(P[ok, 1] - t[ok]))
    if gaps:
        g = np.concatenate(gaps)
        if len(g):
            res.update(shoulder_gap_p95_m=round(float(np.percentile(g, 95)), 3), shoulder_gap_max_m=round(float(g.max()), 3),
                       shoulder_gap_samples=int(len(g)))
    return res


def _deck_station_mask(ctx: Ctx) -> np.ndarray:
    n = ctx.road.n
    mask = np.zeros(n, dtype=bool)
    for d in ctx.manifest.get("deckSpans") or []:
        st = d.get("stations") if isinstance(d, dict) else None
        if isinstance(st, list) and len(st) == 2 and all(isinstance(v, int) for v in st):
            i0, i1 = st[0] % n, st[1] % n
            mask[np.arange(i0, i1 + 1) if i0 <= i1 else np.r_[np.arange(i0, n), np.arange(0, i1 + 1)]] = True
    return mask


def bank_metrics(ctx: Ctx) -> dict[str, Any]:
    road = ctx.road
    n = road.n
    if road.bank_rad is not None:
        bank = np.degrees(road.bank_rad)
        source = "Bank.bin"
    else:
        prims = []
        for _, name, pr in ctx.venue_meshes():
            if name in ("Permanent_Track_Asphalt", "Permanent_Track_Asphalt_Resurfaced", "Track_Asphalt"):
                prims.extend(pr)
        if not prims:
            return {"bank_deg_at": [], "bank_source": None}
        sam = TriSampler(*merged(prims))
        off = road.hw * 0.8
        pl = road.C - road.right * off[:, None]
        pr_ = road.C + road.right * off[:, None]
        yl = sam.sample(pl[:, 0], pl[:, 2], ref_y=road.C[:, 1], mode="closest")
        yr = sam.sample(pr_[:, 0], pr_[:, 2], ref_y=road.C[:, 1], mode="closest")
        bank = np.degrees(np.arctan2(np.nan_to_num(yl - yr), 2 * off))  # + = left edge raised
        source = "asphalt mesh"
    out = []
    for b in overrides.get(ctx.doc, "banking", []) or []:
        pf = b.get("peak_from", b["from"])
        pt = b.get("peak_to", b["to"])
        s0 = ctx.resolve_anchor(pf)
        s1 = ctx.resolve_anchor(pt)
        if s0 is None or s1 is None:
            continue
        m = ctx._mask([(s0, s1)], 0.0)
        if not m.any():
            continue
        mid = (s0 + ((s1 - s0) % road.lap) / 2.0) % road.lap
        vals = bank[m]
        mean = float(np.mean(vals))
        out.append({"anchor": round(mid, 1), "name": b.get("name"), "expected_deg": b.get("deg"),
                    "deg": round(abs(mean), 2), "deg_max": round(float(np.max(np.abs(vals))), 2),
                    "raised": ("left" if mean > 0 else "right") if source != "Bank.bin" else ("+" if mean > 0 else "-")})
    return {"bank_deg_at": out, "bank_source": source, "bank_max_deg": round(float(np.nanmax(np.abs(bank))), 2)}


def tunnel_spans(ctx: Ctx, shell_rows: list[int]) -> dict[str, Any]:
    road = ctx.road
    n = road.n
    out = []
    if shell_rows:
        st = np.unique(np.asarray(shell_rows))
        runs = np.split(st, np.flatnonzero(np.diff(st) > 3) + 1)
        if len(runs) > 1 and runs[0][0] == 0 and runs[-1][-1] == n - 1:
            runs = [np.r_[runs[-1], runs[0]]] + runs[1:-1]
        for r in runs:
            if len(r) < 3:
                continue
            out.append({"s0_m": round(float(road.s[r[0]]), 1), "s1_m": round(float(road.s[r[-1]]), 1),
                        "length_m": round(float(len(r) * road.lap / n), 1), "stations": [int(r[0]), int(r[-1])]})
    decl = [{"s0_m": round(a, 1), "s1_m": round(b, 1), "length_m": round(float((b - a) % road.lap), 1)} for a, b in ctx.declared_tunnels]
    shell = np.zeros(n, bool)
    if shell_rows:
        shell[np.unique(np.asarray(shell_rows))] = True
    outside = shell & ~ctx.tunnel_mask_portal
    cover = []
    src = getattr(ctx, "tunnel_source", "")
    if src == "manifest.tunnelSpans":
        specs = [t for t in ctx.manifest.get("tunnelSpans") or [] if isinstance(t, dict)]
    elif src == "overrides.tunnels.spans":
        specs = overrides.get(ctx.doc, "tunnels.spans", []) or []
    else:
        specs = []
    for k, (a, b) in enumerate(ctx.declared_tunnels):
        m = ctx._mask([(a, b)], 0.0)
        want_shell = bool(specs[k].get("shell", True)) if k < len(specs) else True
        cover.append({"s0_m": round(a, 1), "s1_m": round(b, 1), "shell": want_shell,
                      "shell_coverage": round(float(shell[m].mean()), 3) if m.any() else None})
    return {"tunnel_spans_m": out, "declared_tunnel_spans_m": decl, "declared_tunnel_source": getattr(ctx, "tunnel_source", None),
            "tunnel_shell_outside_declared_m": round(float(outside.sum() * road.lap / n), 1),
            "declared_tunnel_shell_coverage": cover}


def hashes(ctx: Ctx) -> dict[str, Any]:
    inp = ctx.inp
    out = {"road": _sha(inp.road), "pit": _sha(inp.pit), "bank": _sha(inp.bank),
           "venue": _sha(inp.venue[0]) if inp.mode == "base" else _sha(ASSETS / ctx.cid / f"{ctx.stem}Venue.glb")}
    if inp.mode == "film":
        out["film_glb"] = _sha(inp.venue[0])
        out["trim_glb"] = _sha(inp.venue[1]) if len(inp.venue) > 1 else None
    return out


# ---------------------------------------------------------------------------
# Driver
# ---------------------------------------------------------------------------

def measure(cid: str, assets: Path | None = None, film: str | None = None, ground: Path | None = None,
            ref: Path | None = None, doc: dict[str, Any] | None = None) -> dict[str, Any]:
    t0 = time.perf_counter()
    inp = resolve_inputs(cid, assets, film, ground, ref)
    ctx = Ctx(inp, doc)
    m: dict[str, Any] = {"circuit": cid, "mode": inp.mode, "schema": "stint-qa-geometry/1"}
    m["inputs"] = {k: (str(v) if not isinstance(v, list) else [str(x) for x in v]) for k, v in inp.__dict__.items() if k not in ("cid", "mode")}
    timings = {}

    def step(name, fn):
        t = time.perf_counter()
        try:
            r = fn()
        except Exception as exc:  # noqa: BLE001 - report and continue
            import traceback
            ctx.warnings.append(f"{name} failed: {exc!r}")
            traceback.print_exc()
            r = {}
        timings[name] = round(time.perf_counter() - t, 2)
        return r

    m.update(step("lap", lambda: lap_metrics(ctx)))
    m.update(step("escape_lanes", lambda: escape_lane_metrics(ctx)))
    cor = step("corridor", lambda: corridor_analysis(ctx))
    over_rows = cor.pop("_over_rows", [])
    shell_rows = cor.pop("_shell_rows", [])
    cor.pop("_seconds", None)
    m.update({"corridor_intrusion_tris": None, "pit_intrusion_tris": None})
    m.update(cor)
    over = step("overhead", lambda: overhead_structures(ctx, over_rows))
    m["overhead_structures"] = over if isinstance(over, list) else []
    decl = _match_declared_overpasses(ctx, m, over_rows)
    m["declared_overpasses"] = decl
    m.update(step("tunnels", lambda: tunnel_spans(ctx, shell_rows)))
    m.update({"terrain_holes_50m": None})

    def _holes():
        tname = None
        meshes = {}
        for _, name, pr in ctx.venue_meshes():
            meshes.setdefault(name, []).extend(pr)
        land = f"Land_{ctx.stem}"
        if inp.mode == "film" and land in meshes:
            tname = land
        elif "Permanent_Terrain_Ground" in meshes:
            tname = "Permanent_Terrain_Ground"
        elif land in meshes:
            tname = land
        if tname is None:
            return {"terrain_mesh": None}
        r = terrain_holes(ctx, *merged(meshes[tname]))
        r["terrain_mesh"] = tname
        return r
    m.update(step("terrain", _holes))
    m.update(step("ref", lambda: ref_metrics(ctx)))
    m.update(step("grid", lambda: grid_slots(ctx)))
    m.update(step("pit", lambda: pit_metrics(ctx)))
    m.setdefault("pit_ref_length_m", None)
    bc = step("barriers", lambda: barrier_coverage(ctx))
    m["barrier_coverage_left"] = bc.pop("barrier_coverage_left", None)
    m["barrier_coverage_right"] = bc.pop("barrier_coverage_right", None)
    m.update(bc)
    m.update({"instance_dy_p99_m": None})
    m.update(step("instances", lambda: instance_metrics(ctx)))
    m.update({"water_levels_per_body": None})
    m.update(step("water", lambda: water_metrics(ctx)))
    m.update({"shoulder_gap_p95_m": None})
    m.update(step("shoulders", lambda: shoulder_metrics(ctx)))
    m.update({"bank_deg_at": []})
    m.update(step("banking", lambda: bank_metrics(ctx)))
    m["sha256"] = step("sha256", lambda: hashes(ctx))
    m["warnings"] = ctx.warnings
    m["timings_s"] = timings
    m["seconds"] = round(time.perf_counter() - t0, 1)
    return m


# Declared over_track kind -> overhead_kind() values that can be that structure (first choice). A declared entry
# is matched against rows of these kinds first; only when none lie in its window does it fall back to any
# non-gantry overhead (a start gantry is never taken for a declared bridge, see Shanghai and Monaco).
DECL_KIND_MATCH = {
    "footbridge": ("footbridge", "bridge_trim"),
    "ad_arch": ("footbridge", "bridge_trim"),
    "gondola": ("gondola", "footbridge"),
    "monorail": ("monorail", "overpass"),   # the generic monorail beam is emitted into Permanent_Overpasses
    "guideway": ("monorail", "overpass"),
    "road": ("overpass",),
    "rail": ("overpass",),
    "hotel": ("overpass",),
    "grandstand_wing": ("overpass", "grandstand"),
    "gantry": ("gantry",),
}
NEVER_DECLARED = ("tunnel", "terrain", "building", "detail", "track_deck")
# overhead_structures rows of these kinds are never folded into a declared entry
NOT_MERGED = ("gantry", "track_deck", "terrain", "building", "detail")


def _decl_window(o: dict[str, Any], hw_max: float) -> float:
    """Half-length (m along the lap) of the track a declared overpass covers. A deck of width W crossing at an
    angle D to the tangent covers W/2/|sin D| + hw*|cot D| of the road (the T1 gondola at COTA crosses at
    36 deg). Never narrower than the legacy W/2 + 10 m."""
    w = float(o.get("width_m") or 12.0)
    half = 0.5 * w + 10.0
    yd, td = o.get("yaw_deg"), o.get("track_yaw_deg")
    if yd is not None and td is not None:
        d = math.radians(float(yd) - float(td))
        sn = max(0.25, abs(math.sin(d)))
        half = max(half, 0.5 * w / sn + hw_max * abs(math.cos(d)) / sn + 2.0)
    return half


def _match_declared_overpasses(ctx: "Ctx", m: dict[str, Any], over_rows: list[tuple[str, str, int, float]]) -> list[dict[str, Any]]:
    """Measure every declared overpass against the per-station overhead rows of ITS OWN kind inside its own
    window (not against the grouped overhead_structures, whose 3-station merging joins adjacent decks), then
    fold the overhead_structures rows that belong to a declared entry (trims, venue furniture, tunnel-class
    rows under a declared deck) into that entry, so overhead_structures lists one row per real structure."""
    lap = ctx.road.lap
    rs = ctx.road.s
    hw_max = float(ctx.road.hw.max())

    def sdist(a: float, b: float) -> float:
        return abs(((a - b) + lap / 2) % lap - lap / 2)

    kinds = [overhead_kind(nm, cls_) for nm, cls_, _st, _h in over_rows]
    decl = []
    windows = []   # (declared index, s_m, half, measured kind)
    for di, o in enumerate(ctx.declared_overpasses):
        e = dict(o)
        if o.get("s_m") is not None:
            st = overrides.station_at(o["s_m"], rs) if hasattr(overrides, "station_at") else 0
            half = _decl_window(o, hw_max)
            near = [k for k, (nm, cls_, st_, h) in enumerate(over_rows) if sdist(float(rs[st_]), float(o["s_m"])) <= half]
            kind = str(o.get("kind") or "")
            if kind == "crossover":
                # track_on_bridge over the track itself: lower road under the deck sees the upper asphalt (top-to-top)
                # and Permanent_TrackDecks (underside) as road-class rows
                rows = [over_rows[k] for k in near if over_rows[k][1] == "road"]
                top = [h for nm, _c, _s, h in rows if nm.startswith(("Permanent_Track_Asphalt", "Track_Asphalt"))]
                under = [h for nm, _c, _s, h in rows if nm.startswith("Permanent_TrackDecks")]
                meas = min(top) if top else (min(h for *_x, h in rows) if rows else None)
                e.update(station=int(st), found=bool(rows), measured_clearance_m=None if meas is None else round(float(meas), 2),
                         measured_underside_m=round(float(min(under)), 2) if under else None, measured_kind="track_deck",
                         clearance_basis="top_to_top" if top else "any_overhead", match_window_m=round(half, 1))
                windows.append((di, float(o["s_m"]), half, "track_deck"))
            else:
                pref = DECL_KIND_MATCH.get(kind, ())
                sel = [k for k in near if kinds[k] in pref]
                basis = "kind"
                if not sel:
                    sel = [k for k in near if kinds[k] not in NEVER_DECLARED and (kinds[k] != "gantry" or kind == "gantry")]
                    basis = "any"
                best = min(sel, key=lambda k: over_rows[k][3]) if sel else None
                bk = kinds[best] if best is not None else None
                e.update(station=int(st), found=best is not None,
                         measured_clearance_m=round(float(over_rows[best][3]), 2) if best is not None else None,
                         measured_kind=bk, match_basis=basis if best is not None else None, match_window_m=round(half, 1),
                         measured_layers=sorted({over_rows[k][0] for k in sel if kinds[k] == bk}) if best is not None else [])
                if best is not None:
                    windows.append((di, float(o["s_m"]), half, bk))
        elif o.get("upper"):
            # The crossover lower road sees the upper branch as 'road'-class overhead rows. clearance_m is
            # TOP-TO-TOP by schema (lower road surface to upper road surface), so it is measured on the upper
            # asphalt only; the deck structure (Permanent_TrackDecks: underside, fascias, abutments) is reported
            # separately as measured_underside_m and checked against qa.thresholds.deck_underside_min_m.
            hits = [s for s in m["overhead_structures"] if s["kind"] == "track_deck"]
            deck_rows = [(nm, h) for nm, cls_, _st, h in over_rows if cls_ == "road"]
            top = [h for nm, h in deck_rows if nm.startswith(("Permanent_Track_Asphalt", "Track_Asphalt"))]
            under = [h for nm, h in deck_rows if nm.startswith("Permanent_TrackDecks")]
            meas = min(top) if top else min((s["clearance_m"] for s in hits), default=None)
            e.update(found=bool(hits), measured_clearance_m=None if meas is None else round(float(meas), 2),
                     measured_underside_m=round(float(min(under)), 2) if under else None,
                     clearance_basis="top_to_top" if top else "any_overhead")
        decl.append(e)

    # Fold overhead_structures rows into the declared entry whose window they overlap.
    structs = m.get("overhead_structures") or []

    def run_dist(srow: dict[str, Any], s0: float) -> float:
        a, b = float(rs[srow["stations"][0]]), float(rs[srow["stations"][1]])
        inside = (a <= s0 <= b) if a <= b else (s0 >= a or s0 <= b)
        return 0.0 if inside else min(sdist(a, s0), sdist(b, s0))

    owner: dict[int, int] = {}
    for di, s0, half, bk in windows:
        own = [j for j, sr in enumerate(structs) if sr["kind"] == bk and run_dist(sr, s0) <= half and j not in owner]
        if own:
            owner[min(own, key=lambda j: (run_dist(structs[j], s0), structs[j]["clearance_m"]))] = di
    merged: dict[int, int] = {}
    for j, sr in enumerate(structs):
        if j in owner or sr["kind"] in NOT_MERGED:
            continue
        furniture = all(any(t in str(ly) for t in ("Light", "Lamp", "Furniture", "Sign", "Fan")) for ly in (sr.get("layers") or ["?"]))
        if sr["kind"] == "tunnel" and ctx.tunnel_mask[sr["station"]] and not furniture:
            continue  # a real declared tunnel shell, not furniture (lights, fans, signs) under a deck
        hits = [(run_dist(sr, s0), di) for di, s0, half, _bk in windows if run_dist(sr, s0) <= half]
        if hits:
            merged[j] = min(hits)[1]
    if merged:
        for j, di in merged.items():
            sr = structs[j]
            decl[di].setdefault("merged_overhead", []).append({k: sr[k] for k in ("kind", "s_m", "clearance_m", "layers")})
        m["overhead_structures"] = [sr for j, sr in enumerate(structs) if j not in merged]
    return decl


REQUIRED_KEYS = ("corridor_intrusion_tris", "terrain_holes_50m", "lap_delta_pct", "centerline_dev_mean_m",
                 "centerline_dev_p95_m", "centerline_dev_max_m", "start_line_dev_m", "grid_slots", "pit_side",
                 "pit_length_m", "pit_ref_length_m", "pit_intrusion_tris", "barrier_coverage_left",
                 "barrier_coverage_right", "overhead_structures", "tunnel_spans_m", "instance_dy_p99_m",
                 "water_levels_per_body", "shoulder_gap_p95_m", "bank_deg_at", "sha256")


def thresholds(cid: str, doc: dict[str, Any] | None = None) -> tuple[dict[str, Any], set[str]]:
    doc = doc if doc is not None else _load_doc(cid)
    th = dict(overrides.QA_DEFAULTS)
    own = overrides.get(doc, "qa.thresholds", {}) or {}
    # derived defaults (wave-2 GENERIC acceptance): street circuits need >= 0.95 barrier coverage per side;
    # the grid count follows markings.grid_slots unless qa.thresholds pins it.
    if "barrier_coverage_min" not in own and overrides.get(doc, "profile.street", False):
        th["barrier_coverage_min"] = 0.95
    if "grid_slots" not in own and overrides.get(doc, "markings.grid_slots") is not None:
        th["grid_slots"] = int(overrides.get(doc, "markings.grid_slots"))
    th.update(own)
    skip = set(overrides.get(doc, "qa.skip", []) or [])
    return th, skip


def evaluate(m: dict[str, Any], cid: str, doc: dict[str, Any] | None = None) -> list[dict[str, str]]:
    """Issues for the validator: [{check, message}] (empty = pass)."""
    doc = doc if doc is not None else _load_doc(cid)
    th, skip = thresholds(cid, doc)
    issues: list[dict[str, str]] = []

    def add(check: str, msg: str) -> None:
        if check not in skip:
            issues.append({"check": check, "message": msg})

    if m.get("escape_lane_spikes"):
        add("escape_lanes", f"{m['escape_lane_spikes']} paved escape lane triangles have abrupt height jumps")
    v = m.get("terrain_holes_50m")
    if v is not None and v > th.get("terrain_holes_50m_max", 0):
        add("terrain_holes", f"{v} terrain quads missing within 50 m of the track outside declared tunnels "
                             f"(stations {m.get('terrain_hole_spans', [])[:6]})")
    v = m.get("corridor_intrusion_tris")
    if v is not None and v > th.get("corridor_intrusion_tris_max", 0):
        top = sorted(((k, d["tris"]) for k, d in (m.get("corridor_intrusion_by_layer") or {}).items()), key=lambda kv: -kv[1])[:5]
        add("corridor_intrusion", f"{v} triangles inside the road envelope (hw+1 m, -0.2..5.5 m)"
                                  f"{', ' + str(m.get('tunnel_bore_intrusion_tris')) + ' in the tunnel bore' if m.get('tunnel_bore_intrusion_tris') else ''}: {top}")
    v = m.get("pit_intrusion_tris")
    if v is not None and v > th.get("pit_intrusion_tris_max", 0):
        add("pit_intrusion", f"{v} triangles inside the pit lane corridor: {list((m.get('pit_intrusion_by_layer') or {}).items())[:5]}")
    cmin = th.get("barrier_coverage_min", 0.9)
    for side in ("left", "right"):
        v = m.get(f"barrier_coverage_{side}")
        if v is not None and cmin is not None and v < cmin:
            add("barrier_coverage", f"barrier coverage {side} {v:.3f} < {cmin} of non-opening stations "
                                    f"(largest gaps {m.get(f'barrier_gaps_{side}', [])[:3]})")
    want = th.get("grid_slots", overrides.get(doc, "markings.grid_slots", 22))
    v = m.get("grid_slots")
    if want is not None and v is not None and int(v) != int(want):
        add("grid_slots", f"{v} grid slots, expected {want}")
    decl = overrides.get(doc, "pit.side")
    if decl and m.get("pit_side") and m["pit_side"] != decl:
        add("pit_side", f"pit lane is on the {m['pit_side']} of the track, override says {decl}")
    separation = m.get("pit_tunnel_separation_m")
    if separation is not None and separation < DEFAULT_OVERHEAD_CLEARANCE_M:
        add("pit_tunnel", f"pit undercrossing has only {separation} m between driving surfaces")
    cmin_ov = th.get("overpass_clearance_min_m")
    for o in m.get("declared_overpasses", []) or []:
        need = cmin_ov if cmin_ov is not None else o.get("clearance_m")
        if need is None:
            continue
        where = f"s={o['s_m']:.1f} m" if o.get("s_m") is not None else (
            f"upper deck s={o['upper'][0]:.1f}..{o['upper'][1]:.1f} m" if o.get("upper") else "s=?")
        if not o.get("found"):
            add("overpass_clearance", f"declared {o.get('kind')} '{o.get('label') or ''}' at {where} not found over the track")
        elif o.get("measured_clearance_m") is not None and o["measured_clearance_m"] < float(need) - 0.1:
            add("overpass_clearance", f"{o.get('kind')} '{o.get('label') or ''}' at {where}: clearance "
                                      f"{o['measured_clearance_m']} m < {need} m")
        if o.get("measured_underside_m") is not None:
            umin = float(th.get("deck_underside_min_m", DEFAULT_OVERHEAD_CLEARANCE_M) or DEFAULT_OVERHEAD_CLEARANCE_M)
            if o["measured_underside_m"] < umin - 0.1:
                add("overpass_clearance", f"{o.get('kind')} '{o.get('label') or ''}' at {where}: deck underside "
                                          f"{o['measured_underside_m']} m above the lower road < {umin} m")
    gmax = th.get("max_grade_pct")
    if gmax is None:
        gmax = overrides.get(doc, "elevation.max_grade_pct")
    if gmax is not None and m.get("max_grade_pct_10m") is not None and m["max_grade_pct_10m"] > float(gmax) + 0.25:
        add("max_grade", f"max grade {m['max_grade_pct_10m']}% (10 m) at station {m.get('max_grade_station')} > {gmax}%")
    for t in m.get("tunnel_grade", []) or []:
        if t.get("max_grade_pct_10m") is not None and t["max_grade_pct_10m"] > float(t["limit_pct"]) + 0.25:
            add("max_grade", f"tunnel '{t.get('name')}' grade {t['max_grade_pct_10m']}% > {t['limit_pct']}%")
    lmax = th.get("lap_delta_pct_max", 0.5)
    v = m.get("lap_delta_pct")
    if v is not None and lmax is not None and abs(v) > lmax:
        add("lap_delta", f"lap {m.get('lap_midline_m')} m is {v:+.2f}% from FIA {m.get('fia_length_m')} m (> {lmax}%)")
    # optional expectations (only when the circuit sets them)
    for key, th_key in (("centerline_dev_mean_m", "centerline_dev_mean_max_m"), ("centerline_dev_p95_m", "centerline_dev_p95_max_m"),
                        ("centerline_dev_max_m", "centerline_dev_max_max_m"), ("start_line_dev_m", "start_line_dev_max_m")):
        lim = th.get(th_key)
        if lim is not None and m.get(key) is not None and m[key] > lim:
            add(key, f"{key} {m[key]} > {lim}")
    v = m.get("tunnel_shell_outside_declared_m")
    if v is not None and v > th.get("tunnel_shell_outside_declared_max_m", 10.0):
        spans = [t for t in m.get("tunnel_spans_m", []) or []]
        add("tunnel_shell", f"tunnel shell covers {v} m of open road outside the declared tunnels (measured spans {[(t['s0_m'], t['s1_m']) for t in spans][:6]})")
    for t in m.get("declared_tunnel_shell_coverage", []) or []:
        if t.get("shell") and t.get("shell_coverage") is not None and t["shell_coverage"] < th.get("tunnel_shell_coverage_min", 0.8):
            add("tunnel_shell", f"declared tunnel {t['s0_m']}..{t['s1_m']} m has a shell over only {t['shell_coverage']:.0%} of its length")
    tl = th.get("tunnel_length_m")
    if isinstance(tl, (list, tuple)) and len(tl) == 2:
        tot = sum(t["length_m"] for t in m.get("tunnel_spans_m", []) or [])
        if not (tl[0] <= tot <= tl[1]):
            add("tunnel_length", f"tunnel shell covers {tot} m, expected {tl[0]}..{tl[1]} m")
    return issues


def warnings_for(m: dict[str, Any], cid: str, doc: dict[str, Any] | None = None) -> list[str]:
    """Soft findings (do not fail the validator)."""
    th, _ = thresholds(cid, doc)
    out = []
    for key, th_key in (("instance_dy_p99_m", "instance_dy_p99_max_m"), ("shoulder_gap_p95_m", "shoulder_gap_p95_max_m"),
                        ("shoulder_gap_max_m", "shoulder_gap_max_m"), ("water_levels_per_body", "water_levels_per_body_max")):
        lim = th.get(th_key)
        if lim is not None and m.get(key) is not None and m[key] > lim:
            out.append(f"{key} {m[key]} > {lim}")
    return out


def _jsonable(o: Any) -> Any:
    if isinstance(o, dict):
        return {str(k): _jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_jsonable(v) for v in o]
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return None if not np.isfinite(o) else float(o)
    if isinstance(o, float) and not math.isfinite(o):
        return None
    if isinstance(o, np.ndarray):
        return _jsonable(o.tolist())
    return o


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("circuit", help="circuit id (e.g. monaco)")
    ap.add_argument("--out", help="write the metrics JSON here (default: print)")
    ap.add_argument("--assets", help="circuit asset dir or assets root holding <cid>/ instead of unreal/Assets (e.g. a snapshot)")
    ap.add_argument("--film", help="film stage dir (scratch bake) or 'canonical'")
    ap.add_argument("--ground", help="Ground.glb holding Land_/Shoulder_ for base mode (default build/cinema/art/Ground.glb)")
    ap.add_argument("--ref", help="reference geojson (default circuits/<cid>.ref.geojson)")
    ap.add_argument("--strict", action="store_true", help="exit 1 when evaluate() reports issues")
    args = ap.parse_args(argv)
    m = measure(args.circuit, Path(args.assets) if args.assets else None, args.film,
                Path(args.ground) if args.ground else None, Path(args.ref) if args.ref else None)
    issues = evaluate(m, args.circuit)
    m["issues"] = issues
    m["soft_warnings"] = warnings_for(m, args.circuit)
    m["passed"] = not issues
    missing = [k for k in REQUIRED_KEYS if k not in m]
    if missing:
        m["missing_keys"] = missing
    text = json.dumps(_jsonable(m), indent=1)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(text + "\n")
    else:
        print(text)
    keys = ("corridor_intrusion_tris", "terrain_holes_50m", "pit_intrusion_tris", "lap_delta_pct", "grid_slots", "pit_side",
            "barrier_coverage_left", "barrier_coverage_right", "instance_dy_p99_m", "water_levels_per_body", "shoulder_gap_p95_m")
    print(f"[qa_geometry] {args.circuit} ({m['mode']}) in {m['seconds']}s: " + ", ".join(f"{k}={m.get(k)}" for k in keys), file=sys.stderr)
    for i in issues:
        print(f"  ! {i['check']}: {i['message']}", file=sys.stderr)
    return 1 if (args.strict and issues) else 0


if __name__ == "__main__":
    sys.exit(main())
