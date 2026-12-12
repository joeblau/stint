#!/usr/bin/env python3
"""Full Track Location Audit & High-Precision Apple Maps Overlay Generator.

For every circuit in apple/Stint/Resources/*.geojson:
  1. Loads original bundled GeoJSON (bacinger reference), OpenStreetMap graph (_osm/<id>.json),
     cached high-res aerial imagery mosaic (Esri World Imagery z18/z19 or Clarity cloud-free),
     and real 2025/2026 OpenF1 race lap telemetry (_openf1/<id>_lap.json) when available.
  2. Extracts the highest-accuracy current-layout centerline:
     - Reference-guided Dijkstra closed loop on OSM highway=raceway / circuit-relation graph
       (handling modern layout updates like 2022 Melbourne T9-10, 2023 Catalunya final corner,
       2021 Yas Marina, 2023 Singapore, 2026 Madring, and figure-8 Suzuka).
     - Compares OSM loop vs smoothed bacinger loop against BOTH satellite imagery AND real
       OpenF1 telemetry (via WGS-84 ellipsoidal ICP) to pick the strictly superior geometry.
  3. Performs 2-pass adaptive local-asphalt + Circular Viterbi DP edge tracking on z18/z19 aerial
     imagery:
     - Handles freshly paved dark asphalt (Interlagos, Lusail, Yas Marina) without false shadows.
     - Suppresses pit-lane & paved-apron overshoot when painted white lines / kerbs are present.
     - Recenters the centerline onto the true medial axis between confident left/right road edges.
     - Applies periodic width smoothing + curvature bend-radius guards so inside edges never fold.
  4. Detects imagery-supported corner kerbs (alternating high-chroma/white paint evidence only).
  5. Exports:
     - Upgraded dense (~5 m spacing, 8-decimal mm precision) WGS-84 centerline GeoJSON
       (apple/Stint/Resources/<id>.geojson) when --write-app is passed.
     - Shapely-validated measured surface overlay GeoJSON
       (apple/Stint/Resources/<id>.surface.geojson) when --write-app is passed
       (preserving Miami's existing county-imagery reviewed miami.surface.geojson).
     - Handles figure-8 self-crossing circuits (Suzuka) with 2 overlapping simple road Polygons
       so MapKit eoFill never punches a hole at the overpass.
     - High-resolution visual QA render (telemetry/reports/track-audit-qa/<id>.png) showing
       OLD vs NEW centerline, measured road edges, kerbs, OpenF1 telemetry points, and 4 corner crops.
     - Machine-readable audit summary JSON (telemetry/reports/track-audit-summary.json).
"""
import argparse
import heapq
import json
import math
import multiprocessing
import os
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from shapely.geometry import LineString, Point as ShapelyPoint, Polygon, shape
from shapely.validation import explain_validity

Image.MAX_IMAGE_PIXELS = None

REPO_ROOT = Path(__file__).resolve().parents[3]
APPLE_RES = REPO_ROOT / "apple" / "Stint" / "Resources"
IMAGERY_ROOT = REPO_ROOT / "telemetry" / "geometry" / "imagery"
OSM_DIR = IMAGERY_ROOT / "_osm"
OPENF1_DIR = IMAGERY_ROOT / "_openf1"
QA_DIR = REPO_ROOT / "telemetry" / "reports" / "track-audit-qa"
SUMMARY_PATH = REPO_ROOT / "telemetry" / "reports" / "track-audit-summary.json"
REF_DIR = REPO_ROOT / "telemetry" / "geometry" / "reference"

CACHE_ALIAS = {
    "barcelona": "catalunya",
    "spafrancorchamps": "spa",
    "mexicocity": "mexico-city",
    "interlagos": "sao-paulo",
    "lasvegas": "las-vegas",
    "yasmarina": "yas-marina",
}

# Prefer cloud-free Clarity mosaic where standard Esri World Imagery has heavy clouds
IMAGERY_OVERRIDE = {
    "silverstone": "silverstone-clarity",
}

TIER_MAP = {
    # 2026 active calendar (Season2026.swift, 23 rounds)
    **{c: "2026" for c in [
        "melbourne", "shanghai", "suzuka", "miami", "montreal", "monaco",
        "barcelona", "spielberg", "silverstone", "spafrancorchamps", "budapest",
        "zandvoort", "monza", "madrid", "baku", "sepang", "singapore", "austin",
        "mexicocity", "interlagos", "lasvegas", "lusail", "yasmarina",
    ]},
    # 2025 season venues not in reshuffled 2026 calendar
    "sakhir": "2025",
    "jeddah": "2025",
    "imola": "2025",
}

# Official FIA GP circuit lengths (m) for sanity/layout verification
OFFICIAL_LENGTH_M = {
    "melbourne": 5278, "shanghai": 5451, "suzuka": 5807, "sakhir": 5412,
    "jeddah": 6174, "miami": 5412, "imola": 4909, "monaco": 3337,
    "barcelona": 4657, "montreal": 4361, "spielberg": 4318, "silverstone": 5891,
    "spafrancorchamps": 7004, "budapest": 4381, "zandvoort": 4259, "monza": 5793,
    "madrid": 5470, "baku": 6003, "sepang": 5543, "singapore": 4940,
    "austin": 5513, "mexicocity": 4304, "interlagos": 4309, "lasvegas": 6201,
    "lusail": 5419, "yasmarina": 5281,
    "hockenheim": 4574, "portimao": 4653, "mugello": 5245, "nurburgring": 5148,
    "istanbul": 5338, "lecastellet": 5842, "sochi": 5848, "magnycours": 4411,
    "estoril": 4182, "kyalami": 4522, "watkinsglen": 5430, "indianapolis": 4192,
    "buenosaires": 4259, "jacarepagua": 5031,
}

# Circuits where public multi-lane boulevards or mid-construction terrain make raw paved width
# much wider than the fenced F1 racing corridor; keep width tightly bounded around racing corridor.
STREET_CORRIDOR_LIMITS = {
    "lasvegas": (5.0, 7.5, 6.2),   # min_half, max_half, prior_half
    "monaco": (4.0, 7.5, 5.5),
    "baku": (3.8, 9.5, 6.0),
    "singapore": (4.5, 8.5, 6.2),
    "jeddah": (5.0, 9.5, 6.5),
    "madrid": (5.5, 7.5, 6.2),
    "montreal": (5.0, 8.0, 6.0),
    "melbourne": (5.0, 8.5, 6.2),
}

DEMOLISHED_CIRCUITS = {"jacarepagua"}
PRESERVE_SURFACE_CIRCUITS = {"miami"}  # Miami already has 0.27 m/px county + FIA timing + 25 reviewed kerbs

# ------------------------------------------------------------------ WGS-84 Ellipsoidal Math
WGS84_A = 6378137.0
WGS84_E2 = 0.0066943799901413165


def wgs84_scales(lat0_deg):
    rad = math.radians(lat0_deg)
    s = math.sin(rad)
    c = math.cos(rad)
    denom = 1.0 - WGS84_E2 * s * s
    M = WGS84_A * (1.0 - WGS84_E2) / (denom ** 1.5)
    N = WGS84_A / math.sqrt(denom)
    return N * c * math.pi / 180.0, M * math.pi / 180.0  # m_per_deg_lon, m_per_deg_lat


def project_lonlat(coords, lon0, lat0):
    sx, sy = wgs84_scales(lat0)
    arr = np.asarray(coords, dtype=np.float64)
    x = (arr[:, 0] - lon0) * sx
    y = (arr[:, 1] - lat0) * sy
    return np.column_stack([x, y])


def unproject_xy(xy, lon0, lat0):
    sx, sy = wgs84_scales(lat0)
    arr = np.asarray(xy, dtype=np.float64)
    lon = arr[:, 0] / sx + lon0
    lat = arr[:, 1] / sy + lat0
    return np.column_stack([lon, lat])


def lon_lat_to_px_vec(lon, lat, z):
    clamped = np.clip(lat, -85.05112878, 85.05112878)
    s = np.sin(np.radians(clamped))
    n = float(2 ** z)
    px = (lon + 180.0) / 360.0 * 256.0 * n
    py = (0.5 - np.log((1.0 + s) / (1.0 - s)) / (4.0 * math.pi)) * 256.0 * n
    return px, py


# ------------------------------------------------------------------ Polyline & Spline Utilities
def dedupe_closed(pts):
    pts = np.asarray(pts, dtype=np.float64)
    out = [pts[0]]
    for p in pts[1:]:
        if np.hypot(p[0] - out[-1][0], p[1] - out[-1][1]) > 1e-4:
            out.append(p)
    if len(out) > 1 and np.hypot(out[0][0] - out[-1][0], out[0][1] - out[-1][1]) < 1e-3:
        out.pop()
    return np.asarray(out, dtype=np.float64)


def closed_length(pts):
    diffs = np.roll(pts, -1, axis=0) - pts
    return float(np.hypot(diffs[:, 0], diffs[:, 1]).sum())


def resample_closed(pts, n):
    pts = dedupe_closed(pts)
    nxt = np.roll(pts, -1, axis=0)
    seg = np.hypot(nxt[:, 0] - pts[:, 0], nxt[:, 1] - pts[:, 1])
    cum = np.concatenate([[0.0], np.cumsum(seg)])
    total = cum[-1]
    targets = np.linspace(0.0, total, n, endpoint=False)
    idx = np.searchsorted(cum, targets, side="right") - 1
    idx = np.clip(idx, 0, len(pts) - 1)
    seg_len = np.maximum(1e-9, seg[idx])
    frac = (targets - cum[idx]) / seg_len
    p0 = pts[idx]
    p1 = nxt[idx]
    return p0 + (p1 - p0) * frac[:, None]


def centripetal_catmull_rom(pts, spacing_m=2.0):
    ps = dedupe_closed(pts)
    n = len(ps)
    out = []
    for i in range(n):
        p0 = ps[(i - 1) % n]
        p1 = ps[i]
        p2 = ps[(i + 1) % n]
        p3 = ps[(i + 2) % n]
        t0 = 0.0
        t1 = max(1e-3, math.sqrt(float(np.hypot(*(p1 - p0)))))
        t2 = t1 + max(1e-3, math.sqrt(float(np.hypot(*(p2 - p1)))))
        t3 = t2 + max(1e-3, math.sqrt(float(np.hypot(*(p3 - p2)))))
        dist12 = float(np.hypot(*(p2 - p1)))
        steps = max(2, int(math.ceil(dist12 / spacing_m)))
        ts = np.linspace(t1, t2, steps, endpoint=False)
        for t in ts:
            a1 = ((t1 - t) * p0 + (t - t0) * p1) / (t1 - t0)
            a2 = ((t2 - t) * p1 + (t - t1) * p2) / (t2 - t1)
            a3 = ((t3 - t) * p2 + (t - t2) * p3) / (t3 - t2)
            b1 = ((t2 - t) * a1 + (t - t0) * a2) / (t2 - t0)
            b2 = ((t3 - t) * a2 + (t - t1) * a3) / (t3 - t1)
            c = ((t2 - t) * b1 + (t - t1) * b2) / (t2 - t1)
            out.append(c)
    return np.asarray(out, dtype=np.float64)


