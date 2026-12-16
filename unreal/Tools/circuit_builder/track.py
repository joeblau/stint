"""Evidence-driven 2026 F1 track geometry: centerline, control line, widths, tunnels and bridges, elevation,
banking, pit lane, escape openings and the Road/Pit/Bank binaries.

Every circuit-specific value comes from circuits/<cid>.json through overrides.py (documented in
circuits/schema.json). This module holds no per-circuit branches. Positions along the lap are metres from
the control line (station 0 after the start-line roll) or projected lon/lat anchors.

Pipeline (build_track_data):
  1. centerline   centerline.source (auto | route | resources | surface | ref), reverse, snap ranges
                  (replaced by the ref centerline), 2 m resampling, smoothing_sigma (metres), expect cw/ccw.
  2. start line   start_line.ll is projected after resampling and the closed centerline is re-indexed
                  (periodic-spline phase shift) so station 0 sits exactly on the control line.
  3. widths       TUMFTM spatial registration (rigid + mirrored ICP onto the centerline, nearest point
                  within 8 m), surface/ref polygon rays or default_half_m; scale and ranges.
  4. structures   Overture tunnel/bridge segments mark the track only when parallel (|cos| >= 0.94), within
                  6 m laterally and overlapping >= 30 m; crossing segments go to `crossings`. tunnels.mode
                  explicit|auto|none; auto accepts covered runs >= 150 m (shorter ones are underpasses and
                  stay in tunnel_candidates). Escape openings from polygon_ll / local_box.
  5. elevation    base p2 | sea_level | abs, suppress_above_m, interpolation across explicit tunnel spans
                  (anchors >= 12 m outside the portals), control points, smoothing, decks/crossover,
                  max_grade_pct.
  6. banking      camber (lidar | dtm) plus banking[] cosine ramps.
  7. pit          polyline_ll | ref > surface pit line > OSM pit ways > synthetic lane on pit.side.

TrackData fields added in wave 1 (read them with getattr for compatibility):
  tunnel_spans     [{s0, s1, i0, i1, length_m, name, shell, shell_half_width_m, max_grade_pct, explicit}]
  tunnel_candidates  auto-classifier runs [{s0, s1, i0, i1, length_m, accepted}] (informational)
  overpasses       [{s, station, kind, clearance_m, deck_depth_m, width_m, span_m, yaw_deg, track_yaw_deg,
                     xyz, label, confirmed, source, ids}]  (override bridges.over_track, plus Overture
                     is_bridge crossings as confirmed=False candidates)
  deck_spans       [{kind, s0, s1, i0, i1, flat_s0, flat_s1, deck_y, clearance_m, deck_len_m, parapet,
                     lower_s, lower_station, lower_y}]  (track_on_bridge / crossover)
  crossings        [{s, station, kind, relation, yaw_deg, level, class, subtype, name, id}]
  pit_tunnel       (M,) bool per pit sample (pit.tunnels)
  pit_width_m, pit_side, pit_source, pit_length_m, pit_entry_station, pit_exit_station
  start_line       {lon, lat, shiftM, declared, offsetM}
  escape_polygons  [(name, shapely Polygon in local XZ, pave)]
"""
from __future__ import annotations

import gzip
import json
import math
import os
import re
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import shapely
import shapely.geometry as sgeom
import shapely.ops as sops
import shapely.wkb as wkb
from PIL import Image
from scipy.interpolate import CubicSpline
from scipy.ndimage import gaussian_filter1d
from scipy.spatial import cKDTree

from . import overrides
from .coords import DATA_DIR, LocalFrame, ProvenanceLog, RESOURCES_DIR
from .lidar import LidarProduct
from .raster import ElevationModel

STATION_M = 2.0                      # nominal station spacing; sigma values in metres are divided by it
LEGACY_SMOOTH_LIDAR_M = 9.0          # legacy longitudinal elevation smoothing (4.5 stations) with LiDAR
LEGACY_SMOOTH_DSM_M = 15.0           # legacy smoothing (7.5 stations) without LiDAR

DRIVABLE = frozenset({"motorway", "trunk", "primary", "secondary", "tertiary", "residential", "unclassified", "service"})
FOOT_CLASSES = frozenset({"footway", "pedestrian", "cycleway", "path", "steps", "bridleway", "sidewalk", "crosswalk"})
PARALLEL_COS = 0.94                  # |cos| between a structure segment and the track tangent
PARALLEL_LATERAL_M = 6.0             # lateral distance from the centreline
PARALLEL_MIN_OVERLAP_M = 30.0        # contiguous overlap along the track
GAP_CLOSE_STATIONS = 10
MIN_RUN_STATIONS = 15
AUTO_TUNNEL_MIN_M = 150.0            # auto mode: shorter covered runs are underpasses (model them as bridges.over_track)
PORTAL_MARGIN_M = 12.0               # tunnel/deck roadbed anchors are taken at least this far outside
PORTAL_WINDOW_M = 20.0               # anchor window length beyond the margin
PORTAL_MAX_EXTRA_M = 40.0            # outward extension while the profile still sits on fill
DEFAULT_RAMP_GRADE_PCT = 8.0
PIT_BLEND_M = 40.0
PIT_END_TOL_M = 15.0
PIT_MIN_LEN_M = 250.0
TUM_MATCH_M = 8.0
TUM_MAX_RMS_M = 3.0
LIDAR_CAMBER_MAX = 0.07
DTM_CAMBER_MAX = 0.04
_PIT_NAME_RE = re.compile(r"\bpit", re.IGNORECASE)

# Builder defaults for override bridges.over_track entries: (clearance_m, deck_depth_m, width_m along track)
OVERPASS_DEFAULTS: dict[str, tuple[float, float, float]] = {
    "road": (5.5, 1.4, 12.0),
    "rail": (6.0, 1.6, 8.0),
    "monorail": (7.0, 1.5, 4.0),
    "footbridge": (5.2, 0.8, 4.0),
    "ad_arch": (6.0, 1.2, 2.0),
    "hotel": (9.0, 6.0, 40.0),
    "gondola": (15.0, 0.5, 3.0),
    "grandstand_wing": (6.0, 3.0, 30.0),
}


@dataclass
class TrackData:
    circuit_id: str
    frame: LocalFrame
    station_s: np.ndarray          # (N,) cumulative distance m from the control line
    center: np.ndarray             # (N, 3) XYZ glTF Y-up m
    left_edge: np.ndarray          # (N, 3) XYZ
    right_edge: np.ndarray         # (N, 3) XYZ
    tangent: np.ndarray            # (N, 3) unit forward vector
    right_vec: np.ndarray          # (N, 3) unit horizontal right vector
    normal: np.ndarray             # (N, 3) road surface normal (with banking)
    half_width_l: np.ndarray       # (N,) m
    half_width_r: np.ndarray       # (N,) m
    curvature: np.ndarray          # (N,) signed rad/m (+ right turn, - left turn)
    bank_rad: np.ndarray           # (N,) transverse roll angle rad (+ raises the RIGHT edge)
    resurfaced: np.ndarray         # (N,) bool (2026 resurfaced asphalt)
    in_tunnel: np.ndarray          # (N,) bool
    on_bridge: np.ndarray          # (N,) bool (declared decks + parallel Overture bridge runs)
    open_left: np.ndarray          # (N,) bool — True where left barrier MUST stay open (escape/pit/street)
    open_right: np.ndarray         # (N,) bool — True where right barrier MUST stay open
    pit_xyz: np.ndarray            # (M, 3) pit lane centerline in driving direction
    pit_start_station: int
    lap_length_m: float
    fia_length_m: float
    escape_polygons: list[tuple[str, Any, bool]]  # (name, shapely Polygon in local XZ, pave)
    cameras: list[dict[str, Any]] = field(default_factory=list)
    tunnel_spans: list[dict[str, Any]] = field(default_factory=list)
    tunnel_candidates: list[dict[str, Any]] = field(default_factory=list)
    overpasses: list[dict[str, Any]] = field(default_factory=list)
    deck_spans: list[dict[str, Any]] = field(default_factory=list)
    crossings: list[dict[str, Any]] = field(default_factory=list)
    pit_tunnel: np.ndarray = field(default_factory=lambda: np.zeros(0, dtype=bool))
    pit_width_m: float = 10.4
    pit_side: str = "left"
    pit_source: str = "synthetic"
    pit_length_m: float = 0.0
    pit_entry_station: int = 0
    pit_exit_station: int = 0
    start_line: dict[str, Any] = field(default_factory=dict)
    centerline_source: str = ""
    width_source: str = ""
    tum_registration: dict[str, Any] = field(default_factory=dict)
    elevation_notes: dict[str, Any] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def _seed(text: str) -> int:
    """Process-independent RNG seed (zlib.crc32; Python's hash() is salted per process)."""
    return zlib.crc32(text.encode("utf-8")) & 0x7FFFFFFF


def _signed_area_xz(xz: np.ndarray) -> float:
    """Shoelace area in local X/Z. With +X east and +Z south a positive area is CLOCKWISE seen from above."""
    x, z = xz[:, 0], xz[:, 1]
    return 0.5 * float(np.sum(x * np.roll(z, -1) - np.roll(x, -1) * z))


def _direction(xz: np.ndarray) -> str:
    return "cw" if _signed_area_xz(xz) > 0 else "ccw"


def _closed_cum(xz: np.ndarray) -> tuple[np.ndarray, np.ndarray, float]:
    nxt = np.roll(xz, -1, axis=0)
    seg = np.hypot(nxt[:, 0] - xz[:, 0], nxt[:, 1] - xz[:, 1])
    cum = np.concatenate([[0.0], np.cumsum(seg)])
    return seg, cum, float(cum[-1])


def _dedupe_closed(pts: np.ndarray) -> np.ndarray:
    """Remove consecutive duplicates (< 0.15 m) and a repeated closing vertex (< 2 m), as the legacy loader did."""
    keep = [0]
    for i in range(1, len(pts)):
        if np.hypot(pts[i, 0] - pts[keep[-1], 0], pts[i, 1] - pts[keep[-1], 1]) > 0.15:
            keep.append(i)
    pts = pts[keep]
    if len(pts) > 2 and np.hypot(pts[0, 0] - pts[-1, 0], pts[0, 1] - pts[-1, 1]) < 2.0:
        pts = pts[:-1]
    return pts


def _resample_closed(pts: np.ndarray) -> tuple[np.ndarray, float]:
    """Uniform closed-loop resampling at ~2 m (legacy rule: n = max(400, round(L / 2)))."""
    closed = np.vstack([pts, pts[0:1]])
    seg_len = np.hypot(np.diff(closed[:, 0]), np.diff(closed[:, 1]))
    cum = np.concatenate([[0.0], np.cumsum(seg_len)])
    total_len = float(cum[-1])
    n_stations = max(400, int(round(total_len / STATION_M)))
    s_new = np.linspace(0.0, total_len, n_stations, endpoint=False)
    rx = np.interp(s_new, cum, closed[:, 0])
    rz = np.interp(s_new, cum, closed[:, 1])
    return np.column_stack([rx, rz]), total_len


def _smooth_closed(xz: np.ndarray, sigma_m: float) -> np.ndarray:
    if sigma_m <= 0:
        return xz.copy()
    sig = sigma_m / STATION_M
    return np.column_stack([
        gaussian_filter1d(xz[:, 0], sigma=sig, mode="wrap"),
        gaussian_filter1d(xz[:, 1], sigma=sig, mode="wrap"),
    ])


def _roll_closed(xz: np.ndarray, s_start: float) -> np.ndarray:
    """Re-index a closed polyline so station 0 lies at arc length s_start (sub-station exact).

    A periodic cubic spline through the stations is evaluated at the original arc-length grid shifted by
    s_start, so every station moves along the same smooth curve: the lap length changes only at second
    order (millimetres) and station 0 is the projected control line.
    """
    seg, cum, lap = _closed_cum(xz)
    s_start = float(s_start) % lap
    if s_start < 1e-9 or lap - s_start < 1e-9:
        return xz.copy()
    cs = CubicSpline(cum, np.vstack([xz, xz[:1]]), bc_type="periodic")
    return cs((cum[:-1] + s_start) % lap)


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """Inclusive (i0, i1) runs of True in a cyclic mask; a run may wrap (i0 > i1)."""
    n = len(mask)
    if n == 0 or not mask.any():
        return []
    if mask.all():
        return [(0, n - 1)]
    start = int(np.argmin(mask))  # first False
    out: list[tuple[int, int]] = []
    i0 = None
    for k in range(1, n + 1):
        i = (start + k) % n
        if mask[i] and i0 is None:
            i0 = i
        if not mask[i] and i0 is not None:
            out.append((i0, (i - 1) % n))
            i0 = None
    if i0 is not None:
        out.append((i0, (start - 1) % n))
    return sorted(out)


def _run_len(i0: int, i1: int, n: int) -> int:
    return (i1 - i0) % n + 1


def _run_indices(i0: int, i1: int, n: int) -> np.ndarray:
    return (i0 + np.arange(_run_len(i0, i1, n))) % n


def _close_gaps(mask: np.ndarray, max_gap: int) -> np.ndarray:
    out = mask.copy()
    n = len(mask)
    for g0, g1 in _runs(~mask):
        if _run_len(g0, g1, n) <= max_gap and mask.any():
            out[_run_indices(g0, g1, n)] = True
    return out


def _drop_short(mask: np.ndarray, min_len: int) -> np.ndarray:
    out = mask.copy()
    n = len(mask)
    for r0, r1 in _runs(mask):
        if _run_len(r0, r1, n) < min_len:
            out[_run_indices(r0, r1, n)] = False
    return out


def _ring_mask(station_s: np.ndarray, s0: float, s1: float) -> np.ndarray:
    return ((station_s >= s0) & (station_s <= s1)) if s0 <= s1 else ((station_s >= s0) | (station_s <= s1))


def _circ_dist(a: np.ndarray | float, b: np.ndarray | float, lap: float) -> np.ndarray:
    d = np.abs(np.asarray(a, dtype=np.float64) - np.asarray(b, dtype=np.float64)) % lap
    return np.minimum(d, lap - d)