def compute_normals(pts):
    """Unit left-hand normals for a closed loop."""
    prev_p = np.roll(pts, 1, axis=0)
    next_p = np.roll(pts, -1, axis=0)
    tang = next_p - prev_p
    mag = np.maximum(1e-9, np.hypot(tang[:, 0], tang[:, 1]))
    tx, ty = tang[:, 0] / mag, tang[:, 1] / mag
    return np.column_stack([-ty, tx]), np.column_stack([tx, ty])


def signed_area(pts):
    x, y = pts[:, 0], pts[:, 1]
    return 0.5 * float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))


def periodic_gaussian(arr, sigma_pts, weights=None):
    n = len(arr)
    rad = max(1, int(math.ceil(3.0 * sigma_pts)))
    ks = np.arange(-rad, rad + 1)
    kern = np.exp(-0.5 * (ks / max(1e-6, sigma_pts)) ** 2)
    padded = np.concatenate([arr[-rad:], arr, arr[:rad]])
    if weights is None:
        kern /= kern.sum()
        return np.convolve(padded, kern, mode="valid")
    wpad = np.concatenate([weights[-rad:], weights, weights[:rad]])
    num = np.convolve(padded * wpad, kern, mode="valid")
    den = np.convolve(wpad, kern, mode="valid")
    out = np.where(den > 1e-6, num / np.maximum(den, 1e-6), arr)
    return out


def point_to_polyline_dist(pts, poly_closed):
    """Vectorized nearest point & distance from each query point to a closed polyline."""
    a = poly_closed
    b = np.roll(poly_closed, -1, axis=0)
    ab = b - a  # (M, 2)
    ab2 = np.maximum(1e-9, np.sum(ab * ab, axis=1))  # (M,)
    # Chunk queries to bound memory
    n = len(pts)
    nearest = np.zeros_like(pts)
    dists = np.zeros(n, dtype=np.float64)
    seg_idx = np.zeros(n, dtype=np.int64)
    chunk = 256
    for start in range(0, n, chunk):
        p = pts[start:start + chunk]  # (C, 2)
        ap = p[:, None, :] - a[None, :, :]  # (C, M, 2)
        t = np.clip(np.sum(ap * ab[None, :, :], axis=2) / ab2[None, :], 0.0, 1.0)
        q = a[None, :, :] + t[:, :, None] * ab[None, :, :]
        d2 = np.sum((p[:, None, :] - q) ** 2, axis=2)
        best = np.argmin(d2, axis=1)
        rows = np.arange(len(p))
        dists[start:start + chunk] = np.sqrt(d2[rows, best])
        nearest[start:start + chunk] = q[rows, best]
        seg_idx[start:start + chunk] = best
    return dists, nearest, seg_idx


# ------------------------------------------------------------------ OSM Centerline Extraction
def extract_osm_centerline(cid, ref_xy, lon0, lat0, expected_len_m):
    """Extract an exact closed OSM centerline guided by ref_xy via Dijkstra on the OSM way graph."""
    osm_path = OSM_DIR / f"{cid}.json"
    if not osm_path.exists():
        return None, "no-osm-file"
    try:
        doc = json.loads(osm_path.read_text())
    except Exception:
        return None, "bad-osm-json"

    elements = doc.get("elements", [])
    nodes = {}
    ways = {}
    relations = []
    for el in elements:
        t = el.get("type")
        if t == "node":
            nodes[el["id"]] = (el["lon"], el["lat"])
        elif t == "way":
            ways[el["id"]] = el
        elif t == "relation":
            relations.append(el)

    if not ways or not nodes:
        return None, "empty-osm"

    # Identify ways in circuit/motor relations (bonus priority)
    rel_way_ids = set()
    for rel in relations:
        tags = rel.get("tags", {})
        if tags.get("type") == "circuit" or "motor" in tags.get("sport", "") or tags.get("route") in ("raceway", "circuit", "motorsport"):
            for m in rel.get("members", []):
                if m.get("type") == "way" and m.get("role", "") not in ("pit", "pit_lane", "pitlane", "runoff"):
                    rel_way_ids.add(m["ref"])

    # Collect candidate ways: raceways first; for street circuits also include relation ways & corridor roads
    def is_pit_or_kart(tags):
        if tags.get("raceway") in ("pit_lane", "pitlane", "escape_road", "service"):
            return True
        if tags.get("service") in ("pit_lane", "pitlane", "parking_aisle", "driveway"):
            return True
        if tags.get("sport") == "karting":
            return True
        name = tags.get("name", "").lower()
        if "pit lane" in name or "pitlane" in name or "pit entry" in name or "pit exit" in name or "kart" in name:
            return True
        if tags.get("area") == "yes" or tags.get("area:highway"):
            return True
        return False

    raceway_ways = []
    street_ways = []
    for wid, w in ways.items():
        tags = w.get("tags", {})
        if is_pit_or_kart(tags):
            continue
        nds = [nid for nid in w.get("nodes", []) if nid in nodes]
        if len(nds) < 2:
            continue
        hw = tags.get("highway", "")
        if hw == "raceway":
            raceway_ways.append((wid, nds, tags, wid in rel_way_ids))
        elif wid in rel_way_ids or hw in ("primary", "secondary", "tertiary", "trunk", "unclassified", "residential", "service"):
            street_ways.append((wid, nds, tags, wid in rel_way_ids))

    # Helper to run reference-guided 4-anchor Dijkstra on a given way subset
    ref_dense = resample_closed(ref_xy, max(400, int(round(closed_length(ref_xy) / 5.0))))
    _, ref_tang = compute_normals(ref_dense)

    def try_extract(way_list, corridor_m=55.0):
        if not way_list:
            return None
        # Project all referenced OSM nodes to local XY
        used_nids = set()
        for _, nds, _, _ in way_list:
            used_nids.update(nds)
        nid_list = list(used_nids)
        nid_coords = [nodes[nid] for nid in nid_list]
        nid_xy_arr = project_lonlat(nid_coords, lon0, lat0)
        nid_xy = {nid: nid_xy_arr[i] for i, nid in enumerate(nid_list)}

        # Compute node distances & nearest ref indices
        nd_dists, _, nd_ref_idx = point_to_polyline_dist(nid_xy_arr, ref_dense)
        nd_dist_map = {nid: float(nd_dists[i]) for i, nid in enumerate(nid_list)}
        nd_ref_map = {nid: int(nd_ref_idx[i]) for i, nid in enumerate(nid_list)}

        # Build directed graph with reference-aligned edge weights
        adj = {}
        edge_count = 0
        for wid, nds, tags, in_rel in way_list:
            hw = tags.get("highway", "")
            is_rw = (hw == "raceway")
            oneway = tags.get("oneway", "")
            for k in range(len(nds) - 1):
                u, v = nds[k], nds[k + 1]
                if nd_dist_map[u] > corridor_m and nd_dist_map[v] > corridor_m:
                    continue
                pu, pv = nid_xy[u], nid_xy[v]
                seg = pv - pu
                L = float(np.hypot(seg[0], seg[1]))
                if L < 1e-4:
                    continue
                # Midpoint distance to ref
                mid = 0.5 * (pu + pv)
                md = 0.5 * (nd_dist_map[u] + nd_dist_map[v])
                r_idx = nd_ref_map[u]
                rt = ref_tang[r_idx]
                cos_fwd = float((seg[0] * rt[0] + seg[1] * rt[1]) / L)

                # Penalty factors
                rel_bonus = 0.75 if in_rel else (0.9 if is_rw else 1.35)
                dist_pen = 1.0 + (md / 12.0) ** 2

                # Forward direction u -> v
                # Allow traversal if aligned with ref (or near layout update zone)
                if cos_fwd > -0.2:
                    ang_pen = 1.0 + 3.0 * max(0.0, 1.0 - max(0.0, cos_fwd))
                    w_fwd = L * rel_bonus * dist_pen * ang_pen
                    adj.setdefault(u, []).append((v, w_fwd, L))
                    edge_count += 1
                # Reverse direction v -> u (unless strictly oneway AND misaligned)
                cos_rev = -cos_fwd
                if cos_rev > -0.2:
                    ow_pen = 4.0 if oneway == "yes" else 1.0
                    ang_pen = 1.0 + 3.0 * max(0.0, 1.0 - max(0.0, cos_rev))
                    w_rev = L * rel_bonus * dist_pen * ang_pen * ow_pen
                    adj.setdefault(v, []).append((u, w_rev, L))
                    edge_count += 1

        if edge_count < 20:
            return None

        # Pick 8 well-spaced anchor checkpoints around the reference loop
        n_anchors = 8
        anchors = []
        M = len(ref_dense)
        for a_i in range(n_anchors):
            target_idx = (a_i * M) // n_anchors
            target_pt = ref_dense[target_idx]
            target_t = ref_tang[target_idx]
            # Find best OSM node in adj within 20m of target_pt whose outgoing edge aligns with target_t
            best_nid = None
            best_score = 1e9
            for nid in adj.keys():
                d = float(np.hypot(*(nid_xy[nid] - target_pt)))
                if d > 22.0:
                    continue
                # Check best outgoing edge alignment
                best_cos = -1.0
                for v, _, L in adj[nid]:
                    vec = nid_xy[v] - nid_xy[nid]
                    c = float((vec[0] * target_t[0] + vec[1] * target_t[1]) / max(1e-6, L))
                    best_cos = max(best_cos, c)
                if best_cos < 0.4:
                    continue
                sc = d + 10.0 * (1.0 - best_cos)
                if sc < best_score:
                    best_score = sc
                    best_nid = nid
            if best_nid is not None and (not anchors or anchors[-1] != best_nid):
                anchors.append(best_nid)

        if len(anchors) < 4:
            return None

        def dijkstra(src, dst):
            pq = [(0.0, src)]
            dist = {src: 0.0}
            parent = {}
            while pq:
                d, u = heapq.heappop(pq)
                if d > dist.get(u, 1e18):
                    continue
                if u == dst:
                    path = [dst]
                    cur = dst
                    while cur != src:
                        cur = parent[cur]
                        path.append(cur)
                    path.reverse()
                    return path
                for v, w, _ in adj.get(u, ()):
                    nd = d + w
                    if nd < dist.get(v, 1e18):
                        dist[v] = nd
                        parent[v] = u
                        heapq.heappush(pq, (nd, v))
            return None

        full_nodes = []
        for k in range(len(anchors)):
            a = anchors[k]
            b = anchors[(k + 1) % len(anchors)]
            seg_path = dijkstra(a, b)
            if not seg_path:
                return None
            full_nodes.extend(seg_path[:-1])

        if len(full_nodes) < 30:
            return None
        loop_xy = np.asarray([nid_xy[nid] for nid in full_nodes], dtype=np.float64)
        loop_xy = dedupe_closed(loop_xy)
        if len(loop_xy) < 30:
            return None
        L = closed_length(loop_xy)
        # Verify loop length is plausible relative to official length (or reference length)
        target_L = expected_len_m or closed_length(ref_xy)
        if not (0.93 * target_L <= L <= 1.07 * target_L):
            return None
        # Verify loop isn't jumping onto an alternate non-F1 layout (e.g. Paul Ricard no-chicane, Nurburgring GT chicane).
        # Known post-bacinger layout updates (Melbourne 2022 T9-10, Barcelona 2023 final corner) get wider allowance.
        d_to_ref, _, _ = point_to_polyline_dist(loop_xy, ref_dense)
        max_allowed = 85.0 if cid in ("melbourne", "barcelona") else 20.0
        if float(np.median(d_to_ref)) > 15.0 or float(np.percentile(d_to_ref, 90)) > 25.0 or float(np.max(d_to_ref)) > max_allowed:
            return None
        # Check for catastrophic backtracks (sharp >150 deg reversals at a single vertex)
        v1 = loop_xy - np.roll(loop_xy, 1, axis=0)
        v2 = np.roll(loop_xy, -1, axis=0) - loop_xy
        l1 = np.maximum(1e-6, np.hypot(v1[:, 0], v1[:, 1]))
        l2 = np.maximum(1e-6, np.hypot(v2[:, 0], v2[:, 1]))
        dots = (v1[:, 0] * v2[:, 0] + v1[:, 1] * v2[:, 1]) / (l1 * l2)
        if int(np.sum(dots < -0.7)) > 2:
            return None
        return loop_xy

    # Try pure highway=raceway first (cleanest for permanent & semi-permanent F1 tracks)
    loop = try_extract(raceway_ways, corridor_m=85.0)
    if loop is not None:
        return loop, f"osm-raceway({len(loop)}pts)"

    # Try circuit relation ways + raceways + street roads for street circuits
    if street_ways:
        rel_only = [w for w in raceway_ways + street_ways if w[3]]
        loop = try_extract(rel_only, corridor_m=50.0)
        if loop is not None:
            return loop, f"osm-relation({len(loop)}pts)"
        loop = try_extract(raceway_ways + street_ways, corridor_m=28.0)
        if loop is not None:
            return loop, f"osm-streets({len(loop)}pts)"

    return None, "osm-no-closed-loop"


# ------------------------------------------------------------------ OpenF1 Telemetry ICP
def fit_openf1_icp(lap_xy, circuit_xy, iterations=18):
    """Robust WGS-84 similarity + trimmed ICP alignment of an OpenF1 lap onto circuit_xy."""
    src_raw = np.asarray(lap_xy, dtype=np.float64)
    # Filter isolated OpenF1 teleport spikes (>2000 dm = 200 m jump in a single sample)
    keep = [0]
    for k in range(1, len(src_raw)):
        if np.hypot(src_raw[k, 0] - src_raw[keep[-1], 0], src_raw[k, 1] - src_raw[keep[-1], 1]) < 2000.0:
            keep.append(k)
    src = src_raw[keep] if len(keep) >= 40 else src_raw
    tgt = resample_closed(circuit_xy, 512)
    # Initial 256-sample cross-correlation search across both directions
    n_init = 256
    # Resample open or closed lap
    segs = np.hypot(np.diff(src[:, 0]), np.diff(src[:, 1]))
    cum = np.concatenate([[0.0], np.cumsum(segs)])
    if cum[-1] < 100:
        return None
    u = np.linspace(0.0, cum[-1], n_init, endpoint=False)
    idx = np.clip(np.searchsorted(cum, u, side="right") - 1, 0, len(src) - 2)
    frac = (u - cum[idx]) / np.maximum(1e-9, segs[idx])
    s256 = src[idx] + (src[idx + 1] - src[idx]) * frac[:, None]
    t256 = resample_closed(circuit_xy, n_init)

    cs = s256.mean(axis=0)
    ct = t256.mean(axis=0)
    a = s256 - cs
    b = t256 - ct
    denom = float(np.sum(a * a))
    if denom < 1.0:
        return None

    best_err = 1e18
    best_params = None
    best_dir = 1
    for direction in (1, -1):
        b_dir = b if direction == 1 else b[::-1]
        for off in range(n_init):
            q = np.roll(b_dir, -off, axis=0)
            dot = float(np.sum(a[:, 0] * q[:, 0] + a[:, 1] * q[:, 1]))
            cross = float(np.sum(a[:, 0] * q[:, 1] - a[:, 1] * q[:, 0]))
            rx, ry = dot / denom, cross / denom
            mx = rx * a[:, 0] - ry * a[:, 1]
            my = ry * a[:, 0] + rx * a[:, 1]
            err = float(np.mean((mx - q[:, 0]) ** 2 + (my - q[:, 1]) ** 2))
            if err < best_err:
                best_err = err
                best_params = (cs, ct, rx, ry)
                best_dir = direction

    cs, ct, rx, ry = best_params
    p = src - cs
    cur = np.column_stack([rx * p[:, 0] - ry * p[:, 1], ry * p[:, 0] + rx * p[:, 1]]) + ct

    # Trimmed ICP refinement onto dense circuit polyline
    for it in range(iterations):
        dists, nearest, _ = point_to_polyline_dist(cur, tgt)
        # Reject top 5% worst outliers (e.g. start/finish gap or excursion) once roughly aligned
        thresh = max(8.0, float(np.percentile(dists, 95))) if it >= 2 else 1e9
        mask = dists <= thresh
        if mask.sum() < 20:
            mask = np.ones(len(cur), dtype=bool)
        S = cur[mask]
        T = nearest[mask]
        mu_s = S.mean(axis=0)
        mu_t = T.mean(axis=0)
        ds = S - mu_s
        dt = T - mu_t
        den = float(np.sum(ds * ds))
        if den < 1e-6:
            break
        dot = float(np.sum(ds[:, 0] * dt[:, 0] + ds[:, 1] * dt[:, 1]))
        cross = float(np.sum(ds[:, 0] * dt[:, 1] - ds[:, 1] * dt[:, 0]))
        rrx, rry = dot / den, cross / den
        cur_p = cur - mu_s
        nxt = np.column_stack([rrx * cur_p[:, 0] - rry * cur_p[:, 1], rry * cur_p[:, 0] + rrx * cur_p[:, 1]]) + mu_t
        step_move = float(np.max(np.hypot(nxt[:, 0] - cur[:, 0], nxt[:, 1] - cur[:, 1])))
        cur = nxt
        if step_move < 0.005:
            break

    dists, _, _ = point_to_polyline_dist(cur, tgt)
    rms = float(np.sqrt(np.mean(dists ** 2)))
    return {
        "mapped_xy": cur,
        "dists": dists,
        "rms": rms,
        "p50": float(np.median(dists)),
        "p95": float(np.percentile(dists, 95)),
        "max": float(np.max(dists)),
        "direction": best_dir,
    }


def load_openf1_lap(cid):
    p = OPENF1_DIR / f"{cid}_lap.json"
    if not p.exists():
        return None
    try:
        doc = json.loads(p.read_text())
        locs = doc.get("locations", [])
        if len(locs) < 40:
            return None
        xy = np.asarray([[float(pt["x"]), float(pt["y"])] for pt in locs], dtype=np.float64)
        return doc, xy
    except Exception:
        return None


# ------------------------------------------------------------------ Imagery Sampling & Viterbi Tracking
def load_mosaic(cid):
    folder = IMAGERY_OVERRIDE.get(cid) or CACHE_ALIAS.get(cid, cid)
    d = IMAGERY_ROOT / folder
    m_img = d / "mosaic.jpg"
    m_meta = d / "mosaic.json"
    if not m_img.exists() or not m_meta.exists():
        # Fall back from override if missing
        folder = CACHE_ALIAS.get(cid, cid)
        d = IMAGERY_ROOT / folder
        m_img = d / "mosaic.jpg"
        m_meta = d / "mosaic.json"
    if not m_img.exists() or not m_meta.exists():
        return None, None, None
    meta = json.loads(m_meta.read_text())
    if "zoom" not in meta and "z" in meta:
        meta["zoom"] = meta["z"]
    arr = np.asarray(Image.open(m_img).convert("RGB"), dtype=np.float32)
    return arr, meta, folder


def sample_profiles_vec(img, meta, pts_xy, normals, lon0, lat0, range_m=22.0, step_m=0.25):
    """Vectorized bilinear RGB sampling along +-range_m normals at every station."""
    offsets = np.arange(-range_m, range_m + 1e-6, step_m)  # (K,)
    # World XY coordinates of all profile points: (N, K, 2)
    world_x = pts_xy[:, 0:1] + normals[:, 0:1] * offsets[None, :]
    world_y = pts_xy[:, 1:2] + normals[:, 1:2] * offsets[None, :]
    sx, sy = wgs84_scales(lat0)
    lon = world_x / sx + lon0
    lat = world_y / sy + lat0
    gpx, gpy = lon_lat_to_px_vec(lon, lat, meta["zoom"])
    px = gpx - float(meta["originPx"][0])
    py = gpy - float(meta["originPx"][1])

    h, w = img.shape[:2]
    valid = (px >= 0) & (py >= 0) & (px < w - 1) & (py < h - 1)
    ix = np.clip(np.floor(px).astype(np.int32), 0, w - 2)
    iy = np.clip(np.floor(py).astype(np.int32), 0, h - 2)
    fx = (px - ix)[..., None]
    fy = (py - iy)[..., None]
    c00 = img[iy, ix]
    c10 = img[iy, ix + 1]
    c01 = img[iy + 1, ix]
    c11 = img[iy + 1, ix + 1]
    rgb = c00 * (1 - fx) * (1 - fy) + c10 * fx * (1 - fy) + c01 * (1 - fx) * fy + c11 * fx * fy
    # Also mark black mosaic padding tiles (RGB == 0,0,0) invalid
    not_black = np.any(rgb > 2.0, axis=-1)
    valid = valid & not_black
    return rgb, valid, offsets