def _smoothstep(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return x * x * (3.0 - 2.0 * x)


def _geom_lines(geom: dict[str, Any] | None) -> list[np.ndarray]:
    if not geom:
        return []
    t = geom.get("type")
    if t == "LineString":
        return [np.asarray(geom["coordinates"], dtype=np.float64)[:, :2]]
    if t == "MultiLineString":
        return [np.asarray(c, dtype=np.float64)[:, :2] for c in geom["coordinates"] if len(c) >= 2]
    return []


def _first_feature_line(path: Path) -> np.ndarray | None:
    """Legacy route rule: the first feature's LineString, or its longest MultiLineString part."""
    if not path.is_file():
        return None
    gj = json.loads(path.read_text(encoding="utf-8"))
    feats = gj.get("features", [])
    if not feats:
        return None
    g = feats[0].get("geometry") or {}
    if g.get("type") == "LineString":
        return np.asarray(g["coordinates"], dtype=np.float64)[:, :2]
    if g.get("type") == "MultiLineString":
        return np.asarray(max(g["coordinates"], key=len), dtype=np.float64)[:, :2]
    return None


def _rel(p: Path) -> str:
    try:
        return str(Path(p).resolve().relative_to(overrides.ROOT))
    except ValueError:
        return str(p)


def _ll_to_xz(frame: LocalFrame, ll: np.ndarray) -> np.ndarray:
    x, z = frame.lonlat_to_xz(ll[:, 0], ll[:, 1])
    return np.column_stack([np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64)])


def _ref_features(cid: str, roles: tuple[str, ...]) -> list[dict[str, Any]]:
    p = overrides.ref_path(cid)
    if p is None:
        return []
    gj = json.loads(Path(p).read_text(encoding="utf-8"))
    return [f for f in gj.get("features", []) if str((f.get("properties") or {}).get("role", "")).lower() in roles]


def _ref_line_xz(frame: LocalFrame, cid: str, role: str) -> np.ndarray | None:
    lines = [ln for f in _ref_features(cid, (role,)) for ln in _geom_lines(f.get("geometry"))]
    if not lines:
        return None
    return _ll_to_xz(frame, max(lines, key=len))


def _densify(line: sgeom.LineString, step: float) -> tuple[np.ndarray, np.ndarray]:
    """Points every ~step metres along a LineString and their unit directions."""
    L = float(line.length)
    k = max(2, int(math.ceil(L / max(0.1, step))) + 1)
    pts = shapely.get_coordinates(shapely.line_interpolate_point(line, np.linspace(0.0, L, k)))[:, :2]
    d = np.gradient(pts, axis=0)
    d /= np.maximum(1e-9, np.hypot(d[:, 0], d[:, 1]))[:, None]
    return pts, d


# ---------------------------------------------------------------------------
# 1. Centerline
# ---------------------------------------------------------------------------

def _surface_midline_xz(frame: LocalFrame, surf_gj: dict[str, Any]) -> np.ndarray | None:
    """Midline of the surface.geojson road_edge pair (or the road_surface polygon's two rings)."""
    left = right = None
    poly_rings: list[np.ndarray] = []
    for feat in surf_gj.get("features", []):
        props = feat.get("properties") or {}
        geom = feat.get("geometry") or {}
        kind = str(props.get("kind", props.get("role", ""))).lower()
        side = str(props.get("side", "")).lower()
        if kind == "road_edge" and geom.get("type") == "LineString":
            arr = np.asarray(geom["coordinates"], dtype=np.float64)[:, :2]
            if side == "left" and (left is None or len(arr) > len(left)):
                left = arr
            elif side == "right" and (right is None or len(arr) > len(right)):
                right = arr
        elif kind == "road_surface" and geom.get("type") == "Polygon" and len(geom["coordinates"]) >= 2:
            poly_rings = [np.asarray(r, dtype=np.float64)[:, :2] for r in geom["coordinates"][:2]]
    if left is None or right is None:
        if len(poly_rings) < 2:
            return None
        left, right = poly_rings
    L = sgeom.LineString(_ll_to_xz(frame, left))
    R = sgeom.LineString(_ll_to_xz(frame, right))
    pl, _ = _densify(L, 1.0)
    pts = shapely.points(pl)
    pr = shapely.get_coordinates(shapely.line_interpolate_point(R, shapely.line_locate_point(R, pts)))[:, :2]
    return 0.5 * (pl + pr)


def _source_polyline(frame: LocalFrame, cid: str, source: str) -> tuple[np.ndarray, str]:
    route_path = DATA_DIR / cid / "route.geojson"
    res_path = RESOURCES_DIR / f"{cid}.geojson"
    surf_path = RESOURCES_DIR / f"{cid}.surface.geojson"
    if source == "auto":
        for cand in (route_path, res_path):
            ll = _first_feature_line(cand)
            if ll is not None:
                return _ll_to_xz(frame, ll), _rel(cand)
        raise AssertionError(f"Missing centerline for {cid}")
    if source == "route":
        ll = _first_feature_line(route_path)
        if ll is None:
            raise ValueError(f"{cid}: centerline.source=route but {route_path} has no LineString")
        return _ll_to_xz(frame, ll), _rel(route_path)
    if source == "resources":
        ll = _first_feature_line(res_path)
        if ll is None:
            raise ValueError(f"{cid}: centerline.source=resources but {res_path} has no LineString")
        return _ll_to_xz(frame, ll), _rel(res_path)
    if source == "surface":
        if not surf_path.is_file():
            raise ValueError(f"{cid}: centerline.source=surface but {surf_path} is missing")
        mid = _surface_midline_xz(frame, json.loads(surf_path.read_text(encoding="utf-8")))
        if mid is None:
            raise ValueError(f"{cid}: centerline.source=surface needs road_edge left/right lines or a road_surface ring pair")
        # Edges carry no race direction: follow the legacy (route/resources) direction; 'reverse' applies after.
        legacy, _ = _source_polyline(frame, cid, "auto")
        if _direction(mid) != _direction(legacy):
            mid = mid[::-1].copy()
        return mid, f"{_rel(surf_path)} (road_edge midline)"
    if source == "ref":
        xz = _ref_line_xz(frame, cid, "centerline")
        if xz is None:
            raise ValueError(f"{cid}: centerline.source=ref but circuits/{cid}.ref.geojson has no role=centerline LineString")
        return xz, f"circuits/{cid}.ref.geojson (role=centerline)"
    raise ValueError(f"{cid}: unknown centerline.source {source!r}")


def _ref_substring(ref: sgeom.LineString, closed: bool, p0: np.ndarray, p1: np.ndarray) -> np.ndarray:
    """Ref geometry from the projection of p0 to the projection of p1 (race direction = p0 -> p1)."""
    t0 = float(ref.project(sgeom.Point(p0)))
    t1 = float(ref.project(sgeom.Point(p1)))
    L = float(ref.length)
    if closed:
        if t1 >= t0:
            parts = [sops.substring(ref, t0, t1)]
        else:
            parts = [sops.substring(ref, t0, L), sops.substring(ref, 0.0, t1)]
        coords = [np.asarray(g.coords, dtype=np.float64)[:, :2] for g in parts if not g.is_empty and g.geom_type == "LineString"]
        return np.vstack(coords) if coords else np.zeros((0, 2))
    if t1 >= t0:
        g = sops.substring(ref, t0, t1)
        return np.asarray(g.coords, dtype=np.float64)[:, :2] if g.geom_type == "LineString" else np.zeros((0, 2))
    g = sops.substring(ref, t1, t0)
    return np.asarray(g.coords, dtype=np.float64)[::-1, :2] if g.geom_type == "LineString" else np.zeros((0, 2))


def _apply_snaps(frame: LocalFrame, cid: str, pts: np.ndarray, snaps: list[Any], start_ll: dict[str, Any] | None) -> np.ndarray:
    """Replace the polyline between each snap Range's anchors with the ref centerline."""
    ref_xz = _ref_line_xz(frame, cid, "centerline")
    if ref_xz is None:
        raise ValueError(f"{cid}: centerline.snap needs circuits/{cid}.ref.geojson with a role=centerline LineString")
    ref_closed = len(ref_xz) > 2 and float(np.hypot(*(ref_xz[0] - ref_xz[-1]))) < 5.0
    ref = sgeom.LineString(ref_xz)
    base, _ = _resample_closed(pts)
    seg, cum, lap = _closed_cum(base)
    s_base = cum[:-1]
    # Numeric anchors are metres from the control line: resolve them on a rolled copy of the base line.
    s_start = 0.0
    if start_ll is not None:
        s_start = overrides.resolve_s({k: v for k, v in start_ll.items() if k in ("ll", "hint_s")}, frame, base, s_base, lap)
    k0 = int(round(s_start / (lap / len(base)))) % len(base)
    rolled = np.roll(base, -k0, axis=0)
    _, cum_r, lap_r = _closed_cum(rolled)
    res = overrides.Resolver(frame, rolled, cum_r[:-1], lap_r)
    ranges = []
    for rng in snaps:
        a, b = res.range(rng)
        ranges.append(((a + s_base[k0]) % lap, (b + s_base[k0]) % lap))
    inside = np.zeros(len(base), dtype=bool)
    per_range = []
    for a, b in ranges:
        m = _ring_mask(s_base, a, b)
        if (inside & m).any():
            raise ValueError(f"{cid}: centerline.snap ranges overlap")
        inside |= m
        per_range.append((a, b, m))
    if inside.all():
        raise ValueError(f"{cid}: centerline.snap covers the whole lap")
    out: list[np.ndarray] = []
    n = len(base)
    start = int(np.argmin(inside))
    k = 0
    while k < n:
        i = (start + k) % n
        if not inside[i]:
            out.append(base[i:i + 1])
            k += 1
            continue
        a, b, m = next(r for r in per_range if r[2][i])
        p0 = np.array(overrides.point_at_s(a, base, s_base, lap))
        p1 = np.array(overrides.point_at_s(b, base, s_base, lap))
        for p in (p0, p1):
            d = float(ref.distance(sgeom.Point(p)))
            if d > 30.0:
                raise ValueError(f"{cid}: centerline.snap anchor is {d:.1f} m from the ref centerline (> 30 m)")
        sub = _ref_substring(ref, ref_closed, p0, p1)
        out.append(p0[None, :])
        if len(sub):
            out.append(sub)
        out.append(p1[None, :])
        while k < n and m[(start + k) % n]:
            k += 1
    return _dedupe_closed(np.vstack(out))


def _load_centerline(frame: LocalFrame, cid: str, ov: dict[str, Any], provenance: ProvenanceLog) -> dict[str, Any]:
    cfg = ov.get("centerline") or {}
    source = cfg.get("source", "auto")
    pts, label = _source_polyline(frame, cid, source)
    pts = _dedupe_closed(pts)
    if cfg.get("reverse"):
        pts = pts[::-1].copy()
        label += " (reversed)"
    start_cfg = ov.get("start_line")
    snaps = cfg.get("snap") or []
    if snaps:
        pts = _apply_snaps(frame, cid, pts, snaps, start_cfg)
        label += f" + {len(snaps)} ref snap range(s)"
    assert len(pts) >= 16, f"Missing centerline for {cid}"
    raw_xz, total_len = _resample_closed(pts)
    sigma_m = float(cfg.get("smoothing_sigma", 2.2))
    center_xz = _smooth_closed(raw_xz, sigma_m)
    direction = _direction(center_xz)
    expect = cfg.get("expect")
    if expect and expect != direction:
        raise ValueError(
            f"{cid}: centerline from {label} runs {direction} (signed area, +X east/+Z south) but "
            f"centerline.expect is {expect}; set centerline.reverse or fix the source"
        )
    # Start line: project the control line and re-index so station 0 sits on it.
    seg, cum, lap0 = _closed_cum(center_xz)
    shift = 0.0
    declared = start_cfg is not None
    if declared:
        anchor = {"ll": start_cfg["ll"]}
        if "hint_s" in start_cfg:
            anchor["hint_s"] = start_cfg["hint_s"]
        shift = float(overrides.resolve_s(anchor, frame, center_xz, cum[:-1], lap0))
        center_xz = _roll_closed(center_xz, shift)
    if snaps:
        # Resolve local joins before deriving tangents, kerbs, widths or the lap survey.
        from . import venues
        join = getattr(venues.load(cid), "join_centerline", None)
        if join is not None:
            join(center_xz)
    return {
        "center_xz": center_xz,
        "source": source,
        "label": label,
        "raw_len": total_len,
        "direction": direction,
        "shift_m": shift,
        "shift_stations": shift / (lap0 / len(center_xz)),
        "declared_start": declared,
        "start_ll": list(start_cfg["ll"]) if declared else None,
    }


# ---------------------------------------------------------------------------
# 3. Widths
# ---------------------------------------------------------------------------

def _read_tum(cid: str) -> tuple[Path | None, np.ndarray | None]:
    tum_files = sorted((DATA_DIR / cid).glob("tumftm-*.csv"))
    if not tum_files:
        return None, None
    rows = []
    with tum_files[0].open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 4:
                try:
                    rows.append([float(parts[0]), float(parts[1]), float(parts[2]), float(parts[3])])
                except ValueError:
                    continue
    if len(rows) < 50:
        return tum_files[0], None
    # TUMFTM columns: x_m, y_m, w_tr_right_m, w_tr_left_m
    return tum_files[0], np.asarray(rows, dtype=np.float64)