def compute_edge_evidence(rgb, valid, offsets, d_grid, side_sign):
    """Compute per-station edge evidence E(N, D) for offsets in d_grid along side_sign (+1 left, -1 right)."""
    N, K, _ = rgb.shape
    step_m = float(offsets[1] - offsets[0])
    center = K // 2

    R, G, B = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    I = 0.299 * R + 0.587 * G + 0.114 * B
    mx = np.maximum(np.maximum(R, G), B)
    mn = np.minimum(np.minimum(R, G), B)
    chroma = mx - mn
    greenness = G - 0.5 * (R + B)

    # Local road reference color from central [-2.0m, +2.0m]
    c_rad = int(round(2.0 / step_m))
    c_slice = slice(center - c_rad, center + c_rad + 1)
    r0 = np.median(R[:, c_slice], axis=1, keepdims=True)
    g0 = np.median(G[:, c_slice], axis=1, keepdims=True)
    b0 = np.median(B[:, c_slice], axis=1, keepdims=True)
    I0 = 0.299 * r0 + 0.587 * g0 + 0.114 * b0
    chroma0 = np.maximum(np.maximum(r0, g0), b0) - np.minimum(np.minimum(r0, g0), b0)

    # Detect cloud whiteout or pitch-black shadow/tunnel across the corridor
    corridor_I = I[:, center - int(round(12 / step_m)):center + int(round(12 / step_m)) + 1]
    is_cloud = (np.percentile(corridor_I, 15, axis=1) > 195.0)
    is_tunnel = (np.percentile(corridor_I, 85, axis=1) < 35.0)
    center_ok = (chroma0[:, 0] < 38.0) & (I0[:, 0] >= 14.0) & (I0[:, 0] <= 205.0) & (~is_cloud) & (~is_tunnel)

    # Adaptive road similarity: close in RGB to local road AND achromatic (works for BOTH dark fresh tarmac and light gray tarmac!)
    color_dist = np.sqrt((R - r0) ** 2 + (G - g0) ** 2 + (B - b0) ** 2)
    grayness = 1.0 - np.clip((chroma - 12.0) / 50.0, 0.0, 1.0)
    road_sim = np.exp(-0.5 * (color_dist / 32.0) ** 2) * grayness
    # Extra penalty for clearly green grass or vivid paint
    road_sim = np.where(greenness > 12.0, road_sim * 0.25, road_sim)
    road_sim = np.where(chroma > 42.0, road_sim * 0.2, road_sim)

    # White edge line ridge: bright & achromatic relative to local road
    white_thresh = np.maximum(125.0, I0 + 34.0)
    white_ridge = np.clip((I - white_thresh) / 50.0, 0.0, 1.0) * (1.0 - np.clip((chroma - 18.0) / 38.0, 0.0, 1.0))

    # Vivid chromatic paint (red/orange/blue/turquoise/green kerbs & painted aprons)
    red_paint = np.clip((R - np.maximum(G, B) - 18.0) / 55.0, 0.0, 1.0) * (R > 95.0)
    cyan_blue_paint = np.clip((np.maximum(G, B) - R - 14.0) / 45.0, 0.0, 1.0) * (np.maximum(G, B) > 75.0)
    paint_score = np.maximum(red_paint, cyan_blue_paint)

    D = len(d_grid)
    ev = np.zeros((N, D), dtype=np.float32)
    white_at = np.zeros((N, D), dtype=np.float32)
    w1 = max(1, int(round(1.0 / step_m)))  # 1m window

    for j, d in enumerate(d_grid):
        k = int(round(center + side_sign * d / step_m))
        # Inward window [d-1.75m, d-0.5m], outward window [d+0.5m, d+2.5m]
        if side_sign > 0:
            in_lo, in_hi = k - int(round(1.75 / step_m)), k - int(round(0.5 / step_m))
            out_lo, out_hi = k + int(round(0.5 / step_m)), k + int(round(2.5 / step_m))
            w_lo, w_hi = k - w1 // 2, k + w1 // 2 + 1
            kp_lo, kp_hi = k, k + int(round(2.25 / step_m))
        else:
            in_lo, in_hi = k + int(round(0.5 / step_m)), k + int(round(1.75 / step_m))
            out_lo, out_hi = k - int(round(2.5 / step_m)), k - int(round(0.5 / step_m))
            w_lo, w_hi = k - w1 // 2, k + w1 // 2 + 1
            kp_lo, kp_hi = k - int(round(2.25 / step_m)), k + 1

        if min(in_lo, out_lo, w_lo, kp_lo) < 0 or max(in_hi, out_hi, w_hi, kp_hi) >= K:
            continue

        ok = valid[:, k] & valid[:, in_lo] & valid[:, out_hi - 1]
        in_sim = road_sim[:, in_lo:in_hi].mean(axis=1)
        out_sim = road_sim[:, out_lo:out_hi].mean(axis=1)
        drop = np.maximum(0.0, in_sim - out_sim) * (in_sim > 0.35) * (out_sim < 0.60)

        w_peak = white_ridge[:, w_lo:w_hi].max(axis=1) * np.where(in_sim > 0.35, 1.0, 0.35)
        paint_out = paint_score[:, kp_lo:kp_hi].max(axis=1) * (in_sim > 0.35)
        green_out = np.clip(greenness[:, out_lo:out_hi].mean(axis=1) / 45.0, 0.0, 0.6) * (in_sim > 0.35)
        grad = np.abs(I[:, out_lo:out_hi].mean(axis=1) - I[:, in_lo:in_hi].mean(axis=1))
        grad_e = np.clip((grad - 14.0) / 70.0, 0.0, 0.65) * (in_sim > 0.35)

        score = 1.05 * drop + 0.95 * w_peak + 0.65 * paint_out + 0.35 * green_out + 0.35 * grad_e
        score = np.where(ok & center_ok, score, 0.0)
        ev[:, j] = score
        white_at[:, j] = np.where(ok & center_ok, np.maximum(w_peak, 0.8 * paint_out), 0.0)

    # Suppress paved-apron / pit-lane overshoot: if a crisp white line or painted kerb/apron appears
    # inward (score >= 0.45), discount non-paint candidates further out by > 1.25 m.
    strong_mark = white_at >= 0.45
    has_mark = strong_mark.any(axis=1)
    first_mark_idx = np.argmax(strong_mark, axis=1)
    d_step = float(d_grid[1] - d_grid[0])
    pad_idx = int(round(1.25 / d_step))
    j_idx = np.arange(D)[None, :]
    outer_of_mark = has_mark[:, None] & (j_idx > first_mark_idx[:, None] + pad_idx) & (white_at < 0.45)
    ev = np.where(outer_of_mark, ev * 0.30, ev)
    return ev, center_ok


def circular_viterbi_track(ev, d_grid, prior_m=6.2, min_m=3.5, max_m=12.5, smooth_lambda=3.2):
    """Find globally smooth circular optimal offset curve d(i) around a closed lap."""
    N, D = ev.shape
    d_step = float(d_grid[1] - d_grid[0])
    in_bounds = (d_grid >= min_m - 1e-6) & (d_grid <= max_m + 1e-6)

    # Mild quadratic prior toward prior_m (weak where imagery evidence is strong, stronger where occluded)
    max_ev = ev.max(axis=1, keepdims=True)  # (N, 1)
    prior_weight = np.where(max_ev < 0.25, 0.08, 0.012)
    prior_pen = prior_weight * ((d_grid[None, :] - prior_m) ** 2)
    # Bounds penalty
    oob_pen = np.where(in_bounds[None, :], 0.0, 50.0)
    emission = -ev + prior_pen + oob_pen  # lower is better

    # Allowed step per station (2 m spacing): up to +-3 grid steps (+-0.75 m per 2 m = 20 deg taper max)
    max_jump = 3
    shifts = np.arange(-max_jump, max_jump + 1)
    trans_cost = smooth_lambda * ((shifts * d_step) ** 2)

    # Double-pass circular Viterbi: run over 2*N stations and take the second lap
    dp = emission[0].copy()
    back = np.zeros((2 * N, D), dtype=np.int16)
    for t in range(1, 2 * N):
        em = emission[t % N]
        best_cost = np.full(D, 1e18, dtype=np.float64)
        best_prev = np.zeros(D, dtype=np.int16)
        for s, tc in zip(shifts, trans_cost):
            if s == 0:
                cand = dp + tc
                idx_prev = np.arange(D, dtype=np.int16)
            elif s > 0:
                # prev = j - s
                cand = np.full(D, 1e18, dtype=np.float64)
                cand[s:] = dp[:-s] + tc
                idx_prev = np.clip(np.arange(D) - s, 0, D - 1).astype(np.int16)
            else:
                # prev = j - s = j + |s|
                k = -s
                cand = np.full(D, 1e18, dtype=np.float64)
                cand[:-k] = dp[k:] + tc
                idx_prev = np.clip(np.arange(D) + k, 0, D - 1).astype(np.int16)
            better = cand < best_cost
            best_cost = np.where(better, cand, best_cost)
            best_prev = np.where(better, idx_prev, best_prev)
        dp = best_cost + em
        back[t] = best_prev

    # Backtrack from best end state through the second lap (N..2N-1)
    path_idx = np.zeros(2 * N, dtype=np.int16)
    path_idx[2 * N - 1] = int(np.argmin(dp))
    for t in range(2 * N - 1, 0, -1):
        path_idx[t - 1] = back[t, path_idx[t]]

    chosen_idx = path_idx[N:2 * N]
    chosen_d = d_grid[chosen_idx]
    chosen_ev = ev[np.arange(N), chosen_idx]
    return chosen_d, chosen_ev


def detect_imagery_kerbs(rgb, valid, offsets, edge_m, side_sign, curvature, spacing_m):
    """Detect real painted kerb runs (red/white or vivid alternating paint) along curved zones."""
    N, K, _ = rgb.shape
    step_m = float(offsets[1] - offsets[0])
    center = K // 2
    R, G, B = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    mx = np.maximum(np.maximum(R, G), B)
    mn = np.minimum(np.minimum(R, G), B)
    chroma = mx - mn
    I = 0.299 * R + 0.587 * G + 0.114 * B

    # Paint pixel masks (account for subpixel mixing of red+white kerb blocks at 0.4-0.55 m/px)
    is_red = (R > 105.0) & (R > G * 1.22) & (R > B * 1.22)
    is_white = (mn > 168.0) & (chroma < 45.0) & (I > 172.0)

    # Dilate curvature mask by 30m so corner entry/exit kerbs are included
    in_corner = np.abs(curvature) > 0.0045
    dil_r = max(1, int(round(28.0 / spacing_m)))
    pad = np.concatenate([in_corner[-dil_r:], in_corner, in_corner[:dil_r]])
    near_corner = np.convolve(pad.astype(np.int32), np.ones(2 * dil_r + 1, dtype=np.int32), mode="valid") > 0

    station_paint = np.zeros(N, dtype=np.int8)  # 0=none, 1=red, 2=white, 3=both
    for i in range(N):
        if not near_corner[i]:
            continue
        d0 = max(1.0, edge_m[i] - 0.5)
        d1 = min(offsets[-1] - 0.5, edge_m[i] + 2.25)
        k0 = int(round(center + side_sign * d0 / step_m))
        k1 = int(round(center + side_sign * d1 / step_m))
        lo, hi = min(k0, k1), max(k0, k1) + 1
        if lo < 0 or hi > K or not valid[i, lo:hi].all():
            continue
        r_cnt = int(is_red[i, lo:hi].sum())
        w_cnt = int(is_white[i, lo:hi].sum())
        if r_cnt >= 2 and w_cnt >= 1:
            station_paint[i] = 3
        elif r_cnt >= 2:
            station_paint[i] = 1
        elif w_cnt >= 2:
            station_paint[i] = 2

    # Require red/white alternation or co-occurrence within +-4m
    rad = max(1, int(round(4.0 / spacing_m)))
    has_kerb = np.zeros(N, dtype=bool)
    for i in range(N):
        if station_paint[i] == 0:
            continue
        if station_paint[i] == 3:
            has_kerb[i] = True
            continue
        # Check neighbors for opposite color
        has_r = station_paint[i] == 1
        has_w = station_paint[i] == 2
        for k in range(-rad, rad + 1):
            p = station_paint[(i + k) % N]
            if p in (1, 3):
                has_r = True
            if p in (2, 3):
                has_w = True
        if has_r and has_w:
            has_kerb[i] = True

    # Bridge tiny <= 4m gaps inside a kerb run, then keep runs >= 10m with >= 25% red stations
    gap_max = max(1, int(round(4.0 / spacing_m)))
    mask = has_kerb.copy()
    for i in range(N):
        if has_kerb[i]:
            for g in range(2, gap_max + 2):
                if has_kerb[(i + g) % N]:
                    for m in range(1, g):
                        mask[(i + m) % N] = True
                    break

    # Extract circular runs
    if mask.all():
        return []
    first_false = int(np.argmin(mask))
    runs = []
    cur = []
    for k in range(1, N + 1):
        idx = (first_false + k) % N
        if mask[idx]:
            cur.append(idx)
        else:
            if len(cur) * spacing_m >= 10.0:
                red_frac = sum(1 for c in cur if station_paint[c] in (1, 3)) / len(cur)
                if red_frac >= 0.25:
                    runs.append(cur)
            cur = []
    if len(cur) * spacing_m >= 10.0:
        red_frac = sum(1 for c in cur if station_paint[c] in (1, 3)) / len(cur)
        if red_frac >= 0.25:
            runs.append(cur)
    return runs