def _kabsch(P: np.ndarray, Q: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    pc, qc = P.mean(axis=0), Q.mean(axis=0)
    H = (P - pc).T @ (Q - qc)
    U, _, Vt = np.linalg.svd(H)
    d = 1.0 if np.linalg.det(Vt.T @ U.T) >= 0 else -1.0
    R = Vt.T @ np.diag([1.0, d]) @ U.T
    return R, qc - R @ pc


def _icp(P: np.ndarray, tree: cKDTree, dense: np.ndarray, R: np.ndarray, t: np.ndarray, iters: int) -> tuple[np.ndarray, np.ndarray, float]:
    for k in range(iters):
        X = P @ R.T + t
        d, j = tree.query(X)
        keep = d <= max(3.0, float(np.percentile(d, 90))) if k >= 4 else np.ones(len(d), dtype=bool)
        if keep.sum() < 8:
            break
        R, t = _kabsch(P[keep], dense[j[keep]])
    d, _ = tree.query(P @ R.T + t)
    return R, t, float(np.sqrt(np.mean(d * d)))


def _tum_register(xy: np.ndarray, center_xz: np.ndarray) -> dict[str, Any]:
    """Rigid 2D ICP (proper rotation and mirrored variant) of TUM x,y onto the local centreline."""
    closed = np.vstack([center_xz, center_xz[:1]])
    seg = np.hypot(*np.diff(closed, axis=0).T)
    cum = np.concatenate([[0.0], np.cumsum(seg)])
    sd = np.arange(0.0, cum[-1], 0.5)
    dense = np.column_stack([np.interp(sd, cum, closed[:, 0]), np.interp(sd, cum, closed[:, 1])])
    tree = cKDTree(dense)
    coarse = []
    for mirror in (False, True):
        P = xy * np.array([1.0, -1.0 if mirror else 1.0])
        Ps = P[::3]
        for ang in range(0, 360, 20):
            a = math.radians(ang)
            R0 = np.array([[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]])
            t0 = dense.mean(axis=0) - (Ps @ R0.T).mean(axis=0)
            R, t, rms = _icp(Ps, tree, dense, R0, t0, iters=10)
            coarse.append((rms, mirror, ang, R, t))
    coarse.sort(key=lambda c: c[0])
    best = None
    for rms0, mirror, ang, R, t in coarse[:3]:
        P = xy * np.array([1.0, -1.0 if mirror else 1.0])
        R, t, rms = _icp(P, tree, dense, R, t, iters=40)
        if best is None or rms < best["rms"]:
            best = {"rms": rms, "mirror": mirror, "R": R, "t": t, "init_deg": ang}
    P = xy * np.array([1.0, -1.0 if best["mirror"] else 1.0])
    X = P @ best["R"].T + best["t"]
    d, _ = tree.query(X)
    inl = d <= TUM_MATCH_M
    best.update(
        X=X,
        rms_inlier=float(np.sqrt(np.mean(d[inl] ** 2))) if inl.any() else float("inf"),
        inlier_frac=float(inl.mean()),
        p95=float(np.percentile(d, 95)),
        rot_deg=float(math.degrees(math.atan2(best["R"][1, 0], best["R"][0, 0]))),
    )
    return best


def _tum_widths_spatial(arr: np.ndarray, reg: dict[str, Any], center_xz: np.ndarray, fwd_xz: np.ndarray) -> tuple[np.ndarray, np.ndarray, float]:
    X = reg["X"]
    T = np.roll(X, -1, axis=0) - np.roll(X, 1, axis=0)
    # open TUM lines: one-sided differences at the ends
    T[0] = X[1] - X[0]
    T[-1] = X[-1] - X[-2]
    d, j = cKDTree(X).query(center_xz)
    ok = d <= TUM_MATCH_M
    # Physical sides: the fitted transform maps TUM's physical right to ours, so only the travel direction matters.
    same = (T[j, 0] * fwd_xz[:, 0] + T[j, 1] * fwd_xz[:, 1]) > 0
    wr = np.where(same, arr[j, 2], arr[j, 3])
    wl = np.where(same, arr[j, 3], arr[j, 2])
    n = len(center_xz)
    idx = np.arange(n)
    if ok.sum() < max(10, int(0.1 * n)):
        return np.full(n, np.nan), np.full(n, np.nan), float(ok.mean())
    wr = np.interp(idx, idx[ok], wr[ok], period=n)
    wl = np.interp(idx, idx[ok], wl[ok], period=n)
    hw_r = gaussian_filter1d(np.clip(wr, 3.8, 12.0), sigma=3.0, mode="wrap")
    hw_l = gaussian_filter1d(np.clip(wl, 3.8, 12.0), sigma=3.0, mode="wrap")
    return hw_l, hw_r, float(ok.mean())


def _tum_widths_fraction(arr: np.ndarray, frac: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Legacy lap-fraction mapping (station k at fraction k/n of the un-rolled lap)."""
    t_s = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff(arr[:, 0]), np.diff(arr[:, 1])))])
    t_frac = t_s / max(1e-6, t_s[-1])
    wr = np.clip(np.interp(frac, t_frac, arr[:, 2]), 3.8, 12.0)
    wl = np.clip(np.interp(frac, t_frac, arr[:, 3]), 3.8, 12.0)
    return gaussian_filter1d(wl, sigma=3.0, mode="wrap"), gaussian_filter1d(wr, sigma=3.0, mode="wrap")


def _local_polygon(frame: LocalFrame, poly: Any) -> Any:
    def tf(p: sgeom.Polygon) -> sgeom.Polygon:
        ex = _ll_to_xz(frame, np.asarray(p.exterior.coords)[:, :2])
        holes = [_ll_to_xz(frame, np.asarray(r.coords)[:, :2]) for r in p.interiors]
        return sgeom.Polygon(ex, holes)

    if poly.geom_type == "Polygon":
        return tf(poly)
    return sgeom.MultiPolygon([tf(p) for p in poly.geoms])


def _ray_widths(boundary: Any, center_xz: np.ndarray, hw_l: np.ndarray, hw_r: np.ndarray) -> tuple[np.ndarray, np.ndarray, bool]:
    """Legacy perpendicular ray casting against a road boundary (every 3rd station, 3.4-13 m hits)."""
    n = len(center_xz)
    fwd = np.roll(center_xz, -1, axis=0) - np.roll(center_xz, 1, axis=0)
    fwd /= np.maximum(1e-6, np.hypot(fwd[:, 0], fwd[:, 1]))[:, None]
    rvec = np.column_stack([-fwd[:, 1], fwd[:, 0]])
    measured_l = np.full(n, np.nan)
    measured_r = np.full(n, np.nan)
    for i in range(0, n, 3):
        p = center_xz[i]
        rv = rvec[i]
        for sign, out_arr in ((-1.0, measured_l), (1.0, measured_r)):
            hit = sgeom.LineString([p, p + rv * sign * 16.0]).intersection(boundary)
            if not hit.is_empty:
                d = sgeom.Point(p).distance(hit)
                if 3.4 <= d <= 13.0:
                    out_arr[i] = d
    used = False
    idx = np.arange(n)
    good_l = np.isfinite(measured_l)
    if good_l.sum() > n * 0.15:
        hw_l = gaussian_filter1d(np.interp(idx, idx[good_l], measured_l[good_l], period=n), sigma=4.0, mode="wrap")
        used = True
    good_r = np.isfinite(measured_r)
    if good_r.sum() > n * 0.15:
        hw_r = gaussian_filter1d(np.interp(idx, idx[good_r], measured_r[good_r], period=n), sigma=4.0, mode="wrap")
        used = True
    return hw_l, hw_r, used


def _read_surface(cid: str) -> tuple[Any, np.ndarray | None]:
    """Largest road_surface polygon and optional pit LineString (lon/lat) from <cid>.surface.geojson."""
    surf_path = RESOURCES_DIR / f"{cid}.surface.geojson"
    surface_poly = None
    pit_ll = None
    if surf_path.is_file():
        gj = json.loads(surf_path.read_text(encoding="utf-8"))
        for feat in gj.get("features", []):
            props = feat.get("properties") or {}
            geom = feat.get("geometry") or {}
            gtype = geom.get("type")
            kind = str(props.get("kind", props.get("role", props.get("type", "")))).lower()
            name = str(props.get("name", "")).lower()
            if gtype == "LineString" and ("pit" in kind or "pit" in name):
                pit_ll = np.asarray(geom["coordinates"], dtype=np.float64)[:, :2]
            elif gtype in ("Polygon", "MultiPolygon") and ("surface" in kind or "asphalt" in kind or "road" in kind or surface_poly is None):
                try:
                    g = sgeom.shape(geom)
                    if g.is_valid and (surface_poly is None or g.area > surface_poly.area):
                        surface_poly = g
                except Exception:
                    pass
    return surface_poly, pit_ll


def _compute_widths(
    frame: LocalFrame,
    cid: str,
    ov: dict[str, Any],
    cl: dict[str, Any],
    center_xz: np.ndarray,
    fwd_xz: np.ndarray,
    resolver: overrides.Resolver,
    surface_poly: Any,
) -> dict[str, Any]:
    cfg = ov.get("widths") or {}
    n = len(center_xz)
    default_hw = float(cfg.get("default_half_m", 6.8))
    hw_l = np.full(n, default_hw, dtype=np.float64)
    hw_r = np.full(n, default_hw, dtype=np.float64)
    source = cfg.get("source", "auto")
    reg_mode = cfg.get("tum_registration", "spatial")
    label = "default_half_m"
    conf = 0.72
    measured = False
    tum_info: dict[str, Any] = {}
    tum_path, tum_arr = _read_tum(cid)

    use_tum = (source == "tumftm") or (source == "auto" and tum_path is not None)
    if source == "tumftm" and tum_arr is None:
        raise ValueError(f"{cid}: widths.source=tumftm but no usable data/{cid}/tumftm-*.csv")
    if use_tum and tum_arr is not None:
        frac = ((np.arange(n) + cl["shift_stations"]) % n) / n
        done = False
        if reg_mode == "spatial":
            reg = _tum_register(tum_arr[:, :2], center_xz)
            tum_info = {
                "file": tum_path.name,
                "method": "spatial",
                "rmsM": round(reg["rms"], 3),
                "rmsInlierM": round(reg["rms_inlier"], 3),
                "inlierFraction": round(reg["inlier_frac"], 3),
                "p95M": round(reg["p95"], 3),
                "mirror": bool(reg["mirror"]),
                "rotationDeg": round(reg["rot_deg"], 3),
            }
            if reg["rms_inlier"] <= TUM_MAX_RMS_M and reg["inlier_frac"] >= 0.6:
                l, r, matched = _tum_widths_spatial(tum_arr, reg, center_xz, fwd_xz)
                tum_info["stationsMatched"] = round(matched, 3)
                if np.isfinite(l).all():
                    hw_l, hw_r = l, r
                    done = True
                    label = f"{tum_path.name} (TUMFTM widths, spatial ICP RMS {reg['rms']:.2f} m)"
            if not done:
                tum_info["method"] = "fraction (spatial registration rejected)"
        if not done:
            hw_l, hw_r = _tum_widths_fraction(tum_arr, frac)
            tum_info.setdefault("file", tum_path.name)
            tum_info["method"] = tum_info.get("method", "fraction")
            label = f"{tum_path.name} (TUMFTM widths, lap-fraction mapping)"
        measured = True
        conf = 0.93 if done else 0.8
    elif (source == "surface" or (source == "auto" and tum_path is None)) and surface_poly is not None:
        hw_l, hw_r, used = _ray_widths(_local_polygon(frame, surface_poly).boundary, center_xz, hw_l, hw_r)
        if used:
            label = f"{cid}.surface.geojson (measured polygon boundary rays)"
            conf = 0.90
            measured = True
    elif source == "surface":
        raise ValueError(f"{cid}: widths.source=surface but {cid}.surface.geojson has no road polygon")
    elif source == "ref":
        feats = _ref_features(cid, ("road_edge", "edge", "road_surface", "surface"))
        geoms = []
        for f in feats:
            g = f.get("geometry") or {}
            if g.get("type") in ("Polygon", "MultiPolygon"):
                geoms.append(_local_polygon(frame, sgeom.shape(g)).boundary)
            for ln in _geom_lines(g):
                geoms.append(sgeom.LineString(_ll_to_xz(frame, ln)))
        if not geoms:
            raise ValueError(f"{cid}: widths.source=ref needs role=road_edge lines or a role=road_surface polygon in the ref file")
        hw_l, hw_r, used = _ray_widths(shapely.union_all(geoms), center_xz, hw_l, hw_r)
        if used:
            label = f"circuits/{cid}.ref.geojson (edge rays)"
            conf = 0.92
            measured = True

    scale = float(cfg.get("scale", 1.0))
    if measured and abs(scale - 1.0) > 1e-9:
        hw_l = hw_l * scale
        hw_r = hw_r * scale
        label += f" x{scale:g}"
    for rng in cfg.get("ranges") or []:
        m = resolver.mask([rng])
        w = np.maximum(m.astype(np.float64), gaussian_filter1d(m.astype(np.float64), sigma=1.5, mode="wrap"))
        if "left_m" in rng:
            hw_l = hw_l * (1 - w) + float(rng["left_m"]) * w
        if "right_m" in rng:
            hw_r = hw_r * (1 - w) + float(rng["right_m"]) * w
    if cfg.get("ranges"):
        label += f" + {len(cfg['ranges'])} override range(s)"
    return {"hw_l": hw_l, "hw_r": hw_r, "label": label, "confidence": conf, "tum": tum_info}


# ---------------------------------------------------------------------------
# 4. Tunnels, bridges, crossings and escape openings
# ---------------------------------------------------------------------------

def _flag_spans(flags: Any) -> list[tuple[str, float, float]]:
    out = []
    for fl in flags or []:
        if not isinstance(fl, dict):
            continue
        between = fl.get("between")
        a, b = (0.0, 1.0) if not between else (float(between[0]), float(between[1]))
        for v in fl.get("values") or []:
            out.append((str(v), a, b))
    return out


def _level_at(rules: Any, frac: float) -> int | None:
    for r in rules or []:
        if not isinstance(r, dict) or r.get("value") is None:
            continue
        between = r.get("between")
        if not between or float(between[0]) - 1e-6 <= frac <= float(between[1]) + 1e-6:
            return int(r["value"])
    return None


def _primary_name(names: Any) -> str:
    if isinstance(names, dict):
        return str(names.get("primary") or "")
    return ""


def _scan_overture(
    frame: LocalFrame,
    cid: str,
    center_xz: np.ndarray,
    fwd_xz: np.ndarray,
    right_xz: np.ndarray,
    station_s: np.ndarray,
    lap: float,
    hw_l: np.ndarray,
    hw_r: np.ndarray,
) -> dict[str, Any]:
    """Classify Overture tunnel/bridge segments against the centreline and find crossing streets."""
    n = len(center_xz)
    out: dict[str, Any] = {
        "tunnel": np.zeros(n, dtype=bool),
        "bridge": np.zeros(n, dtype=bool),
        "crossings": [],
        "open_left": np.zeros(n, dtype=bool),
        "open_right": np.zeros(n, dtype=bool),
        "openings": 0,
        "parallel_tunnel_m": 0.0,
        "parallel_bridge_m": 0.0,
    }
    seg_path = DATA_DIR / cid / "segment.parquet"
    if not seg_path.is_file():
        return out
    tree = cKDTree(center_xz)
    ring = sgeom.LineString(np.vstack([center_xz, center_xz[:1]]))
    left_pts = center_xz - right_xz * (hw_l[:, None] + 2.4)
    right_pts = center_xz + right_xz * (hw_r[:, None] + 2.4)
    left_tree = cKDTree(left_pts)
    right_tree = cKDTree(right_pts)
    names = set(pq.read_schema(seg_path).names)
    cols = [c for c in ("id", "subtype", "class", "names", "road_flags", "rail_flags", "level_rules", "geometry") if c in names]
    rows = pq.read_table(seg_path, columns=cols).to_pylist()

    for row in rows:
        cls = (row.get("class") or "").lower()
        subtype = (row.get("subtype") or "road").lower()
        road_flags = _flag_spans(row.get("road_flags"))
        all_flags = road_flags + _flag_spans(row.get("rail_flags"))
        road_flag_vals = {v for v, _, _ in road_flags}
        g = wkb.loads(row["geometry"])
        lines = [g] if g.geom_type == "LineString" else (list(g.geoms) if g.geom_type == "MultiLineString" else [])
        for ln in lines:
            coords = np.asarray(ln.coords, dtype=np.float64)
            if len(coords) < 2:
                continue
            pts = _ll_to_xz(frame, coords[:, :2])
            local = sgeom.LineString(pts)
            if local.length < 0.5:
                continue
            probe, _ = _densify(local, 4.0)
            if float(tree.query(probe)[0].min()) > 14.0:
                continue

            # Branching escape/access streets that cross a barrier line (legacy rule, unchanged).
            if cls in DRIVABLE and "is_tunnel" not in road_flag_vals and "is_bridge" not in road_flag_vals:
                d_center, _ = tree.query(pts)
                if d_center.min() < 12.0 and d_center.max() > 16.0:
                    for j in range(len(pts) - 1):
                        a, b = pts[j], pts[j + 1]
                        seg_l = float(np.hypot(b[0] - a[0], b[1] - a[1]))
                        if seg_l < 0.5:
                            continue
                        steps = max(2, int(seg_l / 2.0))
                        sp = a + (b - a) * np.linspace(0, 1, steps)[:, None]
                        dl, il = left_tree.query(sp)
                        dr, ir = right_tree.query(sp)
                        dir_v = (b - a) / seg_l
                        for dists_side, idxs_side, open_arr in ((dl, il, out["open_left"]), (dr, ir, out["open_right"])):
                            hit = dists_side < 3.2
                            if hit.any():
                                for idx in np.unique(idxs_side[hit]):
                                    tang = center_xz[(idx + 1) % n] - center_xz[(idx - 1) % n]
                                    tang = tang / max(1e-6, float(np.hypot(tang[0], tang[1])))
                                    if abs(dir_v[0] * tang[0] + dir_v[1] * tang[1]) < 0.88:
                                        for o in range(-2, 3):
                                            open_arr[(idx + o) % n] = True
                                        out["openings"] += 1

            for flag, key in (("is_tunnel", "tunnel"), ("is_bridge", "bridge")):
                spans = [(a, b) for v, a, b in all_flags if v == flag]
                if not spans:
                    continue
                for a, b in spans:
                    sub = local if (a <= 1e-6 and b >= 1 - 1e-6) else sops.substring(local, a, b, normalized=True)
                    if sub.is_empty or sub.geom_type != "LineString" or sub.length < 0.5:
                        continue
                    P, D = _densify(sub, STATION_M)
                    dd, ii = tree.query(P)
                    rel = P - center_xz[ii]
                    lat = np.abs(rel[:, 0] * right_xz[ii, 0] + rel[:, 1] * right_xz[ii, 1])
                    cosang = np.abs(D[:, 0] * fwd_xz[ii, 0] + D[:, 1] * fwd_xz[ii, 1])
                    # (a) parallel runs mark the track itself (drivable roads only)
                    if subtype == "road" and cls in DRIVABLE:
                        q = (cosang >= PARALLEL_COS) & (lat <= PARALLEL_LATERAL_M) & (dd <= PARALLEL_LATERAL_M + 1.5)
                        k = 0
                        while k < len(q):
                            if not q[k]:
                                k += 1
                                continue
                            k1 = k
                            while k1 + 1 < len(q) and q[k1 + 1]:
                                k1 += 1
                            s_unw = np.unwrap(station_s[ii[k:k1 + 1]], period=lap)
                            ext = float(s_unw.max() - s_unw.min())
                            if ext >= PARALLEL_MIN_OVERLAP_M:
                                out[key] |= _ring_mask(station_s, float(s_unw.min()) % lap, float(s_unw.max()) % lap)
                                out[f"parallel_{key}_m"] += ext
                            k = k1 + 1
                    # (b) crossings: proper intersections with the centreline at an angle
                    inter = sub.intersection(ring)
                    if inter.is_empty:
                        continue
                    pts_x = [p for p in getattr(inter, "geoms", [inter]) if p.geom_type == "Point"]
                    for p in pts_x:
                        _, i = tree.query([p.x, p.y])
                        t_sub = float(sub.project(p))
                        q0 = sub.interpolate(max(0.0, t_sub - 1.5))
                        q1 = sub.interpolate(min(sub.length, t_sub + 1.5))
                        dv = np.array([q1.x - q0.x, q1.y - q0.y])
                        dv /= max(1e-9, float(np.hypot(*dv)))
                        if abs(float(dv @ fwd_xz[i])) >= PARALLEL_COS:
                            continue
                        level = _level_at(row.get("level_rules"), float(local.project(p, normalized=True)))
                        relation = "over" if flag == "is_bridge" else "under"
                        if level is not None and level != 0:
                            relation = "over" if level > 0 else "under"
                        tangent_s = float(station_s[i])
                        out["crossings"].append({
                            "s": round(tangent_s, 2),
                            "station": int(i),
                            "kind": key,
                            "relation": relation,
                            "yaw_deg": round(math.degrees(math.atan2(dv[1], dv[0])), 2),
                            "level": level,
                            "class": cls,
                            "subtype": subtype,
                            "name": _primary_name(row.get("names")),
                            "id": row.get("id"),
                            "xz": [round(float(p.x), 2), round(float(p.y), 2)],
                        })
    out["crossings"].sort(key=lambda c: (c["s"], str(c["id"])))
    return out


def _escape_openings(
    frame: LocalFrame,
    ov: dict[str, Any],
    center_xz: np.ndarray,
    right_xz: np.ndarray,
    hw_l: np.ndarray,
    hw_r: np.ndarray,
) -> tuple[list[tuple[str, Any, bool]], np.ndarray, np.ndarray]:
    n = len(center_xz)
    open_l = np.zeros(n, dtype=bool)
    open_r = np.zeros(n, dtype=bool)
    left_pts = center_xz - right_xz * (hw_l[:, None] + 2.4)
    right_pts = center_xz + right_xz * (hw_r[:, None] + 2.4)
    polys: list[tuple[str, Any, bool]] = []
    for k, eo in enumerate(ov.get("escape_openings") or []):
        if "polygon_ll" in eo:
            ring = _ll_to_xz(frame, np.asarray(eo["polygon_ll"], dtype=np.float64))
            poly = sgeom.Polygon(ring).buffer(0)
        else:
            x0, z0, x1, z1 = (float(v) for v in eo["local_box"])
            poly = sgeom.box(min(x0, x1), min(z0, z1), max(x0, x1), max(z0, z1))
        side = eo.get("side", "both")
        name = eo.get("name") or f"escape opening {k + 1}"
        polys.append((name, poly, bool(eo.get("pave", False))))
        in_l = shapely.contains_xy(poly, left_pts[:, 0], left_pts[:, 1])
        in_r = shapely.contains_xy(poly, right_pts[:, 0], right_pts[:, 1])
        if side in ("left", "both"):
            open_l |= in_l
        if side in ("right", "both"):
            open_r |= in_r
    return polys, open_l, open_r


def _explicit_tunnel_spans(ov: dict[str, Any], resolver: overrides.Resolver, station_s: np.ndarray, hw_l: np.ndarray, hw_r: np.ndarray) -> list[dict[str, Any]]:
    spans = []
    for k, sp in enumerate((ov.get("tunnels") or {}).get("spans") or []):
        s0, s1 = resolver.range(sp)
        m = _ring_mask(station_s, s0, s1)
        if not m.any():
            continue
        r = _runs(m)[0] if len(_runs(m)) == 1 else max(_runs(m), key=lambda rr: _run_len(rr[0], rr[1], len(m)))
        spans.append({
            "s0": round(s0, 2),
            "s1": round(s1, 2),
            "i0": int(r[0]),
            "i1": int(r[1]),
            "length_m": round(overrides.range_length(s0, s1, resolver.lap), 2),
            "name": sp.get("name") or f"tunnel {k + 1}",
            "shell": bool(sp.get("shell", True)),
            "shell_half_width_m": float(sp["shell_half_width_m"]) if "shell_half_width_m" in sp else
            round(float(max(hw_l[m].max(), hw_r[m].max())) + 1.5, 2),
            "max_grade_pct": sp.get("max_grade_pct"),
            "explicit": True,
            "_mask": m,
        })
    return spans


def _auto_spans(mask: np.ndarray, station_s: np.ndarray, lap: float, kind: str) -> list[dict[str, Any]]:
    out = []
    n = len(mask)
    for i0, i1 in _runs(mask):
        s0, s1 = float(station_s[i0]), float(station_s[i1])
        out.append({
            "s0": round(s0, 2), "s1": round(s1, 2), "i0": int(i0), "i1": int(i1),
            "length_m": round(_run_len(i0, i1, n) * lap / n, 2),
            "name": f"auto {kind} {len(out) + 1}", "shell": kind == "tunnel", "explicit": False,
        })
    return out


# ---------------------------------------------------------------------------
# 5. Elevation
# ---------------------------------------------------------------------------

def _interp_zone(y: np.ndarray, station_s: np.ndarray, lap: float, s_a: float, s_b: float, margin: float = PORTAL_MARGIN_M) -> tuple[np.ndarray, float, float]:
    """Linearly bridge y across [s_a - margin, s_b + margin] from robust roadbed anchors outside it.

    Each anchor is a line fitted to the profile over PORTAL_WINDOW_M beyond the zone end, evaluated at the
    end, with upward outliers (portal fill, roofs and decks only ever bias upward) trimmed. Each end moves
    further out, up to PORTAL_MAX_EXTRA_M, while the station just outside still sits more than 1 m above
    its anchor.
    """
    def anchor(edge: float, direction: float) -> float:
        d = ((station_s - edge) * direction) % lap
        sel = d <= PORTAL_WINDOW_M
        if sel.sum() < 3:
            return float(np.interp(edge % lap, station_s, y, period=lap))
        dd, yy = d[sel], y[sel]
        keep = np.ones(len(dd), dtype=bool)
        for _ in range(3):
            if keep.sum() < 3:
                break
            beta, alpha = np.polyfit(dd[keep], yy[keep], 1)
            resid = yy - (alpha + beta * dd)
            new_keep = resid <= 0.5
            if new_keep.sum() < 3 or (new_keep == keep).all():
                break
            keep = new_keep
        beta, alpha = np.polyfit(dd[keep], yy[keep], 1) if keep.sum() >= 3 else (0.0, float(np.median(yy)))
        return float(alpha)

    a, b = s_a - margin, s_b + margin
    ya, yb = anchor(a, -1.0), anchor(b, 1.0)
    for side in (-1.0, 1.0):
        extra = 0.0
        while extra < PORTAL_MAX_EXTRA_M:
            edge = a if side < 0 else b
            near = ((station_s - edge) * side) % lap <= STATION_M
            ref = ya if side < 0 else yb
            if near.any() and float(y[near].max()) > ref + 1.0:
                if side < 0:
                    a -= STATION_M
                    ya = anchor(a, -1.0)
                else:
                    b += STATION_M
                    yb = anchor(b, 1.0)
                extra += STATION_M
            else:
                break
    span = (b - a) % lap
    t = (station_s - a) % lap
    zone = t <= span
    y[zone] = ya + (yb - ya) * (t[zone] / max(1e-6, span))
    return zone, a % lap, b % lap


def _clamp_grade(y: np.ndarray, seg_d: np.ndarray, lim: np.ndarray, iters: int = 4000) -> np.ndarray:
    """Iterative symmetric slope limiting on a closed profile: |y[i+1] - y[i]| <= lim[i] * seg_d[i]."""
    if not np.isfinite(lim).any():
        return y
    cap = np.where(np.isfinite(lim), lim * seg_d, np.inf)
    y = y.copy()
    for _ in range(iters):
        d = np.roll(y, -1) - y
        ex = d - np.clip(d, -cap, cap)
        if float(np.abs(ex).max()) < 1e-4:
            break
        y += 0.5 * ex - 0.5 * np.roll(ex, 1)
    return y


def _find_self_crossings(center_xz: np.ndarray, min_sep: int = 150) -> list[tuple[int, int, np.ndarray]]:
    """Segment pairs (i, j), i < j, of the closed centreline that properly intersect (figure-of-eight)."""
    n = len(center_xz)
    tree = cKDTree(center_xz)
    found = []
    for i, j in sorted(tree.query_pairs(12.0)):
        sep = min(abs(i - j), n - abs(i - j))
        if sep <= min_sep:
            continue
        for a in (i - 1, i):
            for b in (j - 1, j):
                p1, p2 = center_xz[a % n], center_xz[(a + 1) % n]
                q1, q2 = center_xz[b % n], center_xz[(b + 1) % n]
                r, s = p2 - p1, q2 - q1
                den = r[0] * s[1] - r[1] * s[0]
                if abs(den) < 1e-9:
                    continue
                qp = q1 - p1
                t = (qp[0] * s[1] - qp[1] * s[0]) / den
                u = (qp[0] * r[1] - qp[1] * r[0]) / den
                if 0 <= t < 1 and 0 <= u < 1:
                    found.append((a % n, b % n, p1 + t * r))
    # one entry per crossing point
    out: list[tuple[int, int, np.ndarray]] = []
    for a, b, p in sorted(found, key=lambda f: (min(f[0], f[1]), max(f[0], f[1]))):
        lo, hi = min(a, b), max(a, b)
        if not any(np.hypot(*(p - q[2])) < 5.0 for q in out):
            out.append((lo, hi, p))
    return out


def _lower_footprint_max_y(y: np.ndarray, center_xz: np.ndarray, station_s: np.ndarray, lap: float,
                           hw_l: np.ndarray, hw_r: np.ndarray, up: int, lo: int) -> tuple[float, float]:
    """Highest LOWER-road centre Y under the upper deck's plan footprint, and the crossing angle (deg).

    The deck clearance (top to top) must hold over the whole overlap parallelogram, not only at the crossing point:
    a 4 % lower-road grade under a 56 deg skew (Suzuka) otherwise loses ~0.45 m at the far corner."""
    n = len(center_xz)

    def tan(i: int) -> np.ndarray:
        v = center_xz[(i + 1) % n] - center_xz[(i - 1) % n]
        return v / max(float(np.hypot(*v)), 1e-9)

    tu, tl = tan(up), tan(lo)
    sin_t = max(abs(float(tu[0] * tl[1] - tu[1] * tl[0])), 0.25)
    cos_t = abs(float(tu @ tl))
    w_up = float(hw_l[up] + hw_r[up]) + 1.2          # deck underside ribbon is 0.6 m wider each side
    w_lo = float(hw_l[lo] + hw_r[lo])
    reach = 0.5 * w_up / sin_t + 0.5 * w_lo * cos_t / sin_t + 2.0
    m = _circ_dist(station_s, float(station_s[lo]), lap) <= reach
    return float(y[m].max()) if m.any() else float(y[lo]), float(np.degrees(np.arcsin(min(1.0, sin_t))))


def _raise_deck(y: np.ndarray, station_s: np.ndarray, lap: float, s_c: float, half: float, deck_y: float, grade: float) -> tuple[np.ndarray, float, float]:
    """Flat deck at deck_y over s_c +/- half with grade-limited ramps (raise only)."""
    d = _circ_dist(station_s, s_c, lap)
    cone = deck_y - grade * np.maximum(0.0, d - half)
    raised = np.maximum(y, cone)
    bump = gaussian_filter1d(raised - y, sigma=2.0, mode="wrap")
    out = y + np.maximum(bump, 0.0)
    flat = d <= half
    out[flat] = np.maximum(out[flat], deck_y)
    reach = d[raised > y + 1e-3]
    ext = float(reach.max()) if reach.size else half
    return out, (s_c - ext) % lap, (s_c + ext) % lap


def _elevation(
    cid: str,
    ov: dict[str, Any],
    elev: ElevationModel,
    lidar: LidarProduct | None,
    center_xz: np.ndarray,
    station_s: np.ndarray,
    seg_d: np.ndarray,
    lap: float,
    hw_l: np.ndarray,
    hw_r: np.ndarray,
    explicit_spans: list[dict[str, Any]],
    resolver: overrides.Resolver,
    frame: LocalFrame,
) -> dict[str, Any]:
    cfg = ov.get("elevation") or {}
    bridges = ov.get("bridges") or {}
    n = len(center_xz)
    notes: dict[str, Any] = {}
    # Undo any offset a previous call left on the shared model, then pick the base.
    raw = elev.sample(center_xz[:, 0], center_xz[:, 1]) + float(getattr(elev, "base_offset_m", 0.0) or 0.0)
    raw = np.where(np.isfinite(raw), raw, np.nan)
    if not np.isfinite(raw).all():
        idx = np.arange(n)
        ok = np.isfinite(raw)
        raw = np.interp(idx, idx[ok], raw[ok], period=n) if ok.any() else np.zeros(n)
    excl = np.zeros(n, dtype=bool)
    for sp in explicit_spans:
        excl |= sp["_mask"]
    base_vals = raw[~excl] if (~excl).any() else raw
    base_mode = cfg.get("base", "p2")
    if base_mode == "p2":
        base = float(np.percentile(base_vals, 2))
    elif base_mode == "sea_level":
        min_road = float(np.min(base_vals))
        base = (min_road - 2.2) if min_road < 2.2 else 0.0
    else:
        base = 0.0
    elev.base_offset_m = base
    y = raw - base
    notes["base"] = {"mode": base_mode, "offsetM": round(base, 3)}

    thr = cfg.get("suppress_above_m")
    if thr is not None:
        hit = y > float(thr)
        if hit.any() and (~hit).sum() > 20:
            idx = np.arange(n)
            y[hit] = np.interp(idx[hit], idx[~hit], y[~hit], period=n)
            notes["suppressedStations"] = int(hit.sum())

    # Declared decks: the DTM/DSM under a deck is the ground (or the other branch); bridge the lower roads.
    crossings_cfg = bridges.get("crossover")
    deck_plans: list[dict[str, Any]] = []
    if crossings_cfg is not None:
        clearance = float(crossings_cfg["clearance_m"])
        upper_rng = crossings_cfg.get("upper")
        upper_mask = resolver.mask([upper_rng]) if upper_rng is not None else None
        xs = _find_self_crossings(center_xz)
        if not xs:
            raise ValueError(f"{cid}: bridges.crossover is declared but the centerline does not cross itself")
        for i, j, p in xs:
            if upper_mask is not None:
                if upper_mask[j] and not upper_mask[i]:
                    up, lo = j, i
                elif upper_mask[i] and not upper_mask[j]:
                    up, lo = i, j
                else:
                    raise ValueError(f"{cid}: bridges.crossover.upper must contain exactly one branch of the crossing at station {i}/{j}")
            else:
                up, lo = j, i  # legacy rule: the later branch is the upper deck
            half_lo = 0.5 * float(hw_l[up] + hw_r[up]) + 4.0
            _interp_zone(y, station_s, lap, float(station_s[lo]) - half_lo, float(station_s[lo]) + half_lo, margin=8.0)
            deck_len = max(24.0, float(hw_l[lo] + hw_r[lo]) + 12.0)
            deck_plans.append({"kind": "crossover", "up": up, "lo": lo, "clearance": clearance, "deck_len": deck_len, "parapet": True, "xz": p})
    for k, tob in enumerate(bridges.get("track_on_bridge") or []):
        s0, s1 = resolver.range(tob)
        mask = _ring_mask(station_s, s0, s1)
        rl = overrides.range_length(s0, s1, lap)
        over = tob.get("over")
        lower_y = None
        lower_s = None
        lower_station = None
        if isinstance(over, list):
            ox, oz = frame.lonlat_to_xz(float(over[0]), float(over[1]))
            lower_y = float(elev.sample(np.array([ox]), np.array([oz]))[0])
            cand = np.flatnonzero(mask)
            c = cand[np.argmin(np.hypot(center_xz[cand, 0] - ox, center_xz[cand, 1] - oz))]
            s_c = float(station_s[c])
        elif over is not None:
            lower_s = resolver.s(over)
            lower_station = overrides.station_at(lower_s, station_s)
            p = center_xz[lower_station]
            cand = np.flatnonzero(mask)
            c = cand[np.argmin(np.hypot(center_xz[cand, 0] - p[0], center_xz[cand, 1] - p[1]))]
            s_c = float(station_s[c])
            half_lo = 0.5 * float(hw_l[c] + hw_r[c]) + 4.0
            _interp_zone(y, station_s, lap, lower_s - half_lo, lower_s + half_lo, margin=8.0)
        else:
            s_c = (s0 + 0.5 * rl) % lap
        # the deck itself: abutment-to-abutment straight line over the declared range
        _interp_zone(y, station_s, lap, s0, s0 + rl, margin=0.0)
        deck_plans.append({
            "kind": "track_on_bridge", "s0": s0, "s1": s1, "s_c": s_c, "clearance": tob.get("clearance_m"),
            "deck_len": float(tob.get("deck_len_m", min(rl, 40.0))), "parapet": bool(tob.get("parapet", True)),
            "lower_y_ll": lower_y, "lower_s": lower_s, "lower_station": lower_station, "index": k,
        })

    # Explicit tunnels: interpolate the roadbed between anchors well outside each portal.
    for sp in explicit_spans:
        zone, a, b = _interp_zone(y, station_s, lap, float(sp["s0"]), float(sp["s0"]) + float(sp["length_m"]))
        sp["interp_s0"], sp["interp_s1"] = round(a, 2), round(b, 2)
    if explicit_spans:
        notes["tunnelInterpolation"] = [{"name": sp["name"], "s0": sp["interp_s0"], "s1": sp["interp_s1"]} for sp in explicit_spans]

    sigma_m = cfg.get("smoothing_sigma")
    if sigma_m is None:
        sigma_m = LEGACY_SMOOTH_LIDAR_M if lidar is not None else LEGACY_SMOOTH_DSM_M
    sigma_m = float(sigma_m)
    center_y = gaussian_filter1d(y, sigma=sigma_m / STATION_M, mode="wrap") if sigma_m > 0 else y.copy()
    notes["smoothingSigmaM"] = sigma_m

    cps = cfg.get("control_points") or []
    if cps:
        y0 = float(center_y[0])
        s_k = np.array([resolver.s(cp["at"]) for cp in cps])
        tgt = np.array([float(cp["y_m"]) + (y0 if cp.get("ref", "abs") == "start" else 0.0) for cp in cps])
        cur = np.interp(s_k, station_s, center_y, period=lap)
        corr = tgt - cur
        if len(s_k) > 1:
            dmat = _circ_dist(s_k[:, None], s_k[None, :], lap)
            nn = np.where(np.eye(len(s_k), dtype=bool), np.inf, dmat).min()
            sig = float(np.clip(0.45 * nn, 25.0, 150.0))
        else:
            sig = 150.0
        G = np.exp(-0.5 * (_circ_dist(s_k[:, None], s_k[None, :], lap) / sig) ** 2)
        w = np.linalg.solve(G + 1e-9 * np.eye(len(s_k)), corr)
        center_y = center_y + (np.exp(-0.5 * (_circ_dist(station_s[:, None], s_k[None, :], lap) / sig) ** 2) @ w)
        notes["controlPoints"] = [{"s": round(float(s), 2), "correctionM": round(float(c), 3)} for s, c in zip(s_k, corr)]

    g_global = cfg.get("max_grade_pct")
    ramp_grade = min(DEFAULT_RAMP_GRADE_PCT, float(g_global)) / 100.0 if g_global is not None else DEFAULT_RAMP_GRADE_PCT / 100.0
    deck_spans: list[dict[str, Any]] = []
    for plan in deck_plans:
        if plan["kind"] == "crossover":
            up, lo = plan["up"], plan["lo"]
            s_up = float(station_s[up])
            y_lo = float(center_y[lo])
            y_lo_max, angle = _lower_footprint_max_y(center_y, center_xz, station_s, lap, hw_l, hw_r, up, lo)
            deck_y = max(float(center_y[up]), y_lo_max + plan["clearance"])
            notes.setdefault("decks", []).append({"kind": "crossover", "lowerY": round(y_lo, 3), "lowerYMaxFootprint": round(y_lo_max, 3),
                                                  "crossingAngleDeg": round(angle, 1), "deckY": round(deck_y, 3)})
            half = 0.5 * plan["deck_len"]
            center_y, r0, r1 = _raise_deck(center_y, station_s, lap, s_up, half, deck_y, ramp_grade)
            deck_spans.append({
                "kind": "crossover", "s0": round((s_up - half) % lap, 2), "s1": round((s_up + half) % lap, 2),
                "flat_s0": round((s_up - half) % lap, 2), "flat_s1": round((s_up + half) % lap, 2),
                "ramp_s0": round(r0, 2), "ramp_s1": round(r1, 2),
                "deck_y": round(deck_y, 3), "clearance_m": plan["clearance"], "deck_len_m": round(plan["deck_len"], 2),
                "parapet": True, "lower_s": round(float(station_s[lo]), 2), "lower_station": int(lo), "lower_y": round(y_lo, 3),
                "xz": [round(float(plan["xz"][0]), 2), round(float(plan["xz"][1]), 2)],
            })
        else:
            s_c = plan["s_c"]
            half = 0.5 * plan["deck_len"]
            lower_y = plan["lower_y_ll"]
            if plan["lower_station"] is not None:
                lower_y = float(center_y[plan["lower_station"]])
            deck_y = float(np.interp(s_c, station_s, center_y, period=lap))
            if plan["lower_station"] is not None:
                c_up = overrides.station_at(s_c, station_s)
                lower_max, _ang = _lower_footprint_max_y(center_y, center_xz, station_s, lap, hw_l, hw_r, c_up, int(plan["lower_station"]))
            else:
                lower_max = lower_y
            if plan["clearance"] is not None and lower_y is not None:
                deck_y = max(deck_y, float(lower_max) + float(plan["clearance"]))
                center_y, _, _ = _raise_deck(center_y, station_s, lap, s_c, half, deck_y, ramp_grade)
            deck_spans.append({
                "kind": "track_on_bridge", "s0": round(plan["s0"], 2), "s1": round(plan["s1"], 2),
                "flat_s0": round((s_c - half) % lap, 2), "flat_s1": round((s_c + half) % lap, 2),
                "deck_y": round(deck_y, 3), "clearance_m": plan["clearance"], "deck_len_m": round(plan["deck_len"], 2),
                "parapet": plan["parapet"], "lower_s": None if plan["lower_s"] is None else round(plan["lower_s"], 2),
                "lower_station": plan["lower_station"], "lower_y": None if lower_y is None else round(lower_y, 3),
            })

    lim = np.full(n, np.inf)
    if g_global is not None:
        lim[:] = float(g_global) / 100.0
    for sp in explicit_spans:
        if sp.get("max_grade_pct") is not None:
            lim[sp["_mask"]] = np.minimum(lim[sp["_mask"]], float(sp["max_grade_pct"]) / 100.0)
    if np.isfinite(lim).any():
        before = float(np.max(np.abs(np.diff(np.append(center_y, center_y[0]))) / np.maximum(1e-6, seg_d))) * 100
        center_y = _clamp_grade(center_y, seg_d, lim)
        after = float(np.max(np.abs(np.diff(np.append(center_y, center_y[0]))) / np.maximum(1e-6, seg_d))) * 100
        notes["gradeClampPct"] = {"before": round(before, 2), "after": round(after, 2)}

    for ds in deck_spans:
        m = _ring_mask(station_s, ds["s0"], ds["s1"])
        ds["i0"], ds["i1"] = (int(np.flatnonzero(m)[0]), int(np.flatnonzero(m)[-1])) if m.any() else (0, 0)
        if m.any():
            r = max(_runs(m), key=lambda rr: _run_len(rr[0], rr[1], n))
            ds["i0"], ds["i1"] = int(r[0]), int(r[1])
    return {"center_y": center_y, "deck_spans": deck_spans, "notes": notes}


# ---------------------------------------------------------------------------
# 6. Banking
# ---------------------------------------------------------------------------

def _bank_weight(station_s: np.ndarray, lap: float, s_from: float, s_to: float, pk0: float | None, pk1: float | None) -> tuple[np.ndarray, float]:
    R = (s_to - s_from) % lap
    d = (station_s - s_from) % lap
    if pk0 is None or pk1 is None:
        ramp = min(24.0, 0.5 * R)
        pf, pt = ramp, R - ramp
    else:
        pf, pt = (pk0 - s_from) % lap, (pk1 - s_from) % lap
        pf, pt = min(pf, R), min(max(pt, pf), R)
    w = np.zeros(len(station_s))
    inside = d <= R
    up = inside & (d < pf)
    w[up] = 0.5 - 0.5 * np.cos(math.pi * d[up] / max(1e-6, pf))
    w[inside & (d >= pf) & (d <= pt)] = 1.0
    down = inside & (d > pt)
    w[down] = 0.5 - 0.5 * np.cos(math.pi * (R - d[down]) / max(1e-6, R - pt))
    return w, (s_from + 0.5 * (pf + pt)) % lap


# ---------------------------------------------------------------------------
# 8. Pit lane
# ---------------------------------------------------------------------------

def _osm_pit_polylines(cid: str, frame: LocalFrame, way_ids: list[int]) -> list[tuple[list[int], np.ndarray]]:
    """Pit-lane polylines from data/<cid>/roads.osm.json.gz, chained across shared end nodes.

    way_ids given: exactly those ways. Otherwise raceway=pit_lane / service=pit_lane ways or ways whose
    name tags contain the word 'pit' (word boundary, so 'Hospitality' and 'Capital' do not match), excluding
    karting ways.
    """
    path = DATA_DIR / cid / "roads.osm.json.gz"
    if not path.is_file():
        return []
    data = json.loads(gzip.open(path, "rt", encoding="utf-8").read())
    els = data.get("elements", []) if isinstance(data, dict) else data
    nodes = {e["id"]: (e["lon"], e["lat"]) for e in els if e.get("type") == "node" and "lon" in e}
    ways: dict[int, list[int]] = {}
    for e in els:
        if e.get("type") != "way":
            continue
        tags = e.get("tags") or {}
        if way_ids:
            if e["id"] not in way_ids:
                continue
        else:
            names = " ".join(str(v) for k, v in tags.items() if k.startswith("name"))
            pitty = tags.get("raceway") == "pit_lane" or tags.get("service") == "pit_lane" or bool(_PIT_NAME_RE.search(names))
            if not pitty or tags.get("sport") == "karting" or "kart" in names.lower():
                continue
        nd = [x for x in e.get("nodes", []) if x in nodes]
        if len(nd) >= 2:
            ways[e["id"]] = nd
    if way_ids:
        missing = [w for w in way_ids if w not in ways]
        if missing:
            raise ValueError(f"{cid}: pit.osm_way_ids {missing} not found in data/{cid}/roads.osm.json.gz")
    # chain ways sharing end nodes
    unused = dict(sorted(ways.items()))
    chains: list[tuple[list[int], list[int]]] = []
    while unused:
        wid, nd = next(iter(unused.items()))
        del unused[wid]
        ids, seq = [wid], list(nd)
        grown = True
        while grown:
            grown = False
            for oid, ond in list(unused.items()):
                if ond[0] == seq[-1]:
                    seq += ond[1:]
                elif ond[-1] == seq[-1]:
                    seq += ond[::-1][1:]
                elif ond[-1] == seq[0]:
                    seq = ond[:-1] + seq
                elif ond[0] == seq[0]:
                    seq = ond[::-1][:-1] + seq
                else:
                    continue
                ids.append(oid)
                del unused[oid]
                grown = True
        chains.append((ids, seq))
    out = []
    for ids, seq in chains:
        ll = np.asarray([nodes[x] for x in seq], dtype=np.float64)
        out.append((ids, _ll_to_xz(frame, ll)))
    return out


def _pit_from_polyline(
    xz: np.ndarray,
    center: np.ndarray,
    right_vec: np.ndarray,
    station_s: np.ndarray,
    lap: float,
    elev: ElevationModel,
) -> dict[str, Any]:
    """Resample a pit polyline at ~3 m, orient it in driving direction, find side, merges and Y."""
    xz = _dedupe_open(xz)
    seg = np.hypot(np.diff(xz[:, 0]), np.diff(xz[:, 1]))
    cum = np.concatenate([[0.0], np.cumsum(seg)])
    plen = float(cum[-1])
    cxz = center[:, [0, 2]]
    tree = cKDTree(cxz)
    d_ends, i_ends = tree.query(xz[[0, -1]])
    s_a, s_b = float(station_s[i_ends[0]]), float(station_s[i_ends[1]])
    if abs(((s_a - s_b) % lap) - plen) < abs(((s_b - s_a) % lap) - plen):
        xz = xz[::-1].copy()
        cum = plen - cum[::-1]
        d_ends = d_ends[::-1]
    m = max(40, int(round(plen / 3.0)))
    s_p = np.linspace(0.0, plen, m)
    px = np.interp(s_p, cum, xz[:, 0])
    pz = np.interp(s_p, cum, xz[:, 1])
    dd, idx = tree.query(np.column_stack([px, pz]))
    lat = (px - cxz[idx, 0]) * right_vec[idx, 0] + (pz - cxz[idx, 1]) * right_vec[idx, 2]
    k0, k1 = int(0.2 * m), max(int(0.2 * m) + 1, int(0.8 * m))
    side = "right" if float(np.median(lat[k0:k1])) > 0 else "left"
    py = gaussian_filter1d(elev.sample(px, pz), sigma=2.5)
    return {
        "px": px, "pz": pz, "py": py, "s_p": s_p, "length": plen, "idx": idx, "dist": dd, "lat": lat,
        "side": side, "end_dist": [float(d_ends[0]), float(d_ends[-1])],
        "median_offset": float(np.median(np.abs(lat[k0:k1]))),
    }


def _dedupe_open(xz: np.ndarray) -> np.ndarray:
    keep = [0]
    for i in range(1, len(xz)):
        if np.hypot(*(xz[i] - xz[keep[-1]])) > 0.15:
            keep.append(i)
    return xz[keep]


def _project_on_polyline(xz: np.ndarray, p: np.ndarray) -> float:
    return float(sgeom.LineString(xz).project(sgeom.Point(float(p[0]), float(p[1]))))


def _build_pit_lane(
    frame: LocalFrame,
    cid: str,
    ov: dict[str, Any],
    center: np.ndarray,
    right_vec: np.ndarray,
    station_s: np.ndarray,
    lap: float,
    hw_l: np.ndarray,
    hw_r: np.ndarray,
    pit_ll_hint: np.ndarray | None,
    elev: ElevationModel,
    resolver: overrides.Resolver,
) -> dict[str, Any]:
    """Pit lane: polyline_ll | ref > surface pit line > OSM pit ways > synthetic lane on pit.side."""
    n = len(center)
    cfg = ov.get("pit") or {}
    declared = cfg.get("side")
    width_m = float(cfg.get("width_m", 10.4))
    strict = os.environ.get("STINT_PIT_SIDE_STRICT", "").strip() not in ("", "0", "false", "False")
    notes: list[str] = []
    open_l = np.zeros(n, dtype=bool)
    open_r = np.zeros(n, dtype=bool)

    candidates: list[tuple[str, np.ndarray, bool]] = []  # (source, xz, explicit)
    if cfg.get("polyline_ll"):
        candidates.append(("override pit.polyline_ll", _ll_to_xz(frame, np.asarray(cfg["polyline_ll"], dtype=np.float64)), True))
    elif cfg.get("from_ref"):
        xz = _ref_line_xz(frame, cid, "pit")
        if xz is None:
            raise ValueError(f"{cid}: pit.from_ref is set but circuits/{cid}.ref.geojson has no role=pit LineString")
        candidates.append((f"circuits/{cid}.ref.geojson role=pit", xz, True))
    elif cfg.get("osm_way_ids"):
        chains = _osm_pit_polylines(cid, frame, list(cfg["osm_way_ids"]))
        ids, xz = max(chains, key=lambda c: float(np.hypot(*np.diff(c[1], axis=0).T).sum()))
        candidates.append((f"OSM ways {ids} (pit.osm_way_ids)", xz, True))
    if pit_ll_hint is not None and len(pit_ll_hint) >= 6:
        candidates.append((f"{cid}.surface.geojson pit LineString", _ll_to_xz(frame, pit_ll_hint), True))
    if not candidates:
        cxz = center[:, [0, 2]]
        tree = cKDTree(cxz)
        ring = sgeom.LineString(np.vstack([cxz, cxz[:1]]))
        auto = []
        for ids, xz in _osm_pit_polylines(cid, frame, []):
            d_end, _ = tree.query(xz[[0, -1]])
            length = float(np.hypot(*np.diff(xz, axis=0).T).sum())
            if d_end.max() > PIT_END_TOL_M or length < PIT_MIN_LEN_M:
                continue
            d_all, _ = tree.query(xz)
            if float(np.median(d_all)) < 4.0:
                continue  # that is the racing line itself
            line = sgeom.LineString(xz)
            inner = sops.substring(line, 25.0, max(25.0, line.length - 25.0))
            if inner.length > 1.0 and inner.intersects(ring):
                continue  # crosses the racing line (exit roads/tunnels need an explicit polyline + pit.tunnels)
            auto.append((length, ids, xz))
        if auto:
            if ov.get("start_line") is not None and len(auto) > 1:
                # with a declared control line, prefer the lane alongside it (the timing line crosses the pit)
                def spans_zero(c: tuple[float, list[int], np.ndarray]) -> bool:
                    _, ii = tree.query(c[2][[0, -1]])
                    a, b = float(station_s[ii[0]]), float(station_s[ii[1]])
                    if (b - a) % lap > lap / 2:
                        a, b = b, a
                    return (-a) % lap <= (b - a) % lap
                auto.sort(key=lambda c: (not spans_zero(c), -c[0]))
            else:
                auto.sort(key=lambda c: -c[0])
            for length, ids, xz in auto:
                candidates.append((f"OSM pit ways {ids} (roads.osm.json.gz)", xz, False))

    for source, xz, explicit in candidates:
        pl = _pit_from_polyline(xz, center, right_vec, station_s, lap, elev)
        if declared and pl["side"] != declared:
            msg = (f"{cid}: pit polyline from {source} lies on the {pl['side']} of the track but pit.side is "
                   f"'{declared}' in circuits/{cid}.json")
            if explicit or strict:
                raise ValueError(msg)
            notes.append(msg + "; candidate skipped (auto-detected OSM geometry never overrides a declared side)")
            print(f"  ! {msg}; OSM candidate skipped")
            continue
        px, py, pz, s_p, idx = pl["px"], pl["py"], pl["pz"], pl["s_p"], pl["idx"]
        m = len(px)
        # The DTM samples the roof. Use the portal elevations for at-grade
        # cover and the road overhead for a grade-separated pit crossing.
        pit_tunnel = np.zeros(m, dtype=bool)
        pxz = np.column_stack([px, pz])
        for tn in cfg.get("tunnels") or []:
            a = _project_on_polyline(pxz, np.array(frame.lonlat_to_xz(*tn["from_ll"]), dtype=np.float64))
            b = _project_on_polyline(pxz, np.array(frame.lonlat_to_xz(*tn["to_ll"]), dtype=np.float64))
            lo, hi = min(a, b), max(a, b)
            covered = (s_p >= lo) & (s_p <= hi)
            pit_tunnel |= covered
            if not covered.any():
                continue
            zone = (s_p >= lo - 6.0) & (s_p <= hi + 6.0)
            if tn.get("depth_m", 0) > 0:
                # Keep the whole slab below the road. Extend an 8.5% ramp
                # to meet the open lane at either end, easing the transitions
                # over ~6 m. Never lower the pit merges or unrelated terrain.
                floor = center[idx[covered], 1].min() - tn["depth_m"]
                distance = np.maximum(0.0, np.maximum(lo - s_p, s_p - hi))
                cap = floor + 0.085 * distance
                lowered = np.minimum(py, cap)
                eased = gaussian_filter1d(lowered, sigma=6.0 / (s_p[1] - s_p[0]), mode="nearest")
                blend = _smoothstep(py - cap + 1.0)
                py += blend * (eased - py)
            elif (~zone).sum() >= 2:
                py[zone] = np.interp(s_p[zone], s_p[~zone], py[~zone])
        # Blend pit Y to the track Y within PIT_BLEND_M of either merge.
        d_end = np.minimum(s_p, pl["length"] - s_p)
        w = _smoothstep(d_end / PIT_BLEND_M)
        py = w * py + (1.0 - w) * center[idx, 1]
        pit_xyz = np.column_stack([px, py, pz])
        entry_st, exit_st = int(idx[0]), int(idx[-1])
        side_sign = 1.0 if pl["side"] == "right" else -1.0
        open_arr = open_r if side_sign > 0 else open_l
        near = d_end <= 60.0
        for st in np.unique(idx[near]):
            for o in range(-3, 4):
                open_arr[(st + o) % n] = True
        for end_idx in (entry_st, exit_st):
            for o in range(-12, 13):
                open_arr[(end_idx + o) % n] = True
        if not explicit and declared is None:
            notes.append(f"pit side inferred from {source}: {pl['side']}")
        return {
            "pit_xyz": pit_xyz, "pit_start": entry_st, "open_l": open_l, "open_r": open_r,
            "side": pl["side"], "source": source, "length": pl["length"], "width_m": width_m,
            "entry_station": entry_st, "exit_station": exit_st, "pit_tunnel": pit_tunnel,
            "entry_s": float(station_s[entry_st]), "exit_s": float(station_s[exit_st]), "notes": notes,
        }

    # Synthetic lane on the declared side between the entry/exit anchors (legacy window when absent).
    side = declared or "left"
    side_sign = 1.0 if side == "right" else -1.0
    if cfg.get("entry") is not None and cfg.get("exit") is not None:
        s_in, s_out = resolver.s(cfg["entry"]), resolver.s(cfg["exit"])
        start_idx = overrides.station_at(s_in, station_s) % n
        end_idx = overrides.station_at(s_out, station_s) % n
        count = (end_idx - start_idx) % n + 1
        if count < 20 or count > n // 2:
            raise ValueError(f"{cid}: pit.entry -> pit.exit spans {count} stations; check the anchors (race direction)")
        src = "synthetic (pit.entry/exit anchors)"
    else:
        start_idx = (n - 70) % n
        count = min(190, n // 4)
        src = "synthetic (legacy window around station 0)"
    idxs = [(start_idx + k) % n for k in range(count)]
    lane_len = float(count - 1) * lap / n
    taper = float(np.clip(0.14 * lane_len, 30.0, 80.0))
    lateral_full = 5.3 + 0.5 * width_m
    pit_pts = []
    for k, idx in enumerate(idxs):
        d = k * lap / n
        d_end = min(d, lane_len - d)
        blend = 0.5 - 0.5 * math.cos(math.pi * min(1.0, d_end / taper))
        base_hw = hw_r[idx] if side_sign > 0 else hw_l[idx]
        lat = side_sign * (base_hw + 2.5 + lateral_full * blend)
        pit_pts.append(center[idx] + right_vec[idx] * lat)
        if d_end < taper * (0.16 / 0.14):
            if side_sign > 0:
                open_r[idx] = True
            else:
                open_l[idx] = True
    pit_xyz = np.asarray(pit_pts, dtype=np.float64)
    pit_tunnel = np.zeros(len(pit_xyz), dtype=bool)
    if cfg.get("tunnels"):
        pxz = pit_xyz[:, [0, 2]]
        sp = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(pxz, axis=0).T))])
        for tn in cfg["tunnels"]:
            a = _project_on_polyline(pxz, np.array(frame.lonlat_to_xz(*tn["from_ll"]), dtype=np.float64))
            b = _project_on_polyline(pxz, np.array(frame.lonlat_to_xz(*tn["to_ll"]), dtype=np.float64))
            pit_tunnel |= (sp >= min(a, b)) & (sp <= max(a, b))
    if declared is None:
        notes.append("pit.side not declared: synthetic lane falls back to the left")
    return {
        "pit_xyz": pit_xyz, "pit_start": start_idx, "open_l": open_l, "open_r": open_r, "side": side,
        "source": src, "length": lane_len, "width_m": width_m, "entry_station": start_idx,
        "exit_station": idxs[-1], "pit_tunnel": pit_tunnel, "entry_s": float(station_s[start_idx]),
        "exit_s": float(station_s[idxs[-1]]), "notes": notes,
    }


# ---------------------------------------------------------------------------
# Overpasses (override bridges.over_track + Overture candidates)
# ---------------------------------------------------------------------------

def _overpasses(
    ov: dict[str, Any],
    frame: LocalFrame,
    resolver: overrides.Resolver,
    center: np.ndarray,
    tangent: np.ndarray,
    station_s: np.ndarray,
    hw_l: np.ndarray,
    hw_r: np.ndarray,
    crossings: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    out = []
    for k, ot in enumerate((ov.get("bridges") or {}).get("over_track") or []):
        anchor = ot["at"] if "at" in ot else {"ll": ot["ll"]}
        s = resolver.s(anchor)
        i = overrides.station_at(s, station_s) % len(center)
        kind = ot["kind"]
        clr, depth, width = OVERPASS_DEFAULTS.get(kind, (5.5, 1.4, 10.0))
        track_yaw = math.degrees(math.atan2(float(tangent[i, 2]), float(tangent[i, 0])))
        yaw = ot.get("yaw", "track")
        out.append({
            "s": round(s, 2), "station": int(i), "kind": kind,
            "clearance_m": float(ot.get("clearance_m", clr)),
            "deck_depth_m": float(ot.get("deck_depth_m", depth)),
            "width_m": float(ot.get("width_m", width)),
            "span_m": float(ot.get("span_m", float(hw_l[i] + hw_r[i]) + 12.0)),
            "yaw_deg": round(track_yaw + 90.0 if yaw == "track" else float(yaw), 3),
            "track_yaw_deg": round(track_yaw, 3),
            "xyz": [round(float(v), 3) for v in center[i]],
            "label": ot.get("label") or f"{kind} {k + 1}",
            "confirmed": True, "source": "override", "ids": [],
            # optional asymmetric half spans and deck crossfall (environment._overhead)
            "span_left_m": ot.get("span_left_m"), "span_right_m": ot.get("span_right_m"),
            "crossfall_pct": ot.get("crossfall_pct"),
        })
    # Overture candidates: bridges crossing over the racing line (reported, never built without an override)
    cands: list[dict[str, Any]] = []
    for c in crossings:
        if c["relation"] != "over":
            continue
        if c["subtype"] == "rail":
            kind = "monorail" if c["class"] == "monorail" else "rail"
        elif c["class"] in FOOT_CLASSES:
            kind = "footbridge"
        else:
            kind = "road"
        lap = resolver.lap
        hit = next((p for p in cands if p["kind"] == kind and float(_circ_dist(p["s"], c["s"], lap)) < 25.0), None)
        if hit is not None:
            hit["ids"].append(c["id"])
            continue
        i = c["station"]
        cands.append({
            "s": c["s"], "station": i, "kind": kind, "clearance_m": None, "deck_depth_m": None, "width_m": None,
            "span_m": None, "yaw_deg": c["yaw_deg"],
            "track_yaw_deg": round(math.degrees(math.atan2(float(tangent[i, 2]), float(tangent[i, 0]))), 3),
            "xyz": [round(float(v), 3) for v in center[i]], "label": c["name"] or kind,
            "confirmed": False, "source": "overture", "ids": [c["id"]], "level": c["level"],
        })
    declared = [o["s"] for o in out]
    for c in cands:
        if not any(float(_circ_dist(c["s"], s, resolver.lap)) < 25.0 for s in declared):
            out.append(c)
    out.sort(key=lambda o: o["s"])
    return out


# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------

def build_track_data(
    frame: LocalFrame,
    track_row: dict[str, Any],
    elev: ElevationModel,
    lidar: LidarProduct | None,
    provenance: ProvenanceLog,
) -> TrackData:
    cid = frame.circuit_id
    fia_m = float(track_row["fia_m"])
    ov = overrides.load(cid)

    # 1-2. Centerline and control line
    cl = _load_centerline(frame, cid, ov, provenance)
    center_xz = cl["center_xz"]
    n = len(center_xz)
    next_xz = np.roll(center_xz, -1, axis=0)
    prev_xz = np.roll(center_xz, 1, axis=0)
    seg_d = np.hypot(next_xz[:, 0] - center_xz[:, 0], next_xz[:, 1] - center_xz[:, 1])
    station_s = np.concatenate([[0.0], np.cumsum(seg_d[:-1])])
    lap_length_m = float(seg_d.sum())
    resolver = overrides.Resolver(frame, center_xz, station_s, lap_length_m)

    fwd_xz = next_xz - prev_xz
    fwd_len = np.maximum(1e-6, np.hypot(fwd_xz[:, 0], fwd_xz[:, 1]))
    fwd_xz /= fwd_len[:, None]
    right_xz = np.column_stack([-fwd_xz[:, 1], fwd_xz[:, 0]])

    # Signed curvature (+ = turning right, - = turning left)
    d_fwd = np.roll(fwd_xz, -2, axis=0) - np.roll(fwd_xz, 2, axis=0)
    ds_curv = np.maximum(1.0, seg_d * 4.0)
    curvature = (d_fwd[:, 0] * right_xz[:, 0] + d_fwd[:, 1] * right_xz[:, 1]) / ds_curv
    curvature = gaussian_filter1d(curvature, sigma=3.0, mode="wrap")

    # 3. Widths
    surface_poly, pit_ll_hint = _read_surface(cid)
    wd = _compute_widths(frame, cid, ov, cl, center_xz, fwd_xz, resolver, surface_poly)
    hw_l, hw_r = wd["hw_l"], wd["hw_r"]
    start_lon, start_lat = frame.xz_to_lonlat(center_xz[0, 0], center_xz[0, 1])
    start_line = {
        "lon": round(float(start_lon), 7),
        "lat": round(float(start_lat), 7),
        "shiftM": round(cl["shift_m"], 3),
        "declared": bool(cl["declared_start"]),
    }
    if cl["declared_start"]:
        sx, sz = frame.lonlat_to_xz(*cl["start_ll"])
        start_line["offsetM"] = round(float(np.hypot(center_xz[0, 0] - sx, center_xz[0, 1] - sz)), 3)
    tum_note = ""
    if wd["tum"]:
        t = wd["tum"]
        tum_note = (f" TUMFTM registration: {t.get('method')}; ICP RMS {t.get('rmsM')} m (inliers {t.get('rmsInlierM')} m, "
                    f"{t.get('inlierFraction')} within {TUM_MATCH_M:.0f} m), mirror={t.get('mirror')}, rotation {t.get('rotationDeg')} deg.")
    provenance.add(
        layer="track_centerline_and_widths",
        category="permanent",
        source=f"{cl['label']}; widths={wd['label']}",
        capture_date="2026 season",
        crs="EPSG:4326 -> local Y-up metres",
        resolution="2.0 m station spacing",
        license="ODbL (OSM) / MIT (Bacinger) / LGPL-3.0 (TUMFTM widths where used)",
        confidence=wd["confidence"],
        notes=(f"Measured length={lap_length_m:.1f} m vs FIA official={fia_m:.1f} m "
               f"({(lap_length_m - fia_m) / max(1, fia_m) * 100:+.2f}%). Direction {cl['direction']}. "
               f"Control line {'declared' if cl['declared_start'] else 'not declared (station 0 = source vertex 0)'}"
               f", shift {cl['shift_m']:.2f} m.{tum_note}"),
    )

    # 4. Structures and openings
    scan = _scan_overture(frame, cid, center_xz, fwd_xz, right_xz, station_s, lap_length_m, hw_l, hw_r)
    open_left = scan["open_left"].copy()
    open_right = scan["open_right"].copy()
    tunnels_cfg = ov.get("tunnels") or {}
    mode = tunnels_cfg.get("mode", "auto")
    explicit_spans: list[dict[str, Any]] = []
    auto_raw = _drop_short(_close_gaps(scan["tunnel"], GAP_CLOSE_STATIONS), MIN_RUN_STATIONS)
    tunnel_candidates = _auto_spans(auto_raw, station_s, lap_length_m, "tunnel")
    auto_tunnel = np.zeros(n, dtype=bool)
    for tc in tunnel_candidates:
        tc["accepted"] = tc["length_m"] >= AUTO_TUNNEL_MIN_M
        if tc["accepted"]:
            auto_tunnel[_run_indices(tc["i0"], tc["i1"], n)] = True
    if mode == "explicit":
        explicit_spans = _explicit_tunnel_spans(ov, resolver, station_s, hw_l, hw_r)
        in_tunnel = np.zeros(n, dtype=bool)
        for sp in explicit_spans:
            in_tunnel |= sp["_mask"]
    elif mode == "auto":
        in_tunnel = auto_tunnel
    else:
        in_tunnel = np.zeros(n, dtype=bool)
    on_bridge = _drop_short(_close_gaps(scan["bridge"], GAP_CLOSE_STATIONS), MIN_RUN_STATIONS)
    escape_polygons, esc_l, esc_r = _escape_openings(frame, ov, center_xz, right_xz, hw_l, hw_r)
    open_left |= esc_l
    open_right |= esc_r
    n_under = sum(1 for c in scan["crossings"] if c["relation"] == "under")
    n_over = sum(1 for c in scan["crossings"] if c["relation"] == "over")
    provenance.add(
        layer="barrier_openings_and_structures",
        category="temporary",
        source=(f"Overture segment.parquet + circuits/{cid}.json ({scan['openings']} road crossings + "
                f"{len(escape_polygons)} declared escape zones)"),
        capture_date="2026 season",
        crs="local Y-up metres",
        resolution="2.0 m station resolution",
        license="CDLA-Permissive-2.0 / ODbL (Overture Maps)",
        confidence=0.94,
        notes=(f"tunnels.mode={mode}: {int(in_tunnel.sum())} tunnel stations "
               f"({len(explicit_spans)} explicit span(s)); classifier candidates (parallel is_tunnel runs >= "
               f"{PARALLEL_MIN_OVERLAP_M:.0f} m, accepted in auto mode when >= {AUTO_TUNNEL_MIN_M:.0f} m): "
               + (", ".join(f"s {tc['s0']:.0f}-{tc['s1']:.0f} ({tc['length_m']:.0f} m{'' if tc['accepted'] else ', underpass'})" for tc in tunnel_candidates) or "none")
               + ". "
               f"Structure crossings: {n_under} under the track, {n_over} over it. "
               f"Parallel bridge stations: {int(on_bridge.sum())}."),
    )

    # 5. Elevation
    ev = _elevation(cid, ov, elev, lidar, center_xz, station_s, seg_d, lap_length_m, hw_l, hw_r,
                    explicit_spans, resolver, frame)
    center_y = ev["center_y"]
    deck_spans = ev["deck_spans"]
    for ds in deck_spans:
        on_bridge |= _ring_mask(station_s, ds["s0"], ds["s1"])
    elev_kind = getattr(elev, "kind", None)
    provenance.add(
        layer="track_elevation_profile",
        category="permanent",
        source=f"ElevationModel{f' ({elev_kind})' if elev_kind else ''} + circuits/{cid}.json elevation",
        capture_date="2026 season",
        crs="local Y-up metres",
        resolution="2.0 m station spacing",
        license="see elevation layers",
        confidence=0.9,
        notes=json.dumps(ev["notes"], sort_keys=True),
    )

    center = np.column_stack([center_xz[:, 0], center_y, center_xz[:, 1]])
    tangent_3d = np.roll(center, -1, axis=0) - np.roll(center, 1, axis=0)
    tangent_3d /= np.maximum(1e-6, np.linalg.norm(tangent_3d, axis=1))[:, None]
    right_3d = np.column_stack([right_xz[:, 0], np.zeros(n), right_xz[:, 1]])

    # 6. Banking: measured camber, then declared banked corners (cosine ramps, outside edge raised)
    camber_from = (ov.get("elevation") or {}).get("camber_from", "lidar")
    bank_rad = np.zeros(n, dtype=np.float64)
    lx = center_xz[:, 0] - right_xz[:, 0] * hw_l
    lz = center_xz[:, 1] - right_xz[:, 1] * hw_l
    rx = center_xz[:, 0] + right_xz[:, 0] * hw_r
    rz = center_xz[:, 1] + right_xz[:, 1] * hw_r
    if camber_from == "lidar" and lidar is not None:
        yl, ml = lidar.sample_dtm(lx, lz)
        yr, mr = lidar.sample_dtm(rx, rz)
        both = ml & mr & (~in_tunnel) & (~on_bridge)
        slope = np.zeros(n)
        slope[both] = np.clip((yr[both] - yl[both]) / np.maximum(4.0, hw_l[both] + hw_r[both]), -LIDAR_CAMBER_MAX, LIDAR_CAMBER_MAX)
        bank_rad = gaussian_filter1d(np.arctan(slope), sigma=6.0, mode="wrap")
    elif camber_from == "dtm":
        yl = elev.sample(lx, lz)
        yr = elev.sample(rx, rz)
        ok = (~in_tunnel) & (~on_bridge)
        slope = np.zeros(n)
        # elevation.camber_max_deg: per-circuit clip (survey DTMs such as AHN4 resolve 5-7 deg corner camber)
        cmax_deg = (ov.get("elevation") or {}).get("camber_max_deg")
        cmax = math.tan(math.radians(float(cmax_deg))) if cmax_deg is not None else DTM_CAMBER_MAX
        slope[ok] = np.clip((yr[ok] - yl[ok]) / np.maximum(4.0, hw_l[ok] + hw_r[ok]), -cmax, cmax)
        bank_rad = gaussian_filter1d(np.arctan(slope), sigma=6.0, mode="wrap")
    bank_notes = []
    for bk in ov.get("banking") or []:
        s0, s1 = resolver.range(bk)
        pk0 = resolver.s(bk["peak_from"]) if "peak_from" in bk else None
        pk1 = resolver.s(bk["peak_to"]) if "peak_to" in bk else None
        w, s_peak = _bank_weight(station_s, lap_length_m, s0, s1, pk0, pk1)
        outside = bk.get("outside", "auto")
        if outside == "auto":
            # Turn direction over the peak (the w == 1 plateau, peak_from..peak_to): the mean curvature there
            # is the net heading change, so a plateau that spans several corners takes the dominant one. The
            # single value at the plateau midpoint is fragile with the seeded windows: at Zandvoort it lands
            # in Gerlach (right) and would reverse-camber Hugenholtz (left); at Spa it sits on a straight.
            # When the plateau is empty (no peak given and a very short range) use +-10 m around the peak.
            plateau = w >= 0.999
            if not plateau.any():
                plateau = _circ_dist(station_s, s_peak, lap_length_m) <= 10.0
            k = float(np.mean(curvature[plateau]))
            outside = "left" if k >= 0 else "right"
        sign = 1.0 if outside == "right" else -1.0
        bank_rad = bank_rad * (1.0 - w) + w * math.radians(float(bk["deg"])) * sign
        bank_notes.append(f"{bk.get('name', 'bank')}: {bk['deg']} deg, outside {outside}, peak s={s_peak:.1f}")

    # Left/right 3D edges and banked surface normals
    dy_l = -np.sin(bank_rad) * hw_l
    dy_r = np.sin(bank_rad) * hw_r
    left_edge = np.column_stack([lx, center_y + dy_l, lz])
    right_edge = np.column_stack([rx, center_y + dy_r, rz])
    across = right_edge - left_edge
    normal = np.cross(across, tangent_3d)
    flip = normal[:, 1] < 0
    normal[flip] *= -1.0
    normal /= np.maximum(1e-6, np.linalg.norm(normal, axis=1))[:, None]

    # 7. 2026 resurfaced sections
    resurf_cfg = ov.get("resurfaced_2026") or []
    resurfaced = resolver.mask(resurf_cfg) if resurf_cfg else np.zeros(n, dtype=bool)

    # 8. Pit lane and its barrier openings
    pit = _build_pit_lane(frame, cid, ov, center, right_3d, station_s, lap_length_m, hw_l, hw_r,
                          pit_ll_hint, elev, resolver)
    open_left |= pit["open_l"]
    open_right |= pit["open_r"]
    provenance.add(
        layer="pit_lane",
        category="permanent",
        source=pit["source"],
        capture_date="2026 season",
        crs="local Y-up metres",
        resolution="3.0 m pit samples" if "synthetic" not in pit["source"] else "2.0 m pit samples",
        license="ODbL (OSM) where OSM ways are used",
        confidence=0.9 if "synthetic" not in pit["source"] else 0.5,
        notes=(f"side={pit['side']} length={pit['length']:.1f} m width={pit['width_m']:.1f} m entry station "
               f"{pit['entry_station']} exit station {pit['exit_station']}. " + " ".join(pit["notes"])
               + (" Banking: " + "; ".join(bank_notes) if bank_notes else "")),
    )

    # Tunnel spans, overpasses
    if mode == "explicit":
        tunnel_spans = [{k: v for k, v in sp.items() if not k.startswith("_")} for sp in explicit_spans]
    elif mode == "auto":
        tunnel_spans = [dict(tc) for tc in tunnel_candidates if tc["accepted"]]
    else:
        tunnel_spans = []
    overpasses = _overpasses(ov, frame, resolver, center, tangent_3d, station_s, hw_l, hw_r, scan["crossings"])

    cam_cfg = ov.get("cameras") or {}
    cameras = _generate_broadcast_cameras(
        center, right_3d, tangent_3d, curvature, hw_l, hw_r, in_tunnel, station_s, lap_length_m, cid,
        offset_m=float(cam_cfg.get("trackside_offset_m", 16.5)), height_m=float(cam_cfg.get("height_m", 8.4)),
    )

    return TrackData(
        circuit_id=cid,
        frame=frame,
        station_s=station_s,
        center=center,
        left_edge=left_edge,
        right_edge=right_edge,
        tangent=tangent_3d,
        right_vec=right_3d,
        normal=normal,
        half_width_l=hw_l,
        half_width_r=hw_r,
        curvature=curvature,
        bank_rad=bank_rad,
        resurfaced=np.asarray(resurfaced, dtype=bool),
        in_tunnel=in_tunnel,
        on_bridge=on_bridge,
        open_left=open_left,
        open_right=open_right,
        pit_xyz=pit["pit_xyz"],
        pit_start_station=int(pit["pit_start"]),
        lap_length_m=lap_length_m,
        fia_length_m=fia_m,
        escape_polygons=escape_polygons,
        cameras=cameras,
        tunnel_spans=tunnel_spans,
        tunnel_candidates=tunnel_candidates,
        overpasses=overpasses,
        deck_spans=deck_spans,
        crossings=scan["crossings"],
        pit_tunnel=pit["pit_tunnel"],
        pit_width_m=pit["width_m"],
        pit_side=pit["side"],
        pit_source=pit["source"],
        pit_length_m=float(pit["length"]),
        pit_entry_station=int(pit["entry_station"]),
        pit_exit_station=int(pit["exit_station"]),
        start_line=start_line,
        centerline_source=cl["label"],
        width_source=wd["label"],
        tum_registration=wd["tum"],
        elevation_notes=ev["notes"],
    )


def _generate_broadcast_cameras(
    center: np.ndarray,
    right_3d: np.ndarray,
    tangent_3d: np.ndarray,
    curvature: np.ndarray,
    hw_l: np.ndarray,
    hw_r: np.ndarray,
    in_tunnel: np.ndarray,
    station_s: np.ndarray,
    lap_length_m: float,
    cid: str,
    offset_m: float = 16.5,
    height_m: float = 8.4,
) -> list[dict[str, Any]]:
    """Place 18 trackside broadcast TV cameras + 1 helicopter aerial camera with authentic F1 focal lengths."""
    n = len(center)
    n_cams = 18
    cameras: list[dict[str, Any]] = []
    span = lap_length_m / n_cams
    for k in range(n_cams):
        d0 = k * span
        d1 = (k + 1) * span
        s_mid = d0 + 0.55 * span
        idx = int(np.searchsorted(station_s, s_mid)) % n
        if in_tunnel[idx]:
            for step in range(1, n // 4):
                cand = (idx + step) % n
                if not in_tunnel[cand]:
                    idx = cand
                    break
        outside = -1.0 if curvature[idx] >= 0 else 1.0
        hw = hw_l[idx] if outside < 0 else hw_r[idx]
        offset = hw + offset_m
        pos = center[idx] + right_3d[idx] * (outside * offset) + np.array([0.0, height_m, 0.0])
        tgt_idx = (idx - 8) % n
        tgt = center[tgt_idx] + np.array([0.0, 1.0, 0.0])
        fov = 30 if abs(curvature[idx]) < 0.008 else 36
        cameras.append({
            "id": f"cam-{k + 1:02d}",
            "name": f"{cid.title()} TV Sector {k + 1}",
            "trackDistanceStart": round(d0, 1),
            "trackDistanceEnd": round(d1, 1),
            "gltfPositionMeters": [round(float(v), 3) for v in pos],
            "gltfTargetMeters": [round(float(v), 3) for v in tgt],
            "ue5PositionCm": [round(float(pos[0]) * 100, 1), round(float(pos[2]) * 100, 1), round(float(pos[1]) * 100, 1)],
            "ue5TargetCm": [round(float(tgt[0]) * 100, 1), round(float(tgt[2]) * 100, 1), round(float(tgt[1]) * 100, 1)],
            "fovDegrees": fov,
        })
    c_mid = center.mean(axis=0)
    heli = c_mid + np.array([180.0, 135.0, -140.0])
    cameras.append({
        "id": "cam-heli",
        "name": f"{cid.title()} Helicopter Overview",
        "trackDistanceStart": 0.0,
        "trackDistanceEnd": round(lap_length_m, 1),
        "gltfPositionMeters": [round(float(v), 3) for v in heli],
        "gltfTargetMeters": [round(float(v), 3) for v in c_mid],
        "ue5PositionCm": [round(float(heli[0]) * 100, 1), round(float(heli[2]) * 100, 1), round(float(heli[1]) * 100, 1)],
        "ue5TargetCm": [round(float(c_mid[0]) * 100, 1), round(float(c_mid[2]) * 100, 1), round(float(c_mid[1]) * 100, 1)],
        "fovDegrees": 44,
    })
    return cameras


def write_bank_binary(track: TrackData, out_dir: Path, stem: str) -> Path:
    """<Stem>Bank.bin: 3 float32 per station (leftY, rightY, bank_rad); size == stationCount * 12."""
    bank_arr = np.column_stack([track.left_edge[:, 1], track.right_edge[:, 1], track.bank_rad]).astype("<f4")
    path = out_dir / f"{stem}Bank.bin"
    path.write_bytes(bank_arr.tobytes())
    return path


def write_track_binaries(track: TrackData, out_dir: Path, stem: str) -> tuple[Path, Path, Path]:
    """Write <Stem>Road.bin, <Stem>Pit.bin, <Stem>Bank.bin and <Stem>Rubber.jpg (MiamiReplay.swift contract).

    Returns (road, pit, rubber) as before; the Bank.bin path is <out_dir>/<stem>Bank.bin.
    """
    # Road.bin: 5 float32 per station: leftX, leftZ, rightX, rightZ, centerY  (size == stationCount * 20)
    road_arr = np.column_stack([
        track.left_edge[:, 0],
        track.left_edge[:, 2],
        track.right_edge[:, 0],
        track.right_edge[:, 2],
        track.center[:, 1],
    ]).astype("<f4")
    road_path = out_dir / f"{stem}Road.bin"
    road_path.write_bytes(road_arr.tobytes())

    # Pit.bin: 4 float32 per pit sample: x, y, z, pitStartStation  (size % 16 == 0)
    pit_arr = np.column_stack([
        track.pit_xyz[:, 0],
        track.pit_xyz[:, 1],
        track.pit_xyz[:, 2],
        np.full(len(track.pit_xyz), float(track.pit_start_station)),
    ]).astype("<f4")
    pit_path = out_dir / f"{stem}Pit.bin"
    pit_path.write_bytes(pit_arr.tobytes())

    write_bank_binary(track, out_dir, stem)

    # Rubber.jpg: procedural racing-line marble/rubber evolution along U (across track) and V (around lap)
    w, h = 512, 1024
    u = np.linspace(-1.0, 1.0, w, dtype=np.float32)[None, :]
    curv_v = np.interp(np.linspace(0, len(track.curvature) - 1, h), np.arange(len(track.curvature)), track.curvature)
    line_u = np.clip(curv_v * 18.0, -0.52, 0.52).astype(np.float32)[:, None]
    groove = (
        np.exp(-((u - (line_u - 0.12)) / 0.14) ** 2)
        + np.exp(-((u - (line_u + 0.12)) / 0.14) ** 2)
    ) * 0.5
    rng = np.random.default_rng(_seed(track.circuit_id + "_rub"))
    noise = rng.normal(0.0, 0.05, size=(h, w)).astype(np.float32)
    braking = np.clip(np.abs(np.roll(curv_v, -12)) * 12.0, 0.0, 0.35).astype(np.float32)[:, None]
    val = np.clip(0.88 - 0.34 * groove - 0.14 * braking * groove + noise, 0.30, 0.98)
    rubber_path = out_dir / f"{stem}Rubber.jpg"
    Image.fromarray((val * 255).astype(np.uint8), mode="L").convert("RGB").save(rubber_path, quality=90)
    return road_path, pit_path, rubber_path