def constrain_curvature_widths(pts_xy, normals, width_m, side_sign, spacing_m):
    """Smooth widths and constrain inside offsets by bend radius so offset curves NEVER fold."""
    N = len(pts_xy)
    # Periodic Gaussian fairing (sigma = 4 m)
    w = periodic_gaussian(width_m, 4.0 / spacing_m)
    # Compute signed curvature from normals
    a = np.roll(normals, 1, axis=0)
    b = np.roll(normals, -1, axis=0)
    curv = np.arctan2(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0], a[:, 0] * b[:, 0] + a[:, 1] * b[:, 1]) / (2.0 * spacing_m)
    inside_curv = curv * side_sign

    # Radius limit with gradual 32 m ramp approach (identical principle to surface-overlay.ts)
    rad_pts = int(math.ceil(32.0 / spacing_m))
    safe = w.copy()
    for i in range(N):
        lim = 1e9
        for k in range(-rad_pts, rad_pts + 1):
            j = (i + k) % N
            ic = inside_curv[j]
            if ic > 1e-4:
                lim = min(lim, 0.74 / ic + abs(k) * spacing_m * 0.13)
        safe[i] = min(w[i], max(2.5, lim))

    # 2.5 m fairing + strict local fold guard
    faired = periodic_gaussian(safe, 2.5 / spacing_m)
    for i in range(N):
        ic = inside_curv[i]
        if ic > 1e-4:
            faired[i] = min(faired[i], max(2.2, 0.85 / ic))
    return faired, curv


# ------------------------------------------------------------------ Shapely Surface Builder
def build_surface_geojson(cid, pts_xy, normals, wl, wr, kerb_runs_l, kerb_runs_r, lon0, lat0, meta_info):
    """Build Shapely-validated CircuitEdgeDocument-compliant GeoJSON FeatureCollection."""
    N = len(pts_xy)
    left_xy = pts_xy + normals * wl[:, None]
    right_xy = pts_xy - normals * wr[:, None]

    # Check if centerline or edges self-intersect (e.g. Suzuka figure-8!)
    center_ring = LineString(np.vstack([pts_xy, pts_xy[0]]))
    left_ring_ls = LineString(np.vstack([left_xy, left_xy[0]]))
    right_ring_ls = LineString(np.vstack([right_xy, right_xy[0]]))
    is_figure8 = (not center_ring.is_simple) or (not left_ring_ls.is_simple) or (not right_ring_ls.is_simple)

    def to_ll_list(arr):
        ll = unproject_xy(arr, lon0, lat0)
        return [[round(float(p[0]), 8), round(float(p[1]), 8)] for p in ll]

    left_is_inner = signed_area(pts_xy) > 0
    features = []

    if not is_figure8:
        outer_xy = right_xy if left_is_inner else left_xy
        inner_xy = left_xy if left_is_inner else right_xy
        # Orient exterior CCW (positive area), interior CW (negative area)
        if signed_area(outer_xy) < 0:
            outer_xy = outer_xy[::-1]
        if signed_area(inner_xy) > 0:
            inner_xy = inner_xy[::-1]
        outer_ll = to_ll_list(np.vstack([outer_xy, outer_xy[0]]))
        inner_ll = to_ll_list(np.vstack([inner_xy, inner_xy[0]]))
        poly = Polygon(outer_ll, [inner_ll])
        if poly.is_valid and len(poly.interiors) == 1:
            features.append({
                "type": "Feature",
                "properties": {"kind": "road_surface", "verified": False, "fill": "#303030"},
                "geometry": {"type": "Polygon", "coordinates": [outer_ll, inner_ll]},
            })
        else:
            # Rare pinch: fall back to clean split ribbons
            is_figure8 = True

    if is_figure8:
        # Split closed track into 2 (or 4) overlapping simple polygons so eoFill never punches a hole at the crossover!
        # Find 2 split stations maximally far from any self-intersection point (e.g. N//4 and 3*N//4 away from crossing)
        # To be 100% general, split into 4 overlapping quarters (2-station overlap at joins) — every quarter is a simple open ribbon!
        n_parts = 4
        for p_idx in range(n_parts):
            i0 = (p_idx * N) // n_parts
            i1 = ((p_idx + 1) * N) // n_parts
            # Include 2 extra stations of overlap so there is zero hairline crack between pieces
            idxs = [k % N for k in range(i0, i1 + 2)]
            l_part = left_xy[idxs]
            r_part = right_xy[idxs][::-1]
            ring_xy = np.vstack([l_part, r_part])
            if signed_area(ring_xy) < 0:
                ring_xy = ring_xy[::-1]
            ring_ll = to_ll_list(np.vstack([ring_xy, ring_xy[0]]))
            poly = Polygon(ring_ll)
            if not poly.is_valid:
                poly = poly.buffer(0)
            if poly.geom_type == "Polygon":
                coords = [list(map(lambda c: [round(c[0], 8), round(c[1], 8)], poly.exterior.coords))]
                for hole in poly.interiors:
                    coords.append(list(map(lambda c: [round(c[0], 8), round(c[1], 8)], hole.coords)))
                features.append({
                    "type": "Feature",
                    "properties": {"kind": "road_surface", "verified": False, "fill": "#303030"},
                    "geometry": {"type": "Polygon", "coordinates": coords},
                })
            elif poly.geom_type == "MultiPolygon":
                for sub in poly.geoms:
                    coords = [list(map(lambda c: [round(c[0], 8), round(c[1], 8)], sub.exterior.coords))]
                    features.append({
                        "type": "Feature",
                        "properties": {"kind": "road_surface", "verified": False, "fill": "#303030"},
                        "geometry": {"type": "Polygon", "coordinates": coords},
                    })

    # Road edge lines (inner and outer)
    for side, edge_xy in [("left", left_xy), ("right", right_xy)]:
        edge_side = "inner" if ((side == "left") == left_is_inner) else "outer"
        if is_figure8:
            # Split edge lines into non-self-intersecting segments for Shapely simplicity
            n_parts = 4
            for p_idx in range(n_parts):
                i0 = (p_idx * N) // n_parts
                i1 = ((p_idx + 1) * N) // n_parts
                idxs = [k % N for k in range(i0, i1 + 1)]
                features.append({
                    "type": "Feature",
                    "properties": {
                        "kind": "road_edge",
                        "side": side,
                        "edgeSide": edge_side,
                        "verified": False,
                        "weak": False,
                        "confidence": round(float(meta_info["meanConfidence"]), 3),
                        "strokeUnits": "screen-pixels",
                        "strokePixels": 2,
                    },
                    "geometry": {"type": "LineString", "coordinates": to_ll_list(edge_xy[idxs])},
                })
        else:
            features.append({
                "type": "Feature",
                "properties": {
                    "kind": "road_edge",
                    "side": side,
                    "edgeSide": edge_side,
                    "verified": False,
                    "weak": False,
                    "confidence": round(float(meta_info["meanConfidence"]), 3),
                    "strokeUnits": "screen-pixels",
                    "strokePixels": 2,
                },
                "geometry": {"type": "LineString", "coordinates": to_ll_list(np.vstack([edge_xy, edge_xy[0]]))},
            })

    # Imagery-detected kerb strips
    for side, runs, widths, sign in [
        ("left", kerb_runs_l, wl, 1.0),
        ("right", kerb_runs_r, wr, -1.0),
    ]:
        edge_side = "inner" if ((side == "left") == left_is_inner) else "outer"
        for run in runs:
            if len(run) < 3:
                continue
            k_xy = pts_xy[run] + normals[run] * (widths[run] + 0.35)[:, None] * sign
            features.append({
                "type": "Feature",
                "properties": {
                    "kind": "kerb",
                    "side": side,
                    "edgeSide": edge_side,
                    "verified": False,
                    "weak": True,
                    "confidence": 0.25,
                    "strokeUnits": "screen-pixels",
                    "strokePixels": 6,
                    "pattern": "red-white",
                    "evidence": "imagery red/white corner kerb paint",
                },
                "geometry": {"type": "LineString", "coordinates": to_ll_list(k_xy)},
            })

    # Validate every single geometry with Shapely
    for f in features:
        g = shape(f["geometry"])
        if not g.is_valid or g.is_empty:
            raise ValueError(f"{cid}: invalid geometry {f['properties']['kind']}: {explain_validity(g)}")

    doc = {
        "type": "FeatureCollection",
        "metadata": {
            **meta_info,
            "figure8Split": is_figure8,
            "coordinateReference": "EPSG:4326",
            "attribution": "Esri, Maxar, Earthstar Geographics, and the GIS User Community; OpenStreetMap contributors (ODbL); Tomislav Bacinger / f1-circuits (MIT)",
        },
        "features": features,
    }
    return doc


# ------------------------------------------------------------------ QA Image Renderer
def render_qa_image(cid, img, meta, old_xy, new_xy, left_xy, right_xy, kerb_l, kerb_r,
                    openf1_xy, lon0, lat0, summary_lines, out_path):
    """Render full-circuit aerial overview + 4 zoomed tightest-corner inspection insets."""
    if img is None or meta is None:
        return

    def xy_to_px(arr):
        ll = unproject_xy(arr, lon0, lat0)
        gpx, gpy = lon_lat_to_px_vec(ll[:, 0], ll[:, 1], meta["zoom"])
        return np.column_stack([gpx - float(meta["originPx"][0]), gpy - float(meta["originPx"][1])])

    # Create base overlay image (downscale overview if huge so PNG stays ~2-4 MB & crisp)
    H, W = img.shape[:2]
    max_dim = 2200
    scale = min(1.0, max_dim / max(H, W))
    base = Image.fromarray(img.astype(np.uint8), mode="RGB")
    if scale < 1.0:
        ov = base.resize((int(W * scale), int(H * scale)), Image.Resampling.LANCZOS)
    else:
        ov = base.copy()

    draw = ImageDraw.Draw(ov, "RGBA")

    def draw_poly(arr, color, width, closed=True, sc=scale, ox=0, oy=0):
        px = xy_to_px(arr)
        pts = [(float((p[0] - ox) * sc), float((p[1] - oy) * sc)) for p in px]
        if closed and len(pts) > 2:
            pts.append(pts[0])
        if len(pts) >= 2:
            draw.line(pts, fill=color, width=width)

    # Draw OLD centerline (red/orange), NEW road edges (cyan/lime), NEW centerline (white), kerbs (magenta/red), OpenF1 (yellow)
    draw_poly(old_xy, (255, 80, 60, 190), 2, closed=True)
    draw_poly(left_xy, (0, 235, 130, 230), 2, closed=True)
    draw_poly(right_xy, (0, 220, 255, 230), 2, closed=True)
    draw_poly(new_xy, (255, 255, 255, 210), 1, closed=True)
    for run in kerb_l:
        if len(run) >= 2:
            draw_poly(left_xy[run], (255, 40, 40, 255), 3, closed=False)
    for run in kerb_r:
        if len(run) >= 2:
            draw_poly(right_xy[run], (255, 40, 40, 255), 3, closed=False)
    if openf1_xy is not None:
        px = xy_to_px(openf1_xy)
        for p in px:
            x, y = p[0] * scale, p[1] * scale
            draw.ellipse((x - 2, y - 2, x + 2, y + 2), fill=(255, 235, 0, 220))

    # Build 4 zoomed native-resolution corner crops (360x360 px each) at bottom strip!
    _, tang = compute_normals(new_xy)
    # Pick 4 spread-out high-curvature corners
    a = np.roll(tang, 2, axis=0)
    b = np.roll(tang, -2, axis=0)
    turn = np.abs(np.arctan2(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0], a[:, 0] * b[:, 0] + a[:, 1] * b[:, 1]))
    N = len(new_xy)
    picked = []
    for idx in np.argsort(-turn):
        if all(min(abs(int(idx) - p), N - abs(int(idx) - p)) > N // 6 for p in picked):
            picked.append(int(idx))
            if len(picked) == 4:
                break
    picked.sort()

    crop_sz = 380
    half_c = crop_sz // 2
    ov_w, ov_h = ov.size
    strip_w = max(ov_w, 4 * crop_sz)
    header_h = 76
    total_h = header_h + ov_h + crop_sz + 8
    canvas = Image.new("RGB", (strip_w, total_h), (18, 18, 22))
    canvas.paste(ov, ((strip_w - ov_w) // 2, header_h))

    # Draw native-res corner crops
    new_px_full = xy_to_px(new_xy)
    old_px_full = xy_to_px(old_xy)
    l_px_full = xy_to_px(left_xy)
    r_px_full = xy_to_px(right_xy)
    f1_px_full = xy_to_px(openf1_xy) if openf1_xy is not None else None

    for ci, idx in enumerate(picked):
        cx, cy = int(round(new_px_full[idx, 0])), int(round(new_px_full[idx, 1]))
        x0 = max(0, min(W - crop_sz, cx - half_c))
        y0 = max(0, min(H - crop_sz, cy - half_c))
        crop = base.crop((x0, y0, min(W, x0 + crop_sz), min(H, y0 + crop_sz)))
        if crop.size != (crop_sz, crop_sz):
            tmp = Image.new("RGB", (crop_sz, crop_sz), (0, 0, 0))
            tmp.paste(crop, (0, 0))
            crop = tmp
        cd = ImageDraw.Draw(crop, "RGBA")

        def draw_crop_line(px_arr, col, wid):
            # Only draw segments near crop box
            pts = [(float(p[0] - x0), float(p[1] - y0)) for p in px_arr]
            pts.append(pts[0])
            for k in range(len(pts) - 1):
                p1, p2 = pts[k], pts[k + 1]
                if max(p1[0], p2[0]) < -20 or min(p1[0], p2[0]) > crop_sz + 20:
                    continue
                if max(p1[1], p2[1]) < -20 or min(p1[1], p2[1]) > crop_sz + 20:
                    continue
                cd.line([p1, p2], fill=col, width=wid)

        draw_crop_line(old_px_full, (255, 80, 60, 180), 2)
        draw_crop_line(l_px_full, (0, 235, 130, 240), 2)
        draw_crop_line(r_px_full, (0, 220, 255, 240), 2)
        draw_crop_line(new_px_full, (255, 255, 255, 210), 1)
        if f1_px_full is not None:
            for p in f1_px_full:
                px_c, py_c = p[0] - x0, p[1] - y0
                if -5 <= px_c <= crop_sz + 5 and -5 <= py_c <= crop_sz + 5:
                    cd.ellipse((px_c - 3, py_c - 3, px_c + 3, py_c + 3), fill=(255, 235, 0, 235))
        cd.rectangle((0, 0, crop_sz - 1, crop_sz - 1), outline=(90, 90, 100, 255), width=2)
        cd.rectangle((4, 4, 150, 22), fill=(0, 0, 0, 170))
        cd.text((8, 6), f"Corner crop #{ci+1} (1:1 px)", fill=(240, 240, 240, 255))
        paste_x = ci * (strip_w // 4) + max(0, (strip_w // 4 - crop_sz) // 2)
        canvas.paste(crop, (paste_x, header_h + ov_h + 4))

    hd = ImageDraw.Draw(canvas)
    y_txt = 8
    for line in summary_lines:
        hd.text((12, y_txt), line, fill=(240, 240, 245))
        y_txt += 16
    hd.text((12, header_h - 18), "Legend: RED=old bacinger | WHITE=new centerline | GREEN/CYAN=measured edges | YELLOW=OpenF1 2025/26 cars", fill=(180, 210, 225))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, optimize=True)


# ------------------------------------------------------------------ Single Circuit Pipeline
def audit_one_circuit(args_tuple):
    cid, write_app, render_qa = args_tuple
    t0 = time.time()
    geojson_path = APPLE_RES / f"{cid}.geojson"
    raw_doc = json.loads(geojson_path.read_text())
    feat = raw_doc["features"][0]
    props = feat.get("properties", {})
    orig_coords = feat["geometry"]["coordinates"]
    # Strip duplicated closing point if present
    if len(orig_coords) > 2 and orig_coords[0][:2] == orig_coords[-1][:2]:
        orig_coords = orig_coords[:-1]

    lon0 = float(np.mean([c[0] for c in orig_coords]))
    lat0 = float(np.mean([c[1] for c in orig_coords]))
    old_xy_raw = project_lonlat(orig_coords, lon0, lat0)
    old_xy = centripetal_catmull_rom(old_xy_raw, spacing_m=2.0)
    old_len = closed_length(old_xy)
    expected_len = OFFICIAL_LENGTH_M.get(cid, old_len)
    tier = TIER_MAP.get(cid, "historic")

    # Special case: Miami preserves its reviewed 0.27 m/px county surface + FIA timing; verify consistency & OpenF1!
    if cid in PRESERVE_SURFACE_CIRCUITS:
        surf_doc = json.loads((APPLE_RES / f"{cid}.surface.geojson").read_text())
        road_polys = [shape(f["geometry"]) for f in surf_doc["features"] if f["properties"].get("kind") == "road_surface"]
        # Check how well miami.geojson sits inside miami.surface.geojson
        old_ll = unproject_xy(old_xy, lon0, lat0)
        inside_c = sum(1 for p in old_ll if any(poly.contains(ShapelyPoint(p[0], p[1])) for poly in road_polys))
        center_inside_pct = 100.0 * inside_c / len(old_ll)
        f1 = load_openf1_lap(cid)
        f1_stats = None
        if f1 is not None:
            f1_doc, f1_raw = f1
            fit = fit_openf1_icp(f1_raw, old_xy)
            if fit:
                f1_ll = unproject_xy(fit["mapped_xy"], lon0, lat0)
                in_road = sum(1 for p in f1_ll if any(poly.contains(ShapelyPoint(p[0], p[1])) for poly in road_polys))
                in_buf = sum(1 for p in f1_ll if any(poly.buffer(1.5 / 111320.0).contains(ShapelyPoint(p[0], p[1])) for poly in road_polys))
                f1_stats = {
                    "year": f1_doc["year"], "sessionKey": f1_doc["session_key"],
                    "rmsM": round(fit["rms"], 3), "p95M": round(fit["p95"], 3), "maxM": round(fit["max"], 3),
                    "insideRoadPct": round(100.0 * in_road / len(f1_ll), 1),
                    "inside1_5mPct": round(100.0 * in_buf / len(f1_ll), 1),
                }
        return {
            "id": cid, "tier": tier, "status": "preserved-county-surface",
            "centerlineSource": "bacinger+county-surface-verified",
            "oldLengthM": round(old_len, 1), "newLengthM": round(old_len, 1), "officialLengthM": expected_len,
            "centerInsideSurfacePct": round(center_inside_pct, 1),
            "openf1": f1_stats, "elapsedS": round(time.time() - t0, 2),
        }

    # Load imagery mosaic & OpenF1 lap
    img, meta, mosaic_folder = load_mosaic(cid)
    f1 = load_openf1_lap(cid)
    f1_doc, f1_raw = f1 if f1 is not None else (None, None)

    # Candidate 1: Smoothed bacinger reference
    candidates = [("bacinger-smoothed", old_xy)]

    # Candidate 2: OSM reference-guided Dijkstra centerline
    if cid not in DEMOLISHED_CIRCUITS:
        osm_xy, osm_status = extract_osm_centerline(cid, old_xy, lon0, lat0, expected_len)
        if osm_xy is not None:
            # Align OSM loop start/finish & direction to old_xy[0]
            osm_dense = centripetal_catmull_rom(osm_xy, spacing_m=2.0)
            # Check orientation vs old_xy
            d_fwd, _, _ = point_to_polyline_dist(osm_dense[:10], old_xy)
            # Determine direction via signed tangent dot product at nearest ref segment
            _, old_t = compute_normals(old_xy)
            _, osm_t = compute_normals(osm_dense)
            _, _, nearest_old_idx = point_to_polyline_dist(osm_dense[::10], old_xy)
            dot_sum = float(np.sum(osm_t[::10, 0] * old_t[nearest_old_idx, 0] + osm_t[::10, 1] * old_t[nearest_old_idx, 1]))
            if dot_sum < 0:
                osm_dense = osm_dense[::-1]
            # Rotate start point to nearest vertex to old_xy[0] (start/finish anchor)
            start_i = int(np.argmin(np.hypot(osm_dense[:, 0] - old_xy[0, 0], osm_dense[:, 1] - old_xy[0, 1])))
            osm_dense = np.roll(osm_dense, -start_i, axis=0)
            candidates.append((osm_status, osm_dense))
    else:
        osm_status = "demolished-skip"

    # Score candidates against OpenF1 telemetry AND imagery asphalt coverage
    best_name, best_xy = candidates[0]
    old_f1_fit = fit_openf1_icp(f1_raw, old_xy) if f1_raw is not None else None
    best_score = 1e9
    cand_scores = {}

    for cname, cxy in candidates:
        n_st = max(200, int(round(closed_length(cxy) / 4.0)))
        c_grid = resample_closed(cxy, n_st)
        c_norm, _ = compute_normals(c_grid)
        img_pen = 0.0
        if img is not None and cid not in DEMOLISHED_CIRCUITS:
            rgb, val, offs = sample_profiles_vec(img, meta, c_grid, c_norm, lon0, lat0, range_m=14.0, step_m=0.5)
            # Score how cleanly centered on asphalt the candidate is
            d_grid_c = np.arange(3.0, 12.51, 0.5)
            ev_l, ok_c = compute_edge_evidence(rgb, val, offs, d_grid_c, +1.0)
            ev_r, _ = compute_edge_evidence(rgb, val, offs, d_grid_c, -1.0)
            best_l = d_grid_c[np.argmax(ev_l, axis=1)]
            best_r = d_grid_c[np.argmax(ev_r, axis=1)]
            good = (ev_l.max(axis=1) > 0.4) & (ev_r.max(axis=1) > 0.4) & ((best_l + best_r) < 20.0)
            asym = float(np.median(np.abs(best_l[good] - best_r[good]) / 2.0)) if good.sum() > 20 else 3.0
            off_asphalt = 1.0 - float(ok_c.mean())
            img_pen = asym + 8.0 * off_asphalt

        f1_pen = 0.0
        f1_rms = None
        if f1_raw is not None:
            fit = fit_openf1_icp(f1_raw, cxy)
            if fit:
                f1_rms = fit["rms"]
                f1_pen = 2.5 * fit["rms"] + 0.4 * fit["p95"]

        len_err_pct = abs(closed_length(cxy) - expected_len) / max(1.0, expected_len) * 100.0
        # Slight preference for OSM native aerial-traced geometry when quality is tied/better
        osm_bonus = -0.6 if cname.startswith("osm-") else 0.0
        total_score = f1_pen + img_pen + 0.3 * len_err_pct + osm_bonus
        cand_scores[cname] = {"score": round(total_score, 3), "imgPen": round(img_pen, 3), "f1Rms": round(f1_rms, 3) if f1_rms else None}
        if total_score < best_score:
            best_score = total_score
            best_name, best_xy = cname, cxy

    # Resample chosen centerline to uniform ~2.0 m spacing for high-res edge tracking
    L_init = closed_length(best_xy)
    N = max(400, int(round(L_init / 2.0)))
    spacing_m = L_init / N
    pts_xy = resample_closed(best_xy, N)

    # Align traversal direction with real F1 racing direction when OpenF1 telemetry is available
    # (catches backwards reference outlines such as bacinger Singapore).
    if f1_raw is not None:
        dir_fit = fit_openf1_icp(f1_raw, pts_xy)
        if dir_fit is not None and dir_fit["direction"] == -1:
            pts_xy = pts_xy[::-1]
            start_i = int(np.argmin(np.hypot(pts_xy[:, 0] - old_xy[0, 0], pts_xy[:, 1] - old_xy[0, 1])))
            pts_xy = np.roll(pts_xy, -start_i, axis=0)

    # Telemetry-guided street-corridor refinement for temporary city street circuits where
    # weekday aerial imagery lacks race fences and multi-lane boulevards/temporary chicanes
    # sit 10-17 m from the public-road bacinger outline (Las Vegas, Singapore).
    if cid in ("lasvegas", "singapore") and f1_raw is not None:
        st_fit = fit_openf1_icp(f1_raw, pts_xy)
        if st_fit is not None:
            f1_poly = resample_closed(st_fit["mapped_xy"], max(400, N // 2))
            _, f1_tang = compute_normals(f1_poly)
            st_norm, st_tang = compute_normals(pts_xy)
            dists_f1, near_f1, idx_f1 = point_to_polyline_dist(pts_xy, f1_poly)
            vec = near_f1 - pts_xy
            signed_lat = vec[:, 0] * st_norm[:, 0] + vec[:, 1] * st_norm[:, 1]
            cos_align = st_tang[:, 0] * f1_tang[idx_f1, 0] + st_tang[:, 1] * f1_tang[idx_f1, 1]
            valid_f1 = (dists_f1 < 22.0) & (cos_align > 0.5)
            # Smooth over sigma = 10 m so single-car apexes average out while sustained wrong-lane
            # or misplaced-chicane offsets cleanly shift onto the actual fenced F1 racing corridor.
            lat_clean = np.where(valid_f1, np.clip(signed_lat, -18.0, 18.0), 0.0)
            lat_smooth = periodic_gaussian(lat_clean, 10.0 / spacing_m, weights=valid_f1.astype(np.float64))
            pts_xy = pts_xy + st_norm * lat_smooth[:, None]
            L_init = closed_length(pts_xy)
            pts_xy = resample_closed(pts_xy, N)
            spacing_m = L_init / N
            best_name = f"{best_name}+openf1-corridor"

    normals, _ = compute_normals(pts_xy)

    min_half, max_half, prior_half = STREET_CORRIDOR_LIMITS.get(cid, (4.2, 12.0, 6.5))
    d_grid = np.arange(3.0, 14.01, 0.25)

    recenter_rms = 0.0
    recenter_max = 0.0
    pct_measured = 0.0
    mean_conf = 0.4
    kerb_runs_l, kerb_runs_r = [], []

    if img is not None and cid not in DEMOLISHED_CIRCUITS and cid != "madrid":
        # PASS 1: Sample & circular Viterbi track left/right edges
        rgb1, val1, offs1 = sample_profiles_vec(img, meta, pts_xy, normals, lon0, lat0, range_m=22.0, step_m=0.25)
        ev_l1, ok1 = compute_edge_evidence(rgb1, val1, offs1, d_grid, +1.0)
        ev_r1, _ = compute_edge_evidence(rgb1, val1, offs1, d_grid, -1.0)
        wl1, conf_l1 = circular_viterbi_track(ev_l1, d_grid, prior_m=prior_half, min_m=min_half, max_m=max_half)
        wr1, conf_r1 = circular_viterbi_track(ev_r1, d_grid, prior_m=prior_half, min_m=min_half, max_m=max_half)

        # Medial-axis recentering onto true asphalt midpoint where BOTH edges are confidently observed
        both_good = (conf_l1 >= 0.42) & (conf_r1 >= 0.42) & ((wl1 + wr1) >= 7.0) & ((wl1 + wr1) <= 21.0) & ok1
        if both_good.sum() >= N * 0.12:
            raw_shift = np.where(both_good, 0.5 * (wl1 - wr1), 0.0)
            # Limit shift more tightly on street boulevards (avoid sliding into adjacent public lanes)
            max_shift = 3.5 if cid in STREET_CORRIDOR_LIMITS else (4.5 if best_name.startswith("osm-") else 7.5)
            raw_shift = np.clip(raw_shift, -max_shift, max_shift)
            weights = np.where(both_good, np.minimum(conf_l1, conf_r1), 0.0)
            # Only apply recentering if we don't move into non-asphalt; smooth circularly sigma = 10 m
            smooth_shift = periodic_gaussian(raw_shift, 10.0 / spacing_m, weights=weights)
            # Fade shift to 0 where no confident anchor exists within 40 m
            support = periodic_gaussian(both_good.astype(np.float64), 16.0 / spacing_m)
            smooth_shift *= np.clip(support / 0.25, 0.0, 1.0)
            recenter_rms = float(np.sqrt(np.mean(smooth_shift ** 2)))
            recenter_max = float(np.max(np.abs(smooth_shift)))
            pts_xy = pts_xy + normals * smooth_shift[:, None]
            # Re-uniformize and recompute normals
            L_new = closed_length(pts_xy)
            pts_xy = resample_closed(pts_xy, N)
            spacing_m = L_new / N
            normals, _ = compute_normals(pts_xy)

        # PASS 2: Re-sample from recentered centerline & Viterbi track final left/right edges
        rgb2, val2, offs2 = sample_profiles_vec(img, meta, pts_xy, normals, lon0, lat0, range_m=22.0, step_m=0.25)
        ev_l2, ok2 = compute_edge_evidence(rgb2, val2, offs2, d_grid, +1.0)
        ev_r2, _ = compute_edge_evidence(rgb2, val2, offs2, d_grid, -1.0)
        wl_raw, conf_l = circular_viterbi_track(ev_l2, d_grid, prior_m=prior_half, min_m=min_half, max_m=max_half)
        wr_raw, conf_r = circular_viterbi_track(ev_r2, d_grid, prior_m=prior_half, min_m=min_half, max_m=max_half)

        # Guard against pit-straight/runoff over-widening on permanent tracks (cap gently at 21m full width)
        full_raw = wl_raw + wr_raw
        cap_full = 16.0 if cid in STREET_CORRIDOR_LIMITS else 21.0
        over = full_raw > cap_full
        if over.any():
            scale_down = cap_full / full_raw
            wl_raw = np.where(over, wl_raw * scale_down, wl_raw)
            wr_raw = np.where(over, wr_raw * scale_down, wr_raw)

        # Curvature bend-radius guard + fairing
        wl, curv = constrain_curvature_widths(pts_xy, normals, wl_raw, +1.0, spacing_m)
        wr, _ = constrain_curvature_widths(pts_xy, normals, wr_raw, -1.0, spacing_m)

        measured_both = (conf_l >= 0.35) & (conf_r >= 0.35) & ok2
        pct_measured = 100.0 * float(measured_both.mean())
        mean_conf = float(np.clip(0.5 * (conf_l.mean() + conf_r.mean()), 0.25, 0.85))

        # Imagery kerb detection (only on permanent/semi-permanent tracks with real visible red/white paint)
        if cid not in ("monaco", "baku", "lasvegas", "singapore"):
            kerb_runs_l = detect_imagery_kerbs(rgb2, val2, offs2, wl, +1.0, curv, spacing_m)
            kerb_runs_r = detect_imagery_kerbs(rgb2, val2, offs2, wr, -1.0, curv, spacing_m)
    else:
        # Demolished venue (Jacarepagua) or mid-construction (Madrid): uniform FIA 12m corridor + bend-radius guard
        wl_raw = np.full(N, prior_half, dtype=np.float64)
        wr_raw = np.full(N, prior_half, dtype=np.float64)
        wl, curv = constrain_curvature_widths(pts_xy, normals, wl_raw, +1.0, spacing_m)
        wr, _ = constrain_curvature_widths(pts_xy, normals, wr_raw, -1.0, spacing_m)
        mean_conf = 0.45

    # Ensure start/finish index 0 stays aligned to original start/finish point
    start_i = int(np.argmin(np.hypot(pts_xy[:, 0] - old_xy[0, 0], pts_xy[:, 1] - old_xy[0, 1])))
    if start_i != 0:
        pts_xy = np.roll(pts_xy, -start_i, axis=0)
        normals = np.roll(normals, -start_i, axis=0)
        wl = np.roll(wl, -start_i, axis=0)
        wr = np.roll(wr, -start_i, axis=0)
        kerb_runs_l = [[(idx - start_i) % N for idx in r] for r in kerb_runs_l]
        kerb_runs_r = [[(idx - start_i) % N for idx in r] for r in kerb_runs_r]

    # Shift from OLD bundled bacinger outline to NEW audited centerline
    d_old_to_new, _, _ = point_to_polyline_dist(pts_xy, old_xy)
    shift_med = float(np.median(d_old_to_new))
    shift_p95 = float(np.percentile(d_old_to_new, 95))
    shift_max = float(np.max(d_old_to_new))

    # Build Shapely-validated surface GeoJSON
    new_len = closed_length(pts_xy)
    full_w = wl + wr
    meta_info = {
        "circuit": cid,
        "tier": tier,
        "centerlineSource": best_name,
        "imageryMosaic": mosaic_folder,
        "imageryZoom": meta["zoom"] if meta else None,
        "totalLengthM": round(new_len, 2),
        "officialLengthM": expected_len,
        "stations": N,
        "pctImageryMeasured": round(pct_measured, 1),
        "meanConfidence": round(mean_conf, 3),
        "widthRangeM": [round(float(full_w.min()), 2), round(float(full_w.max()), 2)],
        "medianWidthM": round(float(np.median(full_w)), 2),
        "kerbStrips": len(kerb_runs_l) + len(kerb_runs_r),
        "recenterRmsM": round(recenter_rms, 3),
        "shiftFromOldBacingerMedianM": round(shift_med, 2),
        "shiftFromOldBacingerMaxM": round(shift_max, 2),
    }

    # OpenF1 real telemetry cross-validation (before & after!)
    f1_stats = None
    openf1_mapped_xy = None
    surf_doc = build_surface_geojson(cid, pts_xy, normals, wl, wr, kerb_runs_l, kerb_runs_r, lon0, lat0, meta_info)
    road_polys = [shape(f["geometry"]) for f in surf_doc["features"] if f["properties"].get("kind") == "road_surface"]

    if f1_raw is not None:
        new_fit = fit_openf1_icp(f1_raw, pts_xy)
        if new_fit:
            openf1_mapped_xy = new_fit["mapped_xy"]
            f1_ll = unproject_xy(openf1_mapped_xy, lon0, lat0)
            in_road = sum(1 for p in f1_ll if any(poly.contains(ShapelyPoint(p[0], p[1])) for poly in road_polys))
            in_buf = sum(1 for p in f1_ll if any(poly.buffer(1.5 / 111320.0).contains(ShapelyPoint(p[0], p[1])) for poly in road_polys))
            f1_stats = {
                "year": f1_doc["year"],
                "sessionKey": f1_doc["session_key"],
                "oldRmsM": round(old_f1_fit["rms"], 3) if old_f1_fit else None,
                "newRmsM": round(new_fit["rms"], 3),
                "newP95M": round(new_fit["p95"], 3),
                "newMaxM": round(new_fit["max"], 3),
                "directionMatches": new_fit["direction"] == 1,
                "insideRoadPct": round(100.0 * in_road / len(f1_ll), 1),
                "inside1_5mPct": round(100.0 * in_buf / len(f1_ll), 1),
            }
            surf_doc["metadata"]["openf1Validation"] = f1_stats

    # Write upgraded app assets if requested
    if write_app:
        # 1. Upgraded dense (~5 m spacing, 8-decimal mm resolution) centerline GeoJSON
        n_cl = max(200, int(round(new_len / 5.0)))
        cl_xy = resample_closed(pts_xy, n_cl)
        cl_ll = unproject_xy(np.vstack([cl_xy, cl_xy[0]]), lon0, lat0)
        cl_coords = [[round(float(p[0]), 8), round(float(p[1]), 8)] for p in cl_ll]
        new_props = dict(props)
        new_props["length"] = int(round(new_len))
        new_props["auditSource"] = best_name
        new_props["auditImagery"] = f"Esri World Imagery z{meta['zoom']}" if meta else "none"
        upgraded_geojson = {
            "type": "FeatureCollection",
            "features": [{
                "type": "Feature",
                "properties": new_props,
                "geometry": {"type": "LineString", "coordinates": cl_coords},
            }],
        }
        geojson_path.write_text(json.dumps(upgraded_geojson, separators=(",", ":")))

        # 2. Measured surface GeoJSON
        surf_path = APPLE_RES / f"{cid}.surface.geojson"
        surf_path.write_text(json.dumps(surf_doc, separators=(",", ":")))

    # Render QA image
    if render_qa and img is not None:
        left_xy = pts_xy + normals * wl[:, None]
        right_xy = pts_xy - normals * wr[:, None]
        f1_line = (
            f"OpenF1 ({f1_stats['year']} sk={f1_stats['sessionKey']}): RMS {f1_stats['oldRmsM']}m -> {f1_stats['newRmsM']}m | "
            f"inside road {f1_stats['insideRoadPct']}% (<=1.5m: {f1_stats['inside1_5mPct']}%) | max {f1_stats['newMaxM']}m"
            if f1_stats else "OpenF1: no 2025/2026 lap"
        )
        lines = [
            f"{cid.upper()} [{tier}] | src={best_name} | len={new_len:.0f}m (official {expected_len}m) | shift vs old: med {shift_med:.2f}m, max {shift_max:.2f}m",
            f"Imagery ({mosaic_folder} z{meta['zoom']}): {pct_measured:.1f}% measured | width {full_w.min():.1f}-{full_w.max():.1f}m (med {np.median(full_w):.1f}m) | recenter RMS {recenter_rms:.2f}m | kerbs {len(kerb_runs_l)+len(kerb_runs_r)}",
            f1_line,
        ]
        render_qa_image(cid, img, meta, old_xy, pts_xy, left_xy, right_xy, kerb_runs_l, kerb_runs_r,
                        openf1_mapped_xy, lon0, lat0, lines, QA_DIR / f"{cid}.png")

    return {
        "id": cid,
        "tier": tier,
        "status": "ok",
        "centerlineSource": best_name,
        "candidates": cand_scores,
        "osmStatus": osm_status,
        "mosaic": mosaic_folder,
        "oldLengthM": round(old_len, 1),
        "newLengthM": round(new_len, 1),
        "officialLengthM": expected_len,
        "shiftMedianM": round(shift_med, 2),
        "shiftP95M": round(shift_p95, 2),
        "shiftMaxM": round(shift_max, 2),
        "recenterRmsM": round(recenter_rms, 3),
        "recenterMaxM": round(recenter_max, 3),
        "pctImageryMeasured": round(pct_measured, 1),
        "widthRangeM": [round(float(full_w.min()), 2), round(float(full_w.max()), 2)],
        "medianWidthM": round(float(np.median(full_w)), 2),
        "kerbStrips": len(kerb_runs_l) + len(kerb_runs_r),
        "figure8": surf_doc["metadata"]["figure8Split"],
        "openf1": f1_stats,
        "elapsedS": round(time.time() - t0, 2),
    }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("circuits", nargs="*", help="Specific circuit IDs (default: all 40)")
    p.add_argument("--write-app", action="store_true", help="Write upgraded .geojson and .surface.geojson into apple/Stint/Resources/")
    p.add_argument("--no-qa", action="store_true", help="Skip QA PNG rendering")
    p.add_argument("--workers", type=int, default=min(8, os.cpu_count() or 4))
    args = p.parse_args()

    if args.circuits:
        cids = args.circuits
    else:
        cids = sorted(p.stem for p in APPLE_RES.glob("*.geojson") if ".surface." not in p.name)

    t_start = time.time()
    jobs = [(cid, args.write_app, not args.no_qa) for cid in cids]
    print(f"Auditing {len(cids)} circuits across {args.workers} parallel workers (write_app={args.write_app})...")

    results = []
    if args.workers > 1 and len(jobs) > 1:
        with multiprocessing.Pool(processes=args.workers) as pool:
            for res in pool.imap_unordered(audit_one_circuit, jobs):
                results.append(res)
                f1 = res.get("openf1")
                f1_str = f"F1 {f1.get('oldRmsM')}->{f1.get('newRmsM')}m ({f1.get('insideRoadPct')}% in)" if f1 else "-"
                print(f"  {res['id']:17s} [{res['tier']:8s}] {res['centerlineSource']:24s} len={res['newLengthM']:6.0f}/{res['officialLengthM']:4.0f}m shift={res.get('shiftMaxM',0):5.1f}m img={res.get('pctImageryMeasured',0):4.0f}% {f1_str} ({res['elapsedS']:.1f}s)")
    else:
        for job in jobs:
            res = audit_one_circuit(job)
            results.append(res)
            f1 = res.get("openf1")
            f1_str = f"F1 {f1.get('oldRmsM')}->{f1.get('newRmsM')}m ({f1.get('insideRoadPct')}% in)" if f1 else "-"
            print(f"  {res['id']:17s} [{res['tier']:8s}] {res['centerlineSource']:24s} len={res['newLengthM']:6.0f}/{res['officialLengthM']:4.0f}m shift={res.get('shiftMaxM',0):5.1f}m img={res.get('pctImageryMeasured',0):4.0f}% {f1_str} ({res['elapsedS']:.1f}s)")

    results.sort(key=lambda r: (0 if r["tier"] == "2026" else 1 if r["tier"] == "2025" else 2, r["id"]))
    SUMMARY_PATH.parent.mkdir(parents=True, exist_ok=True)
    SUMMARY_PATH.write_text(json.dumps({
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "totalCircuits": len(results),
        "elapsedS": round(time.time() - t_start, 2),
        "circuits": results,
    }, indent=2))
    print(f"Done in {time.time() - t_start:.1f}s. Summary written to {SUMMARY_PATH}")


if __name__ == "__main__":
    main()
