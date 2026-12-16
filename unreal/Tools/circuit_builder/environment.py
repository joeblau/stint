"""Permanent & Temporary venue geometry for the 2026 F1 circuits (Venue.glb + Instances.json).

Every circuit-specific value comes from circuits/<cid>.json through overrides.load(cid) (documented in
circuits/schema.json); this module holds no per-circuit branches. Bespoke hand-built structures live in
venues/<cid>.py (build(ctx), see venues/__init__.py), landmark forms in landmarks.py (+ kit.py).

Generators (W1-ENV), in build order:
  surface      asphalt, resurfaced patches, white lines (unchanged).
  grid         markings.grid_slots boxes (pitch, pole_side, first_slot_m) behind the rolled station 0,
               control-line strip; start gantry legs >= gantry_setback_m (min 1.5 m) outside each edge.
  kerbs        kerbs.spans (pattern/colors/width/block/profile) + curvature fallback; colour blocks are
               block_m metres long; optional track_limit_line ribbon (Permanent_Track_LimitLines).
  aprons       two closed ribbons (bake-ground.py contract), widths aprons.left_m / right_m.
  pit          pit lane ribbon (pit width), pit wall; garages along the real pit polyline on the side away
               from the track for the working-lane length; race control at pit.race_control.ll or the pit
               midpoint, never inside the track or pit corridor.
  barriers     per-side offsets/types/heights/segments/gaps/catch_fence from barriers.*; the clear-of-road
               tests use the side half-width of the nearest station (0.85 / 0.65 / 0.5 m margins).
  terrain      gn x gn grid; bench = road surface - 0.34 m of the nearest station AND of the nearest
               other-branch station (decks, crossings); quads are removed only around explicit tunnel
               spans with shell:true (shell half width + 1 m band, portal mouths +-12 m).
  water        one level per connected body: water.per_body, water.datum_m for sea/ocean, else the 10th
               percentile of the shoreline elevation - 0.15 m; pools only with water.keep_pools.
  buildings    footprints clipped (shapely difference) to a corridor of each side's half width +
               clip_corridor_m, the pit lane (width/2 + 1.5) and paved escape lanes; pieces over explicit
               tunnel spans start at road + over_tunnel_clearance_m. Base = ground min - 0.5, roof = base +
               height (height_overrides > Overture height > num_floors*3.2 > LiDAR > class default +-15%).
  grandstands  grandstands[] ranges, Overture grandstand footprints (grandstands_auto) and the legacy
               linspace stands (grandstands_legacy).
  overhead     bridges.over_track -> Permanent_Overpasses / Temporary_PedestrianBridges (3 boxes, 64 verts: deck 24),
               deck spans -> Permanent_TrackDecks, bridges.fake_fractions (legacy key only).
  runoff       runoff[] -> Permanent_Runoff_<Kind>; paved escape_openings -> Permanent_Track_EscapeLanes.
  instances    trees/palms/shrubs/lamps/floodlights rejected within hw + 3 m of any station and inside
               buildings, stands, the paddock, the pit corridor, water and escape zones; Y from the terrain.
"""
from __future__ import annotations

import json
import math
import struct
import sys
import zlib
from pathlib import Path
from typing import Any

import fast_simplification
import numpy as np
import pyarrow.parquet as pq
import rasterio
import shapely
from scipy.spatial import cKDTree
import shapely.geometry as sgeom
import shapely.ops as sops
import shapely.wkb as wkb
from shapely.geometry.polygon import orient as _orient

# Reuse proven glTF writer from unreal/Tools/miami_glb.py
TOOLS_DIR = Path(__file__).resolve().parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))
from miami_glb import GLB  # noqa: E402

from . import city, overrides  # noqa: E402
from .coords import (  # noqa: E402
    CIRCUIT_PROFILES,
    DATA_DIR,
    LocalFrame,
    ProvenanceLog,
    ROOT,
)
from .lidar import LidarProduct  # noqa: E402
from .raster import ElevationModel, OrthoProduct  # noqa: E402
from .track import TrackData  # noqa: E402

CC0_SRC = ROOT / "build/miami/sources"


class MeshBuf:
    """Fast vectorized triangle mesh accumulator (Y-up metres, CCW +outward winding)."""

    def __init__(self) -> None:
        self.pos: list[np.ndarray] = []
        self.norm: list[np.ndarray] = []
        self.uv: list[np.ndarray] = []
        self.idx: list[np.ndarray] = []
        self.col: list[np.ndarray] = []
        self.vcount = 0

    def empty(self) -> bool:
        return self.vcount == 0

    def add(
        self,
        p: np.ndarray,
        n: np.ndarray,
        uv: np.ndarray,
        idx: np.ndarray,
        col: np.ndarray | None = None,
    ) -> None:
        p = np.asarray(p, dtype=np.float32).reshape(-1, 3)
        if len(p) == 0:
            return
        n = np.asarray(n, dtype=np.float32).reshape(-1, 3)
        uv = np.asarray(uv, dtype=np.float32).reshape(-1, 2)
        idx = np.asarray(idx, dtype=np.uint32).reshape(-1) + self.vcount
        if col is None:
            col = np.ones((len(p), 4), dtype=np.float32)
        else:
            col = np.asarray(col, dtype=np.float32).reshape(-1, 4)
        self.pos.append(p)
        self.norm.append(n)
        self.uv.append(uv)
        self.idx.append(idx)
        self.col.append(col)
        self.vcount += len(p)

    def add_quad(self, a, b, c, d, uv_a=(0, 0), uv_b=(1, 0), uv_c=(1, 1), uv_d=(0, 1), color=(1, 1, 1, 1)) -> None:
        """Add CCW quad (a, b, c, d) with outward normal (b-a) x (c-a)."""
        pts = np.asarray([a, b, c, d], dtype=np.float32)
        n = np.cross(pts[1] - pts[0], pts[2] - pts[0])
        ln = float(np.linalg.norm(n))
        if ln < 1e-7:
            return
        n = n / ln
        norms = np.repeat(n[None, :], 4, axis=0)
        uvs = np.asarray([uv_a, uv_b, uv_c, uv_d], dtype=np.float32)
        cols = np.repeat(np.asarray(color, dtype=np.float32)[None, :], 4, axis=0)
        self.add(pts, norms, uvs, np.array([0, 1, 2, 0, 2, 3], dtype=np.uint32), cols)

    def add_box(
        self,
        center: np.ndarray,
        sx: float,
        sy: float,
        sz: float,
        yaw: float = 0.0,
        uv_scale: float = 0.25,
        color=(1, 1, 1, 1),
        bottom: bool = False,
    ) -> None:
        """Five faces (no bottom: the legacy 20-vertex box); bottom=True adds the -Y face (24 vertices) for boxes
        seen from below, e.g. bridge decks."""
        hx, hy, hz = sx * 0.5, sy * 0.5, sz * 0.5
        cy, sy_ = math.cos(yaw), math.sin(yaw)

        def rot(lx, ly, lz):
            # Proper right-handed Y-axis rotation: local +Z aligns with (sin(yaw), 0, cos(yaw))
            # so passing yaw = atan2(tangent.x, tangent.z) aligns box length (sz) parallel to track!
            return np.array([center[0] + lx * cy + lz * sy_, center[1] + ly, center[2] - lx * sy_ + lz * cy], dtype=np.float32)

        # 8 corners
        c000 = rot(-hx, -hy, -hz)
        c100 = rot(+hx, -hy, -hz)
        c110 = rot(+hx, +hy, -hz)
        c010 = rot(-hx, +hy, -hz)
        c001 = rot(-hx, -hy, +hz)
        c101 = rot(+hx, -hy, +hz)
        c111 = rot(+hx, +hy, +hz)
        c011 = rot(-hx, +hy, +hz)

        # Top (+Y upward CCW: looking from +Y, X right, Z down -> c010, c011, c111, c110 has cross = +Y)
        self.add_quad(c010, c011, c111, c110, (0, 0), (0, sz * uv_scale), (sx * uv_scale, sz * uv_scale), (sx * uv_scale, 0), color)
        # Front (+Z)
        self.add_quad(c001, c101, c111, c011, (0, 0), (sx * uv_scale, 0), (sx * uv_scale, sy * uv_scale), (0, sy * uv_scale), color)
        # Back (-Z)
        self.add_quad(c100, c000, c010, c110, (0, 0), (sx * uv_scale, 0), (sx * uv_scale, sy * uv_scale), (0, sy * uv_scale), color)
        # Right (+X)
        self.add_quad(c101, c100, c110, c111, (0, 0), (sz * uv_scale, 0), (sz * uv_scale, sy * uv_scale), (0, sy * uv_scale), color)
        # Left (-X)
        self.add_quad(c000, c001, c011, c010, (0, 0), (sz * uv_scale, 0), (sz * uv_scale, sy * uv_scale), (0, sy * uv_scale), color)
        if bottom:
            # Bottom (-Y): c000, c100, c101, c001 -> (c100 - c000) x (c101 - c000) points down
            self.add_quad(c000, c100, c101, c001, (0, 0), (sx * uv_scale, 0), (sx * uv_scale, sz * uv_scale), (0, sz * uv_scale), color)

    def add_cylinder(self, base: np.ndarray, top: np.ndarray, r_bot: float, r_top: float, segs: int = 10, color=(1, 1, 1, 1)) -> None:
        axis = top - base
        h = float(np.linalg.norm(axis))
        if h < 1e-4:
            return
        up = axis / h
        ref = np.array([1.0, 0.0, 0.0]) if abs(up[0]) < 0.8 else np.array([0.0, 0.0, 1.0])
        u = np.cross(up, ref)
        u /= np.linalg.norm(u)
        v = np.cross(up, u)
        ang = np.linspace(0, 2 * math.pi, segs + 1)
        ca, sa = np.cos(ang), np.sin(ang)
        ring_b = base[None, :] + (ca[:, None] * u[None, :] + sa[:, None] * v[None, :]) * r_bot
        ring_t = top[None, :] + (ca[:, None] * u[None, :] + sa[:, None] * v[None, :]) * r_top
        for k in range(segs):
            self.add_quad(ring_b[k], ring_b[k + 1], ring_t[k + 1], ring_t[k],
                          (k / segs, 0), ((k + 1) / segs, 0), ((k + 1) / segs, h * 0.2), (k / segs, h * 0.2), color)

    def add_ribbon(
        self,
        left_pts: np.ndarray,
        right_pts: np.ndarray,
        s_coords: np.ndarray,
        u_span: tuple[float, float] = (0.0, 1.0),
        v_scale: float = 0.1,
        closed: bool = False,
        colors: np.ndarray | None = None,
        force_up: bool = True,
    ) -> None:
        """Add continuous smooth quad strip between left_pts (Nx3) and right_pts (Nx3)."""
        n = len(left_pts)
        if n < 2:
            return
        if closed:
            left_pts = np.vstack([left_pts, left_pts[0:1]])
            right_pts = np.vstack([right_pts, right_pts[0:1]])
            ds_end = float(np.linalg.norm(left_pts[-1] - left_pts[-2]))
            s_coords = np.concatenate([s_coords, [s_coords[-1] + ds_end]])
            if colors is not None:
                colors = np.vstack([colors, colors[0:1]])
            n += 1

        # Interleave vertices: 2*i = left, 2*i+1 = right
        pos = np.empty((2 * n, 3), dtype=np.float32)
        pos[0::2] = left_pts
        pos[1::2] = right_pts

        uv = np.empty((2 * n, 2), dtype=np.float32)
        uv[0::2, 0] = u_span[0]
        uv[1::2, 0] = u_span[1]
        uv[0::2, 1] = s_coords * v_scale
        uv[1::2, 1] = s_coords * v_scale

        # Build indices with exact +Y upward normal when force_up=True:
        # For track heading forward from i -> i+1 with left_pts on left and right_pts on right:
        # Vector (left->right) x (i->i+1) in right-handed Y-up (+X East, +Y Up, +Z South):
        # e.g. fwd=(1,0,0), right=(0,0,1) -> (right-left) x fwd = (0,0,1) x (1,0,0) = (0,+1,0) = +Y!
        # So triangle (l0, r0, r1) has (r0 - l0) x (r1 - l0) = right x fwd = +Y!
        i = np.arange(n - 1, dtype=np.uint32)
        l0, r0, l1, r1 = 2 * i, 2 * i + 1, 2 * (i + 1), 2 * (i + 1) + 1
        tris = np.column_stack([l0, r0, r1, l0, r1, l1]).reshape(-1, 3)

        # Verify normal direction on first non-degenerate triangle
        if force_up and len(tris) > 0:
            v0, v1, v2 = pos[tris[:, 0]], pos[tris[:, 1]], pos[tris[:, 2]]
            fn = np.cross(v1 - v0, v2 - v0)
            if float(fn[:, 1].mean()) < 0:
                tris = tris[:, [0, 2, 1]]

        # Smooth vertex normals from face normals
        vnorm = np.zeros_like(pos, dtype=np.float64)
        v0, v1, v2 = pos[tris[:, 0]].astype(np.float64), pos[tris[:, 1]].astype(np.float64), pos[tris[:, 2]].astype(np.float64)
        fn = np.cross(v1 - v0, v2 - v0)
        for c_i in range(3):
            np.add.at(vnorm, tris[:, c_i], fn)
        nlen = np.maximum(1e-6, np.linalg.norm(vnorm, axis=1))
        vnorm = (vnorm / nlen[:, None]).astype(np.float32)

        cols = None
        if colors is not None:
            cols = np.empty((2 * n, 4), dtype=np.float32)
            cols[0::2] = colors
            cols[1::2] = colors

        self.add(pos, vnorm, uv, tris.reshape(-1), cols)

    def emit(self, glb: GLB, mesh_name: str, mat_name: str) -> dict[str, Any] | None:
        if self.empty():
            return None
        p = np.vstack(self.pos)
        n = np.vstack(self.norm)
        uv = np.vstack(self.uv)
        idx = np.concatenate(self.idx)
        col = np.vstack(self.col)
        prim = glb.primitive(p, n, uv, idx, mat_name, colors=col)
        glb.mesh(mesh_name, [prim])
        return {
            "name": mesh_name,
            "material": f"M_{mat_name}",
            "vertices": int(len(p)),
            "triangles": int(len(idx) // 3),
        }


def _contiguous_spans(mask: np.ndarray, min_len: int = 2) -> list[tuple[int, int]]:
    """Return list of (start, end_inclusive) contiguous True runs on a 1D boolean array."""
    n = len(mask)
    spans = []
    i = 0
    while i < n:
        if mask[i]:
            j = i
            while j + 1 < n and mask[j + 1]:
                j += 1
            if j - i + 1 >= min_len:
                spans.append((i, j))
            i = j + 1
        else:
            i += 1
    return spans


def _triangulate_polygon_xz(poly: sgeom.Polygon, y_func, ortho: OrthoProduct | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Robustly triangulate any convex or concave shapely Polygon (including holes) in local XZ with +Y upward winding."""
    if poly.is_empty or poly.area < 1.0:
        return np.zeros((0, 3)), np.zeros((0, 2)), np.zeros((0, 3), dtype=np.uint32)
    try:
        simp = poly.simplify(0.45, preserve_topology=True)
        if simp.is_empty or simp.area < 1.0:
            simp = poly
        import shapely as _shp
        if hasattr(_shp, "constrained_delaunay_triangles"):
            cdt = _shp.constrained_delaunay_triangles(simp)
            tris_geom = list(cdt.geoms) if hasattr(cdt, "geoms") else [cdt]
        else:
            tris_geom = sops.triangulate(simp)
    except Exception:
        return np.zeros((0, 3)), np.zeros((0, 2)), np.zeros((0, 3), dtype=np.uint32)

    pts_list = []
    tris_idx = []
    for tg in tris_geom:
        if tg.is_empty or tg.geom_type != "Polygon":
            continue
        if not poly.contains(tg.representative_point()):
            continue
        coords = list(tg.exterior.coords)[:3]
        if len(coords) < 3:
            continue
        base = len(pts_list)
        p3 = []
        for cx, cz in coords:
            cy = float(y_func(cx, cz))
            p3.append([cx, cy, cz])
        # Guarantee +Y upward winding & reject degenerate sliver triangles (prevent NaN tangent in glTF!)
        a, b, c = np.asarray(p3[0]), np.asarray(p3[1]), np.asarray(p3[2])
        cr = np.cross(b - a, c - a)
        if float(np.linalg.norm(cr)) < 1e-2:
            continue
        if cr[1] < 0:
            p3[1], p3[2] = p3[2], p3[1]
        pts_list.extend(p3)
        tris_idx.append([base, base + 1, base + 2])

    if not pts_list:
        return np.zeros((0, 3)), np.zeros((0, 2)), np.zeros((0, 3), dtype=np.uint32)
    pos = np.asarray(pts_list, dtype=np.float32)
    uv = ortho.project_uv(pos) if ortho is not None else (pos[:, [0, 2]] * 0.08).astype(np.float32)
    return pos, uv, np.asarray(tris_idx, dtype=np.uint32)


def _add_extruded_wall(buf: MeshBuf, p0: np.ndarray, p1: np.ndarray, h0: float, h1: float, thickness: float, right_dir: np.ndarray, v_len: float, s0: float, s1: float, color=(1, 1, 1, 1)) -> None:
    """Add a 3D wall segment (inner face, outer face, top cap) between stations p0 and p1."""
    t_off = right_dir * thickness
    b0_i = p0 + np.array([0.0, h0, 0.0])
    b1_i = p1 + np.array([0.0, h0, 0.0])
    t0_i = p0 + np.array([0.0, h1, 0.0])
    t1_i = p1 + np.array([0.0, h1, 0.0])

    b0_o, b1_o = b0_i + t_off, b1_i + t_off
    t0_o, t1_o = t0_i + t_off, t1_i + t_off
    u0, u1 = s0 * v_len, s1 * v_len
    k = math.floor(u0)      # small per-segment UVs: lap-long values lose precision as half floats
    u0, u1 = u0 - k, u1 - k

    # Track-facing side, outward side, top cap
    buf.add_quad(b0_i, b1_i, t1_i, t0_i, (u0, 0), (u1, 0), (u1, 1), (u0, 1), color)
    buf.add_quad(b1_o, b0_o, t0_o, t1_o, (u1, 0), (u0, 0), (u0, 1), (u1, 1), color)
    buf.add_quad(t0_i, t1_i, t1_o, t0_o, (u0, 0), (u1, 0), (u1, 0.25), (u0, 0.25), color)


def _load_cc0_prop_into_glb(glb: GLB, mesh_name: str, gltf_dir: Path, tex_fallback_mat: str) -> bool:
    """Import a cached PolyHaven CC0 glTF prop (e.g. island_tree_02, shrub_01, street_lamp_01) as a Basis mesh."""
    gltfs = sorted(gltf_dir.glob("*.gltf"))
    if not gltfs:
        return False
    gltf_path = gltfs[0]
    try:
        doc = json.loads(gltf_path.read_text(encoding="utf-8"))
        buf_uri = doc["buffers"][0]["uri"]
        blob = (gltf_dir / buf_uri).read_bytes()

        def read_acc(idx: int) -> np.ndarray:
            a = doc["accessors"][idx]
            v = doc["bufferViews"][a["bufferView"]]
            n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
            dt = {5123: "<u2", 5125: "<u4", 5126: "<f4"}[a["componentType"]]
            arr = np.frombuffer(blob, dt, a["count"] * n, v.get("byteOffset", 0) + a.get("byteOffset", 0))
            return arr.reshape(-1, n).copy() if n > 1 else arr.copy()

        # Register materials from this CC0 asset
        mat_map: dict[int, str] = {}
        for mi, m in enumerate(doc.get("materials", [])):
            mname = f"{mesh_name}_{mi}"
            pbr = m.get("pbrMetallicRoughness", {})
            diff_p = norm_p = arm_p = None
            if "baseColorTexture" in pbr:
                src_i = doc["textures"][pbr["baseColorTexture"]["index"]]["source"]
                cand = gltf_dir / doc["images"][src_i]["uri"]
                if cand.is_file():
                    diff_p = cand
            if "normalTexture" in m:
                src_i = doc["textures"][m["normalTexture"]["index"]]["source"]
                cand = gltf_dir / doc["images"][src_i]["uri"]
                if cand.is_file():
                    norm_p = cand
            if "metallicRoughnessTexture" in pbr:
                src_i = doc["textures"][pbr["metallicRoughnessTexture"]["index"]]["source"]
                cand = gltf_dir / doc["images"][src_i]["uri"]
                if cand.is_file():
                    arm_p = cand
            col = tuple(pbr.get("baseColorFactor", [1, 1, 1, 1])[:3])
            glb.mat(
                mname,
                color=col,
                diffuse=diff_p,
                normal=norm_p,
                arm=arm_p,
                rough=float(pbr.get("roughnessFactor", 0.78)),
                metal=float(pbr.get("metallicFactor", 0.0)),
                mask=(m.get("alphaMode") == "MASK"),
            )
            mat_map[mi] = mname

        prims = []
        target_tris = 1800 if "Island" in mesh_name else (900 if "Shrub" in mesh_name else 600)
        for mesh in doc.get("meshes", []):
            n_prims = max(1, len(mesh.get("primitives", [])))
            per_prim_tris = max(120, target_tris // n_prims)
            for prim in mesh.get("primitives", []):
                pos = read_acc(prim["attributes"]["POSITION"]).astype(np.float32)
                norm = read_acc(prim["attributes"]["NORMAL"]).astype(np.float32) if "NORMAL" in prim["attributes"] else np.tile([0, 1, 0], (len(pos), 1)).astype(np.float32)
                uv = read_acc(prim["attributes"]["TEXCOORD_0"]).astype(np.float32) if "TEXCOORD_0" in prim["attributes"] else np.zeros((len(pos), 2), dtype=np.float32)
                idx = read_acc(prim["indices"]).astype(np.uint32)
                # Decimate heavy PolyHaven foliage/prop meshes cleanly for 120 FPS HISM & compact GLBs
                if len(idx) // 3 > per_prim_tris * 1.4:
                    tris = idx.reshape(-1, 3).astype(np.int32)
                    v_out, f_out = fast_simplification.simplify(pos.astype(np.float32), tris, target_count=per_prim_tris)
                    if len(v_out) >= 3 and len(f_out) >= 1:
                        # Transfer nearest UV & normal from original vertices
                        otree = cKDTree(pos)
                        _, nn = otree.query(v_out)
                        pos = v_out.astype(np.float32)
                        norm = norm[nn].astype(np.float32)
                        uv = uv[nn].astype(np.float32)
                        idx = f_out.reshape(-1).astype(np.uint32)
                mname = mat_map.get(prim.get("material", -1), tex_fallback_mat)
                prims.append(glb.primitive(pos, norm, uv, idx, mname))
        if prims:
            glb.mesh(mesh_name, prims)
            return True
    except Exception:
        return False
    return False


def _add_procedural_basis_props(glb: GLB) -> None:
    """Create BasisEast/BasisSouth UE5 calibration cubes + instanced prop prototypes (Palm, Floodlight, Island, Shrub, Lamp)."""
    # 0. Exact 10m East / 10m South reference cubes for UE5 Interchange axis calibration
    b_east = MeshBuf()
    b_east.add_box(np.array([10.0, 0.0, 0.0], dtype=np.float32), 0.2, 0.2, 0.2)
    b_east.emit(glb, "BasisEast", "Steel")
    b_south = MeshBuf()
    b_south.add_box(np.array([0.0, 0.0, 10.0], dtype=np.float32), 0.2, 0.2, 0.2)
    b_south.emit(glb, "BasisSouth", "Steel")

    # 1. Tropical Palm (curved tapered trunk + 12 arched frond fans)
    trunk = MeshBuf()
    fronds = MeshBuf()
    segs = 7
    pts = []
    for k in range(segs + 1):
        u = k / segs
        pts.append(np.array([0.45 * math.sin(u * 1.4), u * 9.5, 0.15 * u * u], dtype=np.float32))
    for k in range(segs):
        r0 = 0.28 * (1.0 - 0.45 * (k / segs))
        r1 = 0.28 * (1.0 - 0.45 * ((k + 1) / segs))
        trunk.add_cylinder(pts[k], pts[k + 1], r0, r1, segs=7, color=(0.56, 0.48, 0.40, 1.0))
    crown = pts[-1]
    for f in range(12):
        ang = f * (2 * math.pi / 12.0) + (0.25 if f % 2 else 0.0)
        elev_ang = 0.35 if f % 3 == 0 else (-0.10 if f % 3 == 1 else 0.12)
        fl = 3.2 if f % 2 == 0 else 2.6
        ca, sa = math.cos(ang), math.sin(ang)
        fwd = np.array([ca, elev_ang, sa], dtype=np.float32)
        side = np.array([-sa, 0.0, ca], dtype=np.float32)
        p0 = crown
        p1 = crown + fwd * (fl * 0.48) + np.array([0, 0.35, 0])
        p2 = crown + fwd * fl - np.array([0, 0.75, 0])
        w1 = 0.46
        fronds.add_quad(p0 - side * 0.10, p0 + side * 0.10, p1 + side * w1, p1 - side * w1, color=(0.24, 0.46, 0.18, 1))
        fronds.add_quad(p1 - side * w1, p1 + side * w1, p2 + side * 0.06, p2 - side * 0.06, color=(0.28, 0.52, 0.20, 1))
    prims = [
        glb.primitive(np.vstack(trunk.pos), np.vstack(trunk.norm), np.vstack(trunk.uv), np.concatenate(trunk.idx), "PalmTrunk", np.vstack(trunk.col)),
        glb.primitive(np.vstack(fronds.pos), np.vstack(fronds.norm), np.vstack(fronds.uv), np.concatenate(fronds.idx), "Foliage", np.vstack(fronds.col)),
    ]
    glb.mesh("Palm", prims)

    # 2. Night-race Stadium Floodlight Gantry Tower (22m steel mast + glowing LED head array)
    pole = MeshBuf()
    head = MeshBuf()
    pole.add_cylinder(np.array([0, 0, 0.0]), np.array([0, 21.5, 0.0]), 0.36, 0.18, segs=8, color=(0.55, 0.58, 0.62, 1))
    pole.add_box(np.array([0, 21.2, 1.4]), 4.4, 0.5, 2.8, color=(0.35, 0.38, 0.42, 1))
    head.add_box(np.array([0, 20.85, 2.2]), 4.0, 0.35, 1.4, color=(1.0, 0.98, 0.94, 1))
    glb.mesh("Floodlight", [
        glb.primitive(np.vstack(pole.pos), np.vstack(pole.norm), np.vstack(pole.uv), np.concatenate(pole.idx), "Steel", np.vstack(pole.col)),
        glb.primitive(np.vstack(head.pos), np.vstack(head.norm), np.vstack(head.uv), np.concatenate(head.idx), "FloodlightLED", np.vstack(head.col)),
    ])

    # 3. CC0 PolyHaven Trees, Shrubs, Street Lamps (fallback procedural if cache absent)
    if not _load_cc0_prop_into_glb(glb, "Island", CC0_SRC / "island_tree_02", "Foliage"):
        tb, fb = MeshBuf(), MeshBuf()
        tb.add_cylinder(np.array([0, 0, 0.0]), np.array([0, 4.2, 0.0]), 0.25, 0.14, 7)
        for dy, rad in ((4.8, 2.5), (6.4, 2.0), (7.6, 1.3)):
            fb.add_box(np.array([0, dy, 0.0]), rad * 2, rad * 1.1, rad * 2, color=(0.20, 0.40, 0.16, 1))
        glb.mesh("Island", [
            glb.primitive(np.vstack(tb.pos), np.vstack(tb.norm), np.vstack(tb.uv), np.concatenate(tb.idx), "PalmTrunk", np.vstack(tb.col)),
            glb.primitive(np.vstack(fb.pos), np.vstack(fb.norm), np.vstack(fb.uv), np.concatenate(fb.idx), "Foliage", np.vstack(fb.col)),
        ])
    if not _load_cc0_prop_into_glb(glb, "Shrub", CC0_SRC / "shrub_01", "Foliage"):
        sb = MeshBuf()
        sb.add_box(np.array([0, 0.65, 0.0]), 1.6, 1.3, 1.6, color=(0.22, 0.44, 0.18, 1))
        glb.mesh("Shrub", [glb.primitive(np.vstack(sb.pos), np.vstack(sb.norm), np.vstack(sb.uv), np.concatenate(sb.idx), "Foliage", np.vstack(sb.col))])
    if not _load_cc0_prop_into_glb(glb, "Lamp", CC0_SRC / "street_lamp_01", "Steel"):
        lb = MeshBuf()
        lb.add_cylinder(np.array([0, 0, 0.0]), np.array([0, 8.2, 0.0]), 0.14, 0.08, 7)
        lb.add_box(np.array([0, 8.2, 1.0]), 0.35, 0.25, 2.0)
        glb.mesh("Lamp", [glb.primitive(np.vstack(lb.pos), np.vstack(lb.norm), np.vstack(lb.uv), np.concatenate(lb.idx), "Steel", np.vstack(lb.col))])


def _add_superyacht(hull_buf: MeshBuf, deck_buf: MeshBuf, glass_buf: MeshBuf, cx: float, cy: float, cz: float, length: float, yaw: float, is_sailboat: bool = False) -> None:
    """Build a realistic multi-deck curved-hull superyacht or sailing yacht."""
    beam = length * (0.20 if not is_sailboat else 0.24)
    cy_, sy_ = math.cos(yaw), math.sin(yaw)

    def to_w(lx, ly, lz):
        # Match MeshBuf.add_box right-handed Y-axis rotation so hull & superstructure align identically!
        return np.array([cx + lx * cy_ + lz * sy_, cy + ly, cz - lx * sy_ + lz * cy_], dtype=np.float32)

    # Tapered flared hull profile along length Z in [-L/2, +L/2] (bow at +L/2)
    z_fracs = np.array([-0.50, -0.32, -0.05, 0.22, 0.40, 0.50])
    w_fracs = np.array([0.78, 0.96, 1.00, 0.86, 0.44, 0.02])
    h_fracs = np.array([0.85, 0.90, 0.95, 1.05, 1.18, 1.28])
    freeboard = max(1.4, length * 0.065)

    for k in range(len(z_fracs) - 1):
        z0, z1 = z_fracs[k] * length, z_fracs[k + 1] * length
        w0, w1 = w_fracs[k] * beam * 0.5, w_fracs[k + 1] * beam * 0.5
        h0, h1 = h_fracs[k] * freeboard, h_fracs[k + 1] * freeboard
        # Port & starboard hull sides (flared outward slightly from waterline)
        for s in (-1.0, 1.0):
            wb0, wb1 = w0 * 0.80 * s, w1 * 0.80 * s
            wt0, wt1 = w0 * s, w1 * s
            p00, p01 = to_w(wb0, -0.3, z0), to_w(wb1, -0.3, z1)
            p10, p11 = to_w(wt0, h0, z0), to_w(wt1, h1, z1)
            if s > 0:
                hull_buf.add_quad(p00, p01, p11, p10, color=(0.95, 0.96, 0.97, 1))
            else:
                hull_buf.add_quad(p01, p00, p10, p11, color=(0.95, 0.96, 0.97, 1))
        # Teak main deck surface
        deck_buf.add_quad(
            to_w(-w0, h0, z0), to_w(-w1, h1, z1), to_w(w1, h1, z1), to_w(w0, h0, z0),
            color=(0.68, 0.50, 0.32, 1),
        )

    if is_sailboat:
        # Cabin coachroof + tall tapered aluminum mast + dual spreaders
        hull_buf.add_box(to_w(0, freeboard + 0.55, -length * 0.05), beam * 0.62, 1.1, length * 0.42, yaw, color=(0.96, 0.96, 0.96, 1))
        mast_h = length * 1.15
        hull_buf.add_cylinder(to_w(0, freeboard + 1.0, length * 0.04), to_w(0, freeboard + mast_h, length * 0.04), 0.14, 0.06, 7, color=(0.86, 0.88, 0.90, 1))
        for sp_f, sp_w in ((0.45, beam * 0.85), (0.72, beam * 0.55)):
            hull_buf.add_box(to_w(0, freeboard + mast_h * sp_f, length * 0.04), sp_w, 0.08, 0.10, yaw, color=(0.86, 0.88, 0.90, 1))
        return

    # Superyacht 3-tier white superstructure + dark tinted wrap-around panoramic bridge glazing + radar mast
    tiers = [
        (0.0, 0.78, 0.62, -0.06, max(2.2, freeboard * 0.88)),
        (1.0, 0.64, 0.46, -0.02, max(2.0, freeboard * 0.78)),
        (2.0, 0.46, 0.30,  0.02, max(1.6, freeboard * 0.62)),
    ]
    cur_y = freeboard
    for idx_t, wf, lf, z_off, th in tiers:
        if idx_t == 2 and length < 32.0:
            break
        sw, sl = beam * wf, length * lf
        zc = length * z_off
        hull_buf.add_box(to_w(0, cur_y + th * 0.5, zc), sw, th, sl, yaw, color=(0.97, 0.97, 0.98, 1))
        # Dark horizontal tinted glass ribbon band on each deck
        glass_buf.add_box(to_w(0, cur_y + th * 0.56, zc + sl * 0.03), sw + 0.12, th * 0.46, sl * 0.82, yaw, color=(0.06, 0.10, 0.14, 1))
        cur_y += th
    # Radar mast & twin satcom domes
    hull_buf.add_cylinder(to_w(0, cur_y, length * 0.06), to_w(0, cur_y + max(3.5, length * 0.10), length * 0.02), 0.25, 0.10, 7, color=(0.94, 0.95, 0.96, 1))
    hull_buf.add_box(to_w(0, cur_y + 0.8, -length * 0.04), 1.4, 1.2, 1.4, yaw, color=(0.98, 0.98, 0.98, 1))


# ===========================================================================
# W1-ENV: override-driven generators
# ===========================================================================

# Overture building class -> archetype (height defaults + facade choice)
_ARCH_BY_CLASS: dict[str, str] = {
    "grandstand": "grandstand",
    "garage": "garage", "garages": "garage", "parking": "garage",
    "pit": "pit_building", "paddock": "pit_building",
    "roof": "canopy", "carport": "canopy",
    "industrial": "industrial", "warehouse": "industrial", "factory": "industrial", "manufacture": "industrial",
    "hangar": "industrial", "shed": "industrial", "storage_tank": "industrial", "transformer_tower": "industrial",
    "service": "industrial", "cowshed": "industrial", "barn": "industrial", "stable": "industrial", "silo": "industrial",
    "farm_auxiliary": "industrial", "greenhouse": "industrial", "hut": "industrial",
    "stadium": "stadium", "sports_centre": "stadium", "sports_hall": "stadium", "arena": "stadium",
    "exhibition_centre": "exhibition_hall", "conference_centre": "exhibition_hall",
    "hotel": "hotel",
    "office": "office", "commercial": "office",
    "apartments": "residential", "residential": "residential", "house": "residential", "detached": "residential",
    "semidetached_house": "residential", "terrace": "residential", "dormitory": "residential", "bungalow": "residential",
    "farm": "residential", "retail": "residential",
}
_ARCH_BY_SUBTYPE: dict[str, str] = {"industrial": "industrial", "agricultural": "industrial", "outbuilding": "industrial"}
# Class default heights (m) before the +-15 % crc32 jitter
_ARCH_HEIGHT: dict[str | None, float] = {
    "grandstand": 12.0, "garage": 9.0, "pit_building": 9.0, "industrial": 8.0, "residential": 10.0, "office": 18.0,
    "hotel": 30.0, "stadium": 24.0, "exhibition_hall": 14.0, "landmark": 20.0, "canopy": 4.5, "pavilion": 6.0, None: 10.0,
}
# Plain (no window grid) facade for these archetypes
_PLAIN_ARCH = {"grandstand", "garage", "industrial", "stadium", "exhibition_hall"}
_FACADE_STYLES = ("BelleEpoque", "Riviera", "Tower", "Subtropical", "Paddock", "NightTower")
_DEFAULT_PALETTE: dict[str, Any] = {"low_rise": {"Subtropical": 1.0}, "high_rise": {"Tower": 1.0}, "high_rise_min_m": 22.0}
_RUNOFF: dict[str, tuple[str, dict[str, Any]]] = {
    "asphalt": ("Asphalt", {"color": (0.30, 0.30, 0.31), "rough": 0.86}),
    "gravel": ("Gravel", {"color": (0.56, 0.50, 0.40), "rough": 0.95}),
    "grass": ("Grass", {"color": (0.18, 0.34, 0.11), "rough": 0.92}),
    "sadu": ("Sadu", {"color": (0.12, 0.40, 0.14), "rough": 0.80}),
    "painted": ("Painted", {"color": (0.22, 0.36, 0.58), "rough": 0.62}),
}
# kind -> (clearance m, deck depth m, width along the track m). Single source of truth: track.OVERPASS_DEFAULTS
# (TrackData.overpasses and the manifest already carry these values; this table is only the fallback for
# TrackData objects without an overpasses field).
try:
    from .track import OVERPASS_DEFAULTS as _OVERHEAD_DEFAULTS  # noqa: E402
except ImportError:  # pragma: no cover - track.py always defines it since wave 1
    _OVERHEAD_DEFAULTS: dict[str, tuple[float, float, float]] = {
        "road": (5.5, 1.4, 12.0), "rail": (6.0, 1.6, 8.0), "monorail": (7.0, 1.5, 4.0), "footbridge": (5.2, 0.8, 4.0),
        "ad_arch": (6.0, 1.2, 2.0), "hotel": (9.0, 6.0, 40.0), "gondola": (15.0, 0.5, 3.0), "grandstand_wing": (6.0, 3.0, 30.0),
    }
_PED_KINDS = ("footbridge", "ad_arch", "gondola")
_UP = np.array([0.0, 1.0, 0.0])


def _seed(tag: str) -> int:
    """Process-independent RNG seed (Python's hash() is salted per process)."""
    return zlib.crc32(tag.encode("utf-8")) & 0x7FFFFFFF


def _unit(*key: Any) -> float:
    """Deterministic pseudo-random number in [0, 1) from a key."""
    return (zlib.crc32("|".join(str(k) for k in key).encode("utf-8")) & 0xFFFFFFFF) / 4294967296.0


def _cyclic_runs(mask: np.ndarray) -> list[np.ndarray]:
    """Station index arrays of the True runs of a closed-lap mask (a run across station 0 stays whole)."""
    mask = np.asarray(mask, dtype=bool)
    n = len(mask)
    if n == 0 or not mask.any():
        return []
    if mask.all():
        return [np.arange(n)]
    start = int(np.flatnonzero(~mask)[0])
    rolled = np.roll(mask, -start)
    return [(np.arange(a, b + 1) + start) % n for a, b in _contiguous_spans(rolled, min_len=1)]


def _run_pairs(run: np.ndarray, n: int) -> list[tuple[int, int]]:
    pairs = [(int(run[k]), int(run[k + 1])) for k in range(len(run) - 1)]
    if len(run) == n:
        pairs.append((int(run[-1]), int(run[0])))
    return pairs


def _quad_up(buf: MeshBuf, a, b, c, d, color=(1, 1, 1, 1)) -> None:
    """Add a quad whose normal points up (+Y)."""
    a, b, c, d = (np.asarray(p, dtype=np.float64) for p in (a, b, c, d))
    if float(np.cross(b - a, c - a)[1]) < 0.0:
        buf.add_quad(a, d, c, b, color=color)
    else:
        buf.add_quad(a, b, c, d, color=color)


def _polys_of(geom: Any) -> list[sgeom.Polygon]:
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "Polygon":
        return [geom]
    if hasattr(geom, "geoms"):
        out: list[sgeom.Polygon] = []
        for g in geom.geoms:
            out.extend(_polys_of(g))
        return out
    return []


def _ll_poly(frame: LocalFrame, ring: Any) -> sgeom.Polygon | None:
    try:
        a = np.asarray(ring, dtype=np.float64)
        x, z = frame.lonlat_to_xz(a[:, 0], a[:, 1])
        p = sgeom.Polygon(np.column_stack([x, z])).buffer(0)
        return p if not p.is_empty else None
    except Exception:  # noqa: BLE001
        return None


def _sides(side: str, turn: float = 1.0) -> list[float]:
    return {"left": [-1.0], "right": [1.0], "both": [-1.0, 1.0], "inside": [turn], "outside": [-turn]}.get(side, [-1.0, 1.0])


def _hex_lin(c: Any) -> tuple[float, float, float]:
    if isinstance(c, str):
        v = overrides.srgb_hex_to_linear(c)
        return (float(v[0]), float(v[1]), float(v[2]))
    return (float(c[0]), float(c[1]), float(c[2]))


class _Lap:
    """Station arrays of the closed lap with side-aware lateral queries."""

    def __init__(self, track: TrackData, warn: Any) -> None:
        self.t = track
        self.warn = warn
        self.c = np.asarray(track.center, dtype=np.float64)
        self.n = len(self.c)
        self.xz = np.ascontiguousarray(self.c[:, [0, 2]])
        self.tree = cKDTree(self.xz)
        self.s = np.asarray(track.station_s, dtype=np.float64)
        seg = np.hypot(*(np.roll(self.xz, -1, axis=0) - self.xz).T)
        self.seg = seg
        self.lap = float(track.lap_length_m) if float(track.lap_length_m or 0) > 0 else float(seg.sum())
        self.hw_l = np.asarray(track.half_width_l, dtype=np.float64)
        self.hw_r = np.asarray(track.half_width_r, dtype=np.float64)
        self.hw_max = np.maximum(self.hw_l, self.hw_r)
        self.hw_top = float(self.hw_max.max())
        self.rv = np.asarray(track.right_vec, dtype=np.float64)[:, [0, 2]]
        self.le = np.asarray(track.left_edge, dtype=np.float64)
        self.re = np.asarray(track.right_edge, dtype=np.float64)
        self.road_top = np.maximum(self.c[:, 1], np.maximum(self.le[:, 1], self.re[:, 1]))
        try:
            self.resolver: overrides.Resolver | None = overrides.Resolver(track.frame, self.xz, self.s, self.lap)
        except Exception as e:  # noqa: BLE001
            warn(f"resolver unavailable: {e}")
            self.resolver = None

    # -- positions along the lap ----------------------------------------------
    def ds(self, a: Any, b: Any) -> np.ndarray:
        d = np.abs(np.asarray(a, dtype=np.float64) - np.asarray(b, dtype=np.float64)) % self.lap
        return np.minimum(d, self.lap - d)

    def range(self, rng: Any, what: str) -> tuple[float, float] | None:
        if self.resolver is None:
            return None
        try:
            s0, s1 = self.resolver.range(rng)
            return float(s0), float(s1)
        except Exception as e:  # noqa: BLE001
            self.warn(f"{what}: range not resolved ({e})")
            return None

    def s_of(self, anchor: Any, what: str) -> float | None:
        if self.resolver is None:
            return None
        try:
            return float(self.resolver.s(anchor))
        except Exception as e:  # noqa: BLE001
            self.warn(f"{what}: anchor not resolved ({e})")
            return None

    def range_mask(self, s0: float, s1: float, pad: float = 0.0) -> np.ndarray:
        length = (s1 - s0) % self.lap
        if length + 2.0 * pad >= self.lap:
            return np.ones(self.n, dtype=bool)
        a, b = (s0 - pad) % self.lap, (s1 + pad) % self.lap
        return ((self.s >= a) & (self.s <= b)) if a <= b else ((self.s >= a) | (self.s <= b))

    def at(self, s_m: float) -> tuple[int, int, float]:
        s_m = float(s_m) % self.lap
        i = int(np.searchsorted(self.s, s_m, side="right") - 1) % self.n
        j = (i + 1) % self.n
        span = (self.s[j] - self.s[i]) if j else (self.lap - self.s[i])
        return i, j, float(np.clip((s_m - self.s[i]) / max(span, 1e-6), 0.0, 1.0))

    # -- lateral queries --------------------------------------------------------
    def lateral(self, pts: np.ndarray, idx: np.ndarray) -> np.ndarray:
        rel = pts - self.xz[idx]
        return rel[:, 0] * self.rv[idx, 0] + rel[:, 1] * self.rv[idx, 1]

    def side_hw(self, lat: np.ndarray, idx: np.ndarray) -> np.ndarray:
        return np.where(lat >= 0.0, self.hw_r[idx], self.hw_l[idx])

    def clear(self, pts: Any, margin: float) -> np.ndarray:
        """True where a point lies at least `margin` outside the asphalt of its nearest station
        (signed lateral offset against THAT side's half width)."""
        pts = np.atleast_2d(np.asarray(pts, dtype=np.float64))
        _, idx = self.tree.query(pts)
        lat = self.lateral(pts, idx)
        return np.abs(lat) >= self.side_hw(lat, idx) + margin

    def clear_all(self, pts: Any, margin: float, k: int = 8) -> np.ndarray:
        """Like clear() but against the k nearest stations (any branch)."""
        pts = np.atleast_2d(np.asarray(pts, dtype=np.float64))
        if not len(pts):
            return np.zeros(0, dtype=bool)
        k = min(k, self.n)
        _, idx = self.tree.query(pts, k=k)
        idx = idx.reshape(len(pts), -1)
        ok = np.ones(len(pts), dtype=bool)
        for c in range(idx.shape[1]):
            lat = self.lateral(pts, idx[:, c])
            along = np.abs((pts[:, 0] - self.xz[idx[:, c], 0]) * self.rv[idx[:, c], 1] - (pts[:, 1] - self.xz[idx[:, c], 1]) * self.rv[idx[:, c], 0])
            near = along <= np.maximum(self.seg[idx[:, c]], 1.0)
            ok &= ~(near & (np.abs(lat) < self.side_hw(lat, idx[:, c]) + margin))
        return ok

    def surface_y(self, idx: Any, lat: Any) -> np.ndarray:
        """Road surface height at a lateral offset (banking-aware, clamped to the edges)."""
        idx = np.asarray(idx)
        lat = np.asarray(lat, dtype=np.float64)
        cy = self.c[idx, 1]
        tl = np.clip(-lat / np.maximum(self.hw_l[idx], 0.1), 0.0, 1.0)
        tr = np.clip(lat / np.maximum(self.hw_r[idx], 0.1), 0.0, 1.0)
        return np.where(lat < 0.0, cy + (self.le[idx, 1] - cy) * tl, cy + (self.re[idx, 1] - cy) * tr)


class _Terrain:
    """Height of the emitted terrain grid (same triangle split as the mesh), elevation model outside."""

    def __init__(self, gx: np.ndarray, gz: np.ndarray, YY: np.ndarray, elev: ElevationModel) -> None:
        self.x0, self.z0 = float(gx[0]), float(gz[0])
        self.dx, self.dz = float(gx[1] - gx[0]), float(gz[1] - gz[0])
        self.gn = len(gx)
        self.Y = YY
        self.elev = elev

    def __call__(self, x: Any, z: Any) -> np.ndarray:
        x = np.atleast_1d(np.asarray(x, dtype=np.float64)).ravel()
        z = np.atleast_1d(np.asarray(z, dtype=np.float64)).ravel()
        fx = (x - self.x0) / self.dx
        fz = (z - self.z0) / self.dz
        g = self.gn - 1
        inside = (fx >= 0) & (fx <= g) & (fz >= 0) & (fz <= g)
        out = np.zeros(len(x), dtype=np.float64)
        if (~inside).any():
            out[~inside] = self.elev.sample(x[~inside], z[~inside])
        if inside.any():
            fxi, fzi = fx[inside], fz[inside]
            ii = np.clip(np.floor(fxi).astype(np.int64), 0, g - 1)
            jj = np.clip(np.floor(fzi).astype(np.int64), 0, g - 1)
            u, v = fxi - ii, fzi - jj
            Y = self.Y
            y00, y10, y01, y11 = Y[jj, ii], Y[jj, ii + 1], Y[jj + 1, ii], Y[jj + 1, ii + 1]
            out[inside] = np.where(v >= u, y00 + v * (y01 - y00) + u * (y11 - y01), y00 + u * (y10 - y00) + v * (y11 - y10))
        return out

    def at(self, x: float, z: float) -> float:
        return float(self(np.array([x]), np.array([z]))[0])


# Legacy emission order (mesh names are matched by StintLook.cpp, bake-ground.py, bake-cinema.py,
# Film/Season/bake.py and the import scripts; never rename).
_EMIT_ORDER: tuple[tuple[str, str], ...] = (
    ("Permanent_Track_Asphalt", "AsphaltMain"),
    ("Permanent_Track_Asphalt_Resurfaced", "AsphaltResurfaced"),
    ("Permanent_Track_WhiteLines", "WhiteLine"),
    ("Permanent_Track_StartGrid", "StartGrid"),
    ("Permanent_Track_PitLane", "AsphaltMain"),
    ("Permanent_Track_PitWall", "Concrete"),
    ("Permanent_Track_Kerbs_A", "KerbA"),
    ("Permanent_Track_Kerbs_B", "KerbB"),
    ("Permanent_Track_Drainage", "DrainChannel"),
    ("Permanent_Track_Aprons", "Apron"),
    ("Permanent_Terrain_Ground", "OrthoGround"),
    ("Permanent_Water", "Water"),
    ("Permanent_Roofs", "OrthoRoofs"),
    ("Temporary_Track_Barriers_Armco", "Armco"),
    ("Temporary_Track_Barriers_Concrete", "ConcreteBarrier"),
    ("Temporary_Track_Tecpro", "Tecpro"),
    ("Temporary_Track_CatchFences", "CatchFence"),
    ("Temporary_Track_Sponsors", "SponsorBoard"),
    ("Temporary_Track_StartGantry", "Steel"),
    ("Temporary_Track_StartLights", "StartLights"),
    ("Temporary_Grandstands", "Concrete"),
    ("Temporary_Spectators", "Spectators"),
    ("Temporary_Paddock_Complex", "Facade_Paddock"),
    ("Temporary_PedestrianBridges", "Steel"),
    ("Temporary_Cranes_TVTowers", "Steel"),
) + tuple((f"Permanent_Buildings_{st}", f"Facade_{st}") for st in _FACADE_STYLES)


class _VenueBuilder:
    def __init__(self, track: TrackData, elev: ElevationModel, lidar: LidarProduct | None, ortho: OrthoProduct,
                 textures: dict[str, Path], provenance: ProvenanceLog) -> None:
        self.track = track
        self.elev = elev
        self.lidar = lidar
        self.ortho = ortho
        self.textures = textures
        self.provenance = provenance
        self.cid = track.circuit_id
        self.ov = overrides.load(self.cid)
        self.prof = CIRCUIT_PROFILES.get(self.cid, CIRCUIT_PROFILES["monza"])
        self.warnings: list[str] = []
        self.stats: dict[str, Any] = {}
        self.glb = GLB()
        self.layers: list[dict[str, Any]] = []
        self.bufs: dict[str, MeshBuf] = {}
        self.buf_mat: dict[str, str] = {}
        self.lap = _Lap(track, self.warn)
        self.n = self.lap.n
        self.s = self.lap.s
        from . import venues as _venues  # lazy: venues/<cid>.py imports this module
        self.venue = _venues.load(self.cid)
        self.ctx = _venues.VenueContext(
            cid=self.cid, track=track, elev=elev, lidar=lidar, ortho=ortho, glb=self.glb, layers=self.layers,
            provenance=provenance, overrides=self.ov, profile=self.prof, textures=textures, bufs=self.bufs,
        )
        self.ctx.builder = self
        self.occupied: list[sgeom.Polygon] = []      # buildings, stands, paddock footprints (instances avoid them)
        self.kept_buildings: list[sgeom.Polygon] = []
        self.terrain: _Terrain | None = None
        self.water_union = None
        self._kerb_map: dict[tuple[float, float, float], MeshBuf] = {}
        self._kerbed = {-1.0: np.zeros(self.n, dtype=bool), 1.0: np.zeros(self.n, dtype=bool)}

    # -- small utilities ------------------------------------------------------
    def warn(self, msg: str) -> None:
        self.warnings.append(msg)
        print(f"[environment] {self.cid}: {msg}", file=sys.stderr)

    def B(self, name: str, mat: str) -> MeshBuf:
        if name not in self.bufs:
            self.bufs[name] = MeshBuf()
            self.buf_mat[name] = mat
        return self.bufs[name]

    def need_mat(self, name: str, **kw: Any) -> str:
        if name not in self.glb.materials:
            self.glb.mat(name, **kw)
        return name

    def ground(self, x: Any, z: Any) -> np.ndarray:
        if self.terrain is not None:
            return self.terrain(x, z)
        return self.elev.sample(np.atleast_1d(np.asarray(x, dtype=np.float64)), np.atleast_1d(np.asarray(z, dtype=np.float64)))

    def in_escape(self, xz: np.ndarray, margin: float = 1.5) -> np.ndarray:
        xz = np.atleast_2d(np.asarray(xz, dtype=np.float64))
        geom = self._esc_buf.get(margin)
        if geom is None:
            geom = self.esc_union.buffer(margin) if self.esc_union is not None else None
            self._esc_buf[margin] = geom
        if geom is None or not len(xz):
            return np.zeros(len(xz), dtype=bool)
        return shapely.contains_xy(geom, xz[:, 0], xz[:, 1])

    def in_pit(self, xz: np.ndarray, radius: float) -> np.ndarray:
        xz = np.atleast_2d(np.asarray(xz, dtype=np.float64))
        if self.pit_tree is None or not len(xz):
            return np.zeros(len(xz), dtype=bool)
        d, _ = self.pit_tree.query(xz)
        return d < radius

    def frame_at(self, s_m: float) -> dict[str, Any]:
        i, j, f = self.lap.at(s_m)
        T = self.track

        def L(a: np.ndarray) -> Any:
            return np.asarray(a[i], dtype=np.float64) * (1.0 - f) + np.asarray(a[j], dtype=np.float64) * f

        t, rv, nm = L(T.tangent), L(T.right_vec), L(T.normal)
        return {
            "i": i, "c": L(T.center), "t": t / max(1e-9, np.linalg.norm(t)), "rv": rv / max(1e-9, np.linalg.norm(rv)),
            "nm": nm / max(1e-9, np.linalg.norm(nm)), "hw_l": float(L(self.lap.hw_l)), "hw_r": float(L(self.lap.hw_r)),
            "yl": float(L(self.lap.le[:, 1])), "yr": float(L(self.lap.re[:, 1])),
        }

    @staticmethod
    def frame_y(fr: dict[str, Any], lat: float) -> float:
        cy = float(fr["c"][1])
        if lat < 0:
            return cy + (fr["yl"] - cy) * min(1.0, -lat / max(0.1, fr["hw_l"]))
        return cy + (fr["yr"] - cy) * min(1.0, lat / max(0.1, fr["hw_r"]))

    def corridor(self, mask: np.ndarray, margin: float, any_end: bool = False) -> Any:
        """Union of per-segment hulls between L = edge_l - margin and R = edge_r + margin (segments k->k+1
        with both stations in mask, or either one with any_end)."""
        n = self.n
        mask = np.asarray(mask, dtype=bool)
        idx = np.flatnonzero((mask | np.roll(mask, -1)) if any_end else (mask & np.roll(mask, -1)))
        if not len(idx):
            return None
        k1 = (idx + 1) % n
        lap = self.lap
        Lp = lap.xz - lap.rv * (lap.hw_l + margin)[:, None]
        Rp = lap.xz + lap.rv * (lap.hw_r + margin)[:, None]
        quads = np.stack([Lp[idx], Lp[k1], Rp[k1], Rp[idx]], axis=1)
        hulls = shapely.convex_hull(shapely.multipoints(quads))
        return shapely.union_all(hulls)

    # =========================================================================
    def run(self, out_dir: Path, stem: str) -> tuple[Path, Path, list[dict[str, Any]], dict[str, list[float]]]:
        self._materials()
        self._escapes()
        self._shells()
        self._decks()
        self._pit_lane()
        self._surface()
        self._grid_and_gantry()
        self._kerbs()
        self._aprons()
        self._barriers()
        self._terrain_and_water()
        self._pit_wall()
        self._corridors()
        self._garage_strip()
        self._buildings()
        self._venue_build()
        self._pit_complex()
        self._grandstands()
        self._overhead()
        self._track_decks()
        self._runoff()
        self._escape_lanes()
        self._cranes()
        self._landmarks()
        self._emit_all()
        _add_procedural_basis_props(self.glb)
        instances = self._instances()
        self._provenance()

        out_dir.mkdir(parents=True, exist_ok=True)
        venue_glb = out_dir / f"{stem}Venue.glb"
        self.glb.write(venue_glb)
        inst_json = out_dir / f"{stem}Instances.json"
        inst_json.write_text(json.dumps(instances, indent=1), encoding="utf-8")
        YY = self.terrain.Y
        bounds = {
            "min": [round(float(self.min_x), 1), round(float(YY.min()) - 2.0, 1), round(float(self.min_z), 1)],
            "max": [round(float(self.max_x), 1), round(float(YY.max()) + 110.0, 1), round(float(self.max_z), 1)],
        }
        return venue_glb, inst_json, self.layers, bounds

    # =========================================================================
    # Materials
    # =========================================================================
    def _materials(self) -> None:
        t, prof, ortho = self.textures, self.prof, self.ortho
        tbl: dict[str, dict[str, Any]] = {
            "AsphaltMain": dict(color=(0.95, 0.95, 0.95), diffuse=t["asphalt_diff"], normal=t.get("cc0_asphalt_norm", t["asphalt_norm"]), arm=t["asphalt_arm"], rough=1.0, metal=0.0),
            "AsphaltResurfaced": dict(color=(0.92, 0.92, 0.94), diffuse=t["asphalt_fresh_diff"], normal=t["asphalt_norm"], arm=t["asphalt_fresh_arm"], rough=1.0, metal=0.0),
            "WhiteLine": dict(color=(0.96, 0.96, 0.95), rough=0.58),
            "StartGrid": dict(color=(0.96, 0.96, 0.96), rough=0.55),
            "KerbA": dict(color=prof["kerb_a"], normal=t["concrete_norm"], rough=0.68),
            "KerbB": dict(color=prof["kerb_b"], normal=t["concrete_norm"], rough=0.66),
            "Apron": dict(color=prof["apron"], normal=t["asphalt_norm"], rough=0.78),
            "DrainChannel": dict(color=(0.28, 0.30, 0.32), rough=0.45, metal=0.0),
            "Armco": dict(color=(0.96, 0.96, 0.98), diffuse=t["armco_diff"], normal=t["armco_norm"], arm=t["armco_arm"], rough=1.0, metal=1.0),
            "Concrete": dict(color=(0.92, 0.92, 0.90), diffuse=t["concrete_diff"], normal=t.get("cc0_concrete_norm", t["concrete_norm"]), arm=t["concrete_arm"], rough=1.0, metal=0.0),
            # concrete barriers get their own material (build_surfaces re-parents M_ConcreteBarrier to M_ScanBarrier)
            "ConcreteBarrier": dict(color=(0.92, 0.92, 0.90), diffuse=t["concrete_diff"], normal=t["concrete_norm"], rough=0.85, metal=0.0),
            "Tecpro": dict(color=(0.98, 0.98, 0.98), diffuse=t["tecpro_diff"], normal=t["tecpro_norm"], rough=0.44),
            "CatchFence": dict(color=(0.88, 0.90, 0.92), diffuse=t["catch_fence"], rough=0.50, metal=0.65, mask=True),
            "SponsorBoard": dict(color=(0.96, 0.96, 0.96), diffuse=t["sponsor_diff"], rough=0.42),
            "Steel": dict(color=(0.74, 0.76, 0.79), rough=0.36, metal=0.82),
            "StartLights": dict(color=(0.98, 0.10, 0.08), rough=0.18),
            "TunnelLight": dict(color=(1.0, 0.88, 0.62), rough=0.15),
            "FloodlightLED": dict(color=(0.98, 0.99, 1.0), rough=0.10),
            "OrthoGround": dict(color=(1.0, 1.0, 1.0), diffuse=ortho.image_path, normal=t["asphalt_norm"], rough=0.88),
            "OrthoRoofs": dict(color=(1.0, 1.0, 1.0), diffuse=ortho.image_path, normal=t["concrete_norm"], rough=0.80),
            "Water": dict(color=(0.06, 0.24, 0.38), normal=t["water_norm"], rough=0.14, metal=0.12),
            "PoolWater": dict(color=(0.06, 0.66, 0.88), normal=t["water_norm"], rough=0.12),
            "YachtWhite": dict(color=(0.97, 0.97, 0.98), rough=0.22, metal=0.06),
            "TeakDeck": dict(color=(0.68, 0.50, 0.32), rough=0.64),
            "GlassDark": dict(color=(0.08, 0.14, 0.20), rough=0.10, metal=0.0),
            "StadiumRoof": dict(color=(0.96, 0.97, 0.98), rough=0.48),
            "Spectators": dict(color=(1.0, 1.0, 1.0), diffuse=t["spectators_diff"], rough=0.82),
            "PalmTrunk": dict(color=(0.56, 0.48, 0.38), normal=t["concrete_norm"], rough=0.90),
            "Foliage": dict(color=(0.24, 0.48, 0.18), rough=0.72),
        }
        for key, mname in (("belleepoque", "Facade_BelleEpoque"), ("riviera", "Facade_Riviera"), ("tower", "Facade_Tower"),
                           ("subtropical", "Facade_Subtropical"), ("paddock", "Facade_Paddock"), ("night_tower", "Facade_NightTower")):
            tbl[mname] = dict(color=(1, 1, 1), diffuse=t[f"facade_{key}_diff"], normal=t[f"facade_{key}_norm"], arm=t[f"facade_{key}_arm"], rough=1.0, metal=1.0)
        for name, kw in (getattr(self.venue, "MATERIAL_OVERRIDES", None) or {}).items():
            tbl[name] = {**tbl.get(name, {}), **kw}
        for name, kw in tbl.items():
            self.glb.mat(name, **kw)

    # =========================================================================
    # Escape openings, explicit tunnel shells, deck spans, pit lane
    # =========================================================================
    def _escapes(self) -> None:
        T = self.track
        eo = list(self.ov.get("escape_openings") or [])
        self.esc: list[tuple[str, sgeom.Polygon, bool, str]] = []
        tep = list(getattr(T, "escape_polygons", None) or [])
        if tep:
            for k, e in enumerate(tep):
                name, poly = e[0], e[1]
                cfg = eo[k] if k < len(eo) and len(tep) == len(eo) else {}
                pave = bool(e[2]) if len(e) > 2 else bool(cfg.get("pave", False))
                self.esc.append((str(name), poly, pave, str(cfg.get("side", "both"))))
        else:
            for k, e in enumerate(eo):
                if e.get("polygon_ll"):
                    poly = _ll_poly(T.frame, e["polygon_ll"])
                elif e.get("local_box"):
                    x0, z0, x1, z1 = (float(v) for v in e["local_box"])
                    poly = sgeom.box(min(x0, x1), min(z0, z1), max(x0, x1), max(z0, z1))
                else:
                    poly = None
                if poly is not None:
                    self.esc.append((e.get("name") or f"escape opening {k + 1}", poly, bool(e.get("pave", False)), e.get("side", "both")))
        polys = [p for _, p, _, _ in self.esc if p is not None and not p.is_empty]
        self.esc_union = shapely.union_all(polys) if polys else None
        self._esc_buf: dict[float, Any] = {}

    def _shells(self) -> None:
        lap = self.lap
        spans: list[dict[str, Any]] = []
        ts = getattr(self.track, "tunnel_spans", None)
        tcfg = self.ov.get("tunnels") or {}
        if ts:
            for sp in ts:
                if not sp.get("explicit") or not sp.get("shell", True):
                    continue
                m = lap.range_mask(float(sp["s0"]), float(sp["s1"]))
                if not m.any():
                    continue
                hw = float(sp.get("shell_half_width_m") or (float(lap.hw_max[m].max()) + 1.5))
                spans.append({"s0": float(sp["s0"]), "s1": float(sp["s1"]), "mask": m, "hw": hw, "name": sp.get("name", "tunnel")})
        elif tcfg.get("mode") == "explicit":
            for k, sp in enumerate(tcfg.get("spans") or []):
                if not sp.get("shell", True):
                    continue
                r = lap.range(sp, "tunnels.spans")
                if r is None:
                    continue
                m = lap.range_mask(*r)
                if not m.any():
                    continue
                hw = float(sp.get("shell_half_width_m") or (float(lap.hw_max[m].max()) + 1.5))
                spans.append({"s0": r[0], "s1": r[1], "mask": m, "hw": hw, "name": sp.get("name", f"tunnel {k + 1}")})
        self.shells = spans
        self.shell_mask = np.zeros(self.n, dtype=bool)
        for sp in spans:
            self.shell_mask |= sp["mask"]

    def _decks(self) -> None:
        lap = self.lap
        decks: list[dict[str, Any]] = []
        tds = getattr(self.track, "deck_spans", None)
        if tds:
            for d in tds:
                try:
                    s0, s1 = float(d["s0"]), float(d["s1"])
                except (KeyError, TypeError, ValueError):
                    continue
                decks.append({"s0": s0, "s1": s1, "mask": lap.range_mask(s0, s1), "parapet": bool(d.get("parapet", True)),
                              "clearance": d.get("clearance_m"), "lower_station": d.get("lower_station"), "kind": d.get("kind", "deck")})
        else:
            br = self.ov.get("bridges") or {}
            for tb in br.get("track_on_bridge") or []:
                r = lap.range(tb, "bridges.track_on_bridge")
                if r is not None:
                    decks.append({"s0": r[0], "s1": r[1], "mask": lap.range_mask(*r), "parapet": bool(tb.get("parapet", True)),
                                  "clearance": tb.get("clearance_m"), "lower_station": None, "kind": "track_on_bridge"})
            cr = br.get("crossover")
            if isinstance(cr, dict) and cr.get("upper"):
                r = lap.range(cr["upper"], "bridges.crossover.upper")
                if r is not None:
                    decks.append({"s0": r[0], "s1": r[1], "mask": lap.range_mask(*r), "parapet": True,
                                  "clearance": cr.get("clearance_m"), "lower_station": None, "kind": "crossover"})
        self.decks = decks
        self.deck_mask = np.zeros(self.n, dtype=bool)
        self.deck_parapet = np.zeros(self.n, dtype=bool)
        for d in decks:
            self.deck_mask |= d["mask"]
            if d["parapet"]:
                self.deck_parapet |= d["mask"]

    def _pit_lane(self) -> None:
        T = self.track
        P = np.asarray(T.pit_xyz, dtype=np.float64).reshape(-1, 3)
        self.pit_P = P
        M = len(P)
        width = getattr(T, "pit_width_m", None)
        if not width:
            width = float(overrides.get(self.ov, "pit.width_m", 10.4) or 10.4)
        self.pit_hw = 0.5 * float(width)
        pt = np.asarray(getattr(T, "pit_tunnel", np.zeros(0, dtype=bool)), dtype=bool).reshape(-1)
        self.pit_tun = pt if len(pt) == M else np.zeros(M, dtype=bool)
        self.pit_tree = cKDTree(P[:, [0, 2]]) if M >= 2 else None
        self.pit_corr = sgeom.LineString(P[:, [0, 2]]).buffer(self.pit_hw + 1.5) if M >= 2 else None
        self.pit_side = 1.0
        if M < 4:
            self.pit_right = np.zeros((M, 3))
            self.pit_s = np.zeros(M)
            return
        pfwd = np.gradient(P, axis=0)
        pfwd /= np.maximum(1e-6, np.linalg.norm(pfwd, axis=1))[:, None]
        pright = np.column_stack([-pfwd[:, 2], np.zeros(M), pfwd[:, 0]])
        ps = np.concatenate([[0.0], np.cumsum(np.linalg.norm(np.diff(P, axis=0), axis=1))])
        self.pit_fwd, self.pit_right, self.pit_s = pfwd, pright, ps
        _, j = self.lap.tree.query(P[:, [0, 2]])
        lat = self.lap.lateral(P[:, [0, 2]], j)
        self.pit_side = 1.0 if float(np.median(lat)) >= 0 else -1.0
        hw = self.pit_hw
        lift = np.array([0, 0.015, 0])
        # Where the pit lane meets the track (merges), keep its surface just under the track asphalt.
        sides, jqs, lats, on_any = [], [], [], np.zeros(M, dtype=bool)
        for sg in (-1.0, 1.0):
            Q = P + pright * (sg * hw) + lift
            qxz = Q[:, [0, 2]]
            _, jq = self.lap.tree.query(qxz)
            latq = self.lap.lateral(qxz, jq)
            on_any |= np.abs(latq) < self.lap.side_hw(latq, jq) + 0.6
            sides.append(Q)
            jqs.append(jq)
            lats.append(latq)
        near = on_any.copy()
        for o in (1, 2, 3):
            near[o:] |= on_any[:-o]
            near[:-o] |= on_any[o:]
        for Q, jq, latq in zip(sides, jqs, lats):
            Q[near, 1] = np.minimum(Q[near, 1], self.lap.surface_y(jq[near], latq[near]) - 0.03)
        self.B("Permanent_Track_PitLane", "AsphaltMain").add_ribbon(sides[0], sides[1], ps, v_scale=0.14)
        # Concrete pit wall between the track and the pit lane (entry/exit 16 % open)
        i0, i1 = int(M * 0.16), int(M * 0.84)
        to_track = self.lap.xz[j] - P[:, [0, 2]]
        side_k = np.sign(to_track[:, 0] * pright[:, 0] + to_track[:, 1] * pright[:, 2])
        w_sign = 1.0 if float(np.median(side_k[i0:i1] if i1 > i0 else side_k)) >= 0 else -1.0
        wpts = P + pright * (w_sign * (hw + 0.35))
        # The wall is extruded TOWARD the track from wpts: its inner face must be off the asphalt too, or it sits
        # on the track where an OSM pit lane converges with it (Spielberg, Mexico City). Where the gap is tight the
        # wall slides up to 0.35 m toward the pit lane (its face then at the pit edge) and thins to 0.2 m before a
        # sample is given up.
        thick = np.full(len(P), 0.42)
        ok = np.zeros(len(P), dtype=bool)
        shift = np.zeros(len(P))
        for sh in (0.0, 0.1, 0.2, 0.35):
            for th in (0.42, 0.3, 0.2):
                todo = ~ok
                if not todo.any():
                    break
                wp = P[todo] + pright[todo] * (w_sign * (hw + 0.35 - sh))
                inn = wp + pright[todo] * (w_sign * th)
                good = self.lap.clear(wp[:, [0, 2]], 0.3 - min(0.25, sh)) & self.lap.clear(inn[:, [0, 2]], 0.05)
                idx = np.flatnonzero(todo)[good]
                ok[idx] = True
                shift[idx] = sh
                thick[idx] = th
        wpts = P + pright * (w_sign * (hw + 0.35 - shift))[:, None]
        inner = wpts + pright * (w_sign * thick)[:, None]
        ok &= ~self.pit_tun
        self.stats["pit_wall_adjusted_samples"] = int((ok & ((shift > 0) | (thick < 0.42)))[i0:i1].sum()) if i1 > i0 else 0
        # Where the pit lane polyline overlaps the track asphalt (pit centre closer than track hw + pit hw) no wall
        # fits between them: those samples stay open and are counted (a track.py pit-placement issue).
        lat_p = self.lap.lateral(P[:, [0, 2]], j)
        overlap = (np.abs(lat_p) - self.lap.side_hw(lat_p, j) - hw) < 0.0
        self.stats["pit_overlaps_track_samples"] = int((overlap & ~self.pit_tun)[i0:i1].sum())
        # emitted by _pit_wall() once the terrain exists (the wall foot follows the final terrain)
        self._pit_wall_job = (wpts, inner, ok, pright, w_sign, ps, i0, i1, thick)

    def _pit_wall(self) -> None:
        job = getattr(self, "_pit_wall_job", None)
        if job is None:
            return
        wpts, inner, ok, pright, w_sign, ps, i0, i1, thick = job
        wall = self.B("Permanent_Track_PitWall", "Concrete")
        # Foot of the wall: min(terrain under both faces, pit surface) - 0.25 m, so it never floats where the
        # terrain falls away from the pit lane (Madrid: up to 1.79 m). The top stays 1.15 m above the pit lane.
        gy = np.minimum(self.ground(wpts[:, 0], wpts[:, 2]), self.ground(inner[:, 0], inner[:, 2]))
        foot = np.minimum(0.0, gy - wpts[:, 1]) - 0.25
        for k in range(i0, i1 - 1):
            if not (ok[k] and ok[k + 1]):
                continue
            h0 = float(min(foot[k], foot[k + 1]))
            _add_extruded_wall(wall, wpts[k], wpts[k + 1], h0, 1.15, float(min(thick[k], thick[k + 1])), pright[k] * w_sign, 0.25,
                               ps[k], ps[k + 1])

    # =========================================================================
    # Asphalt, lines, grid, gantry
    # =========================================================================
    def _surface(self) -> None:
        track, n, s = self.track, self.n, self.s
        asphalt = self.B("Permanent_Track_Asphalt", "AsphaltMain")
        asphalt_fresh = self.B("Permanent_Track_Asphalt_Resurfaced", "AsphaltResurfaced")
        u_fracs = [-1.0, -0.5, 0.0, 0.5, 1.0]
        crowns = [0.0, 0.018, 0.025, 0.018, 0.0]

        def cross_pt(idx: int, uf: float, cr: float) -> np.ndarray:
            t = 0.5 * (uf + 1.0)
            return track.left_edge[idx] * (1.0 - t) + track.right_edge[idx] * t + track.normal[idx] * cr

        for strip_i in range(4):
            u0, u1 = u_fracs[strip_i], u_fracs[strip_i + 1]
            c0, c1 = crowns[strip_i], crowns[strip_i + 1]
            p_l = np.array([cross_pt(i, u0, c0) for i in range(n)])
            p_r = np.array([cross_pt(i, u1, c1) for i in range(n)])
            asphalt.add_ribbon(p_l, p_r, s, u_span=(0.5 * (u0 + 1), 0.5 * (u1 + 1)), v_scale=0.14, closed=True)
        for a, b in _contiguous_spans(track.resurfaced, min_len=3):
            # Follows the 25 mm road crown (same 4 strips) 12 mm above it: a flat ribbon at +12 mm let the old
            # asphalt show through the middle two-thirds.
            idx = range(a, b + 1)
            for strip_i in range(4):
                u0, u1 = u_fracs[strip_i], u_fracs[strip_i + 1]
                c0, c1 = crowns[strip_i] + 0.012, crowns[strip_i + 1] + 0.012
                sl = np.array([cross_pt(i, u0, c0) for i in idx])
                sr = np.array([cross_pt(i, u1, c1) for i in idx])
                asphalt_fresh.add_ribbon(sl, sr, s[a: b + 1], u_span=(0.5 * (u0 + 1), 0.5 * (u1 + 1)), v_scale=0.14, closed=False)
        wlines = self.B("Permanent_Track_WhiteLines", "WhiteLine")
        for side in (-1.0, 1.0):
            edge = track.left_edge if side < 0 else track.right_edge
            inward = track.right_vec * (-side)
            p_a = edge + inward * 0.05 + track.normal * 0.016
            p_b = edge + inward * 0.24 + track.normal * 0.016
            if side < 0:
                wlines.add_ribbon(p_a, p_b, s, v_scale=0.25, closed=True)
            else:
                wlines.add_ribbon(p_b, p_a, s, v_scale=0.25, closed=True)

    def _edges_at(self, s_m: float) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, float]:
        """(left edge, right edge, right vector, tangent, yaw) at lap position s_m. Station 0 uses the exact
        station arrays (bit-identical to the legacy station-0 grid/gantry)."""
        T = self.track
        if abs(((float(s_m) + 0.5 * self.lap.lap) % self.lap.lap) - 0.5 * self.lap.lap) < 1e-6:
            le, re = np.asarray(T.left_edge[0], dtype=np.float64), np.asarray(T.right_edge[0], dtype=np.float64)
            r0, t0 = np.asarray(T.right_vec[0], dtype=np.float64), np.asarray(T.tangent[0], dtype=np.float64)
        else:
            fr = self.frame_at(float(s_m))
            r0, t0 = fr["rv"], fr["t"]
            le = fr["c"] - r0 * fr["hw_l"]
            re = fr["c"] + r0 * fr["hw_r"]
            le[1], re[1] = fr["yl"], fr["yr"]
        return le, re, r0, t0, math.atan2(float(t0[0]), float(t0[2]))

    def _grid_and_gantry(self) -> None:
        T = self.track
        mk = self.ov.get("markings") or {}
        nslots = int(mk.get("grid_slots", 22))
        pitch = float(mk.get("grid_pitch_m", 8.0))
        first = float(mk.get("first_slot_m", 12.0))
        pole = 1.0 if mk.get("pole_side", "left") == "right" else -1.0
        # markings.start_line: the painted START line (pole box reference, start-light gantry). Station 0 stays
        # the timing control line (Road.bin contract): the control-line strip is always drawn there.
        # first_slot_m is measured back from the start line (negative = pole box ahead of it).
        s_start = 0.0
        if mk.get("start_line") is not None:
            v = self.lap.s_of(mk["start_line"], "markings.start_line")
            if v is not None:
                s_start = float(v) % self.lap.lap
        s_gantry = s_start
        if mk.get("gantry_at") is not None:
            v = self.lap.s_of(mk["gantry_at"], "markings.gantry_at")
            if v is not None:
                s_gantry = float(v) % self.lap.lap
        self.start_line_s, self.gantry_s = s_start, s_gantry
        grid = self.B("Permanent_Track_StartGrid", "StartGrid")
        for k in range(nslots):
            fr = self.frame_at(self.lap.lap + s_start - (first + k * pitch))
            side = pole if k % 2 == 0 else -pole
            hw = fr["hw_r"] if side > 0 else fr["hw_l"]
            lat = side * max(0.8, min(2.2, hw - 1.4))
            gc = fr["c"] + fr["rv"] * lat
            gc[1] = self.frame_y(fr, lat)
            gc = gc + fr["nm"] * 0.022
            yaw = math.atan2(fr["t"][0], fr["t"][2])
            grid.add_box(gc + fr["t"] * 2.1, 2.3, 0.015, 0.22, yaw)
            grid.add_box(gc - fr["rv"] * 1.05, 0.16, 0.015, 4.2, yaw)
            grid.add_box(gc + fr["rv"] * 1.05, 0.16, 0.015, 4.2, yaw)
        yaw0 = math.atan2(T.tangent[0, 0], T.tangent[0, 2])
        le, re = np.asarray(T.left_edge[0], dtype=np.float64), np.asarray(T.right_edge[0], dtype=np.float64)
        grid.add_box(0.5 * (le + re) + T.normal[0] * 0.024, float(T.half_width_l[0] + T.half_width_r[0]), 0.015, 0.9, yaw0)
        if self.lap.ds(s_start, 0.0) > 0.5:
            # separate painted start line across the track
            sle, sre, _sr, _st, syaw = self._edges_at(s_start)
            nm = np.asarray(self.frame_at(s_start)["nm"], dtype=np.float64)
            grid.add_box(0.5 * (sle + sre) + nm * 0.024, float(np.hypot(*(sre - sle)[[0, 2]])), 0.015, 0.6, syaw)

        stats_g: dict[str, Any] = {"start_line_s": round(s_start, 2), "gantry_s": round(s_gantry, 2)}
        if not bool(mk.get("gantry", True)):
            stats_g["gantry"] = False
            self.stats["gantry"] = stats_g
            return
        # Start-light gantry: legs gantry_setback_m (>= 1.5 m) outside each edge, beam spanning the legs.
        setback = max(1.5, float(mk.get("gantry_setback_m", 3.75)))
        gantry = self.B("Temporary_Track_StartGantry", "Steel")
        slights = self.B("Temporary_Track_StartLights", "StartLights")
        le, re, r0, _t0, yaw0 = self._edges_at(s_gantry)
        leg_l = le - r0 * (setback + 0.45)
        leg_r = re + r0 * (setback + 0.45)
        pushed = 0.0
        for _ in range(80):   # a leg inside the pit lane moves outward until it clears it (gantry spans the pit)
            moved = False
            for sgn in (-1.0, 1.0):
                leg = leg_l if sgn < 0 else leg_r
                if bool(self.in_pit(leg[[0, 2]], self.pit_hw + 0.5 + 0.8)[0]):
                    leg += r0 * (sgn * 0.5)
                    pushed += 0.5
                    moved = True
            if not moved:
                break
        ybar = 0.5 * (le[1] + re[1])
        top = ybar + 8.4
        for leg, yb in ((leg_l, le[1]), (leg_r, re[1])):
            h = top - yb
            gantry.add_box(np.array([leg[0], yb + 0.5 * h, leg[2]]), 0.9, h, 0.9, yaw0, color=(0.24, 0.26, 0.30, 1))
        span = float(np.hypot(leg_r[0] - leg_l[0], leg_r[2] - leg_l[2]))
        bc = 0.5 * (leg_l + leg_r)
        gantry.add_box(np.array([bc[0], ybar + 7.6, bc[2]]), span + 1.2, 1.5, 1.6, yaw0, color=(0.18, 0.20, 0.24, 1))
        mid = 0.5 * (le + re)
        for p_i in range(-2, 3):
            lc = mid + r0 * (p_i * 1.45)
            slights.add_box(np.array([lc[0], ybar + 6.45, lc[2]]), 0.72, 0.95, 0.38, yaw0, color=(0.95, 0.12, 0.10, 1))
        stats_g.update({
            "setback_m": setback,
            "leg_inner_face_left_m": round(float(np.hypot(*(leg_l - le)[[0, 2]])) - 0.45, 3),
            "leg_inner_face_right_m": round(float(np.hypot(*(leg_r - re)[[0, 2]])) - 0.45, 3),
            "pushed_out_of_pit_m": pushed,
        })
        self.stats["gantry"] = stats_g

    # =========================================================================
    # Kerbs, track-limit lines, aprons
    # =========================================================================
    def _kerb_buf(self, col: tuple[float, float, float]) -> MeshBuf:
        key = tuple(round(float(c), 4) for c in col[:3])
        hit = self._kerb_map.get(key)  # type: ignore[arg-type]
        if hit is not None:
            return hit
        ka, kb = (tuple(float(c) for c in self.prof[k][:3]) for k in ("kerb_a", "kerb_b"))
        if max(abs(a - b) for a, b in zip(key, ka)) < 2e-3:
            buf = self.B("Permanent_Track_Kerbs_A", "KerbA")
        elif max(abs(a - b) for a, b in zip(key, kb)) < 2e-3:
            buf = self.B("Permanent_Track_Kerbs_B", "KerbB")
        else:
            letter = chr(ord("C") + sum(1 for k in self.bufs if k.startswith("Permanent_Track_Kerbs_") and k[-1] not in "AB"))
            mat = self.need_mat(f"Kerb{letter}", color=key, normal=self.textures["concrete_norm"], rough=0.67)
            buf = self.B(f"Permanent_Track_Kerbs_{letter}", mat)
        self._kerb_map[key] = buf  # type: ignore[index]
        return buf

    def _kerb_run(self, run: np.ndarray, sd: float, prm: dict[str, Any]) -> None:
        T, lap = self.track, self.lap
        pattern = prm.get("pattern", "alternating")
        if pattern == "none" or len(run) < 2:
            return
        cols = [_hex_lin(c) for c in (prm.get("colors") or [])]
        if not cols:
            cols = [_hex_lin(self.prof["kerb_a"]), _hex_lin(self.prof["kerb_b"])]
        if pattern == "solid":
            seq = cols[:1]
        elif pattern == "triple":
            seq = cols[:3] if len(cols) >= 3 else (cols + [cols[0]] * 3)[:3]
        else:
            seq = cols
        w = float(prm.get("width_m", 0.95))
        blk = max(0.3, float(prm.get("block_m", 2.0)))
        profile = prm.get("profile", "flat")
        edge = T.left_edge if sd < 0 else T.right_edge
        dseg = np.hypot(*np.diff(lap.xz[run], axis=0).T)
        srel = np.concatenate([[0.0], np.cumsum(dseg)])
        cuts = [srel, np.arange(blk, srel[-1], blk)]
        if profile == "rumble":
            cuts.append(np.arange(0.5, srel[-1], 0.5))
        sv = np.unique(np.round(np.concatenate(cuts), 6))
        k = np.clip(np.searchsorted(srel, sv, side="right") - 1, 0, len(run) - 2)
        f = np.clip((sv - srel[k]) / np.maximum(dseg[k], 1e-6), 0.0, 1.0)[:, None]
        a_i, b_i = run[k], run[k + 1]
        E = edge[a_i] * (1 - f) + edge[b_i] * f
        O = T.right_vec[a_i] * (1 - f) + T.right_vec[b_i] * f
        O = O / np.maximum(1e-9, np.linalg.norm(O, axis=1))[:, None] * sd
        N = T.normal[a_i] * (1 - f) + T.normal[b_i] * f
        N = N / np.maximum(1e-9, np.linalg.norm(N, axis=1))[:, None]
        if profile == "sausage":
            prof_pts = [(0.0, 0.015), (0.5 * w, 0.14), (w, 0.03)]
        else:
            prof_pts = [(0.0, 0.015), (w, 0.075)]
        drain = self.B("Permanent_Track_Drainage", "DrainChannel")
        for q in range(len(sv) - 1):
            smid = 0.5 * (sv[q] + sv[q + 1])
            buf = self._kerb_buf(seq[int(smid // blk) % len(seq)])
            bump = 0.025 if (profile == "rumble" and int(smid // 0.5) % 2) else 0.0
            for (u0, h0), (u1, h1) in zip(prof_pts[:-1], prof_pts[1:]):
                h1b = h1 + bump if u1 == w else h1
                p00 = E[q] + O[q] * u0 + N[q] * h0
                p01 = E[q + 1] + O[q + 1] * u0 + N[q + 1] * h0
                p10 = E[q] + O[q] * u1 + N[q] * h1b
                p11 = E[q + 1] + O[q + 1] * u1 + N[q + 1] * h1b
                _quad_up(buf, p00, p10, p11, p01)
            hw_end = prof_pts[-1][1]
            w0 = E[q] + O[q] * w + N[q] * hw_end
            w1 = E[q + 1] + O[q + 1] * w + N[q + 1] * hw_end
            d0 = E[q] + O[q] * (w + 0.30) + N[q] * 0.005
            d1 = E[q + 1] + O[q + 1] * (w + 0.30) + N[q + 1] * 0.005
            _quad_up(drain, w0, d0, d1, w1)
        self._kerbed[sd][run] = True

    def _kerbs(self) -> None:
        T, lap = self.track, self.lap
        kc = self.ov.get("kerbs") or {}
        kd: dict[str, Any] = {"pattern": "alternating", "colors": [], "width_m": 0.95, "block_m": 2.0, "profile": "flat"}
        kd.update(kc.get("default") or {})
        curv = np.asarray(T.curvature, dtype=np.float64)
        covered = {-1.0: np.zeros(self.n, dtype=bool), 1.0: np.zeros(self.n, dtype=bool)}
        jobs: list[tuple[np.ndarray, float, dict[str, Any]]] = []
        for sp in kc.get("spans") or []:
            r = lap.range(sp, "kerbs.spans")
            if r is None:
                continue
            m = lap.range_mask(*r)
            if not m.any():
                continue
            prm = dict(kd)
            prm.update({k: v for k, v in sp.items() if k in kd})
            turn = 1.0 if float(np.mean(curv[m])) > 0 else -1.0
            for sd in _sides(sp.get("side", "both"), turn):
                covered[sd] |= m
                for run in _cyclic_runs(m):
                    jobs.append((run, sd, prm))
        if kc.get("auto", True):
            thr = float(kc.get("auto_min_curvature", 0.0085))
            for run in _cyclic_runs(np.abs(curv) > thr):
                if len(run) < 3:
                    continue
                turn = 1.0 if float(np.mean(curv[run])) > 0 else -1.0
                for sd in (turn, -turn):
                    openm = T.open_right if sd > 0 else T.open_left
                    ok = ~np.asarray(openm, dtype=bool)[run] & ~covered[sd][run]
                    for a, b in _contiguous_spans(ok, min_len=2):
                        jobs.append((run[a: b + 1], sd, kd))
        for run, sd, prm in jobs:
            self._kerb_run(run, sd, prm)
        tl = kc.get("track_limit_line")
        if tl and tl.get("spans"):
            self._limit_line_spans(tl)
        elif tl:
            col = _hex_lin(tl.get("color", "#F2F2F2"))
            w = float(tl.get("width_m", 0.18))
            buf = self.B("Permanent_Track_LimitLines", self.need_mat("LimitLine", color=col, rough=0.58))
            for sd in (-1.0, 1.0):
                edge = T.left_edge if sd < 0 else T.right_edge
                for run in _cyclic_runs(~self._kerbed[sd]):
                    if len(run) < 2:
                        continue
                    p_in = edge[run] + T.normal[run] * 0.018
                    p_out = p_in + T.right_vec[run] * (sd * w)
                    srun = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(lap.xz[run], axis=0).T))])
                    closed = len(run) == self.n
                    if sd > 0:
                        buf.add_ribbon(p_in, p_out, srun, v_scale=0.25, closed=closed)
                    else:
                        buf.add_ribbon(p_out, p_in, srun, v_scale=0.25, closed=closed)
        self.stats["kerb_runs"] = len(jobs)

    def _limit_line_spans(self, tl: dict[str, Any]) -> None:
        """kerbs.track_limit_line.spans: painted lines only on the declared ranges (FIA 2026 corner-exit blue
        lines, yellow lines). On kerbed stations the line sits beside the kerb (offset_m, default 1.0 m) instead of
        replacing it. Each colour is its own Permanent_Track_LimitLines* mesh (road-class in QA)."""
        T, lap = self.track, self.lap
        dcol = tl.get("color", "#F2F2F2")
        dw = float(tl.get("width_m", 0.18))
        bufs: dict[str, MeshBuf] = {}
        n_sp = 0
        for sp in tl["spans"]:
            r = lap.range(sp, "kerbs.track_limit_line.spans")
            if r is None:
                continue
            m = lap.range_mask(*r)
            hexc = str(sp.get("color", dcol)).upper()
            if hexc not in bufs:
                k = len(bufs)
                name = "Permanent_Track_LimitLines" if k == 0 else f"Permanent_Track_LimitLines_{chr(ord('B') + k - 1)}"
                bufs[hexc] = self.B(name, self.need_mat("LimitLine" if k == 0 else f"LimitLine{chr(ord('B') + k - 1)}",
                                                        color=_hex_lin(hexc), rough=0.58))
            buf = bufs[hexc]
            w = float(sp.get("width_m", dw))
            for sd in _sides(sp.get("side", "both")):
                edge = T.left_edge if sd < 0 else T.right_edge
                for run in _cyclic_runs(m):
                    if len(run) < 2:
                        continue
                    if sp.get("offset_m") is not None:
                        off = np.full(len(run), float(sp["offset_m"]))
                    else:
                        off = np.where(self._kerbed[sd][run], 1.0, 0.0)
                    p_in = edge[run] + T.right_vec[run] * (sd * off)[:, None] + T.normal[run] * 0.018
                    p_out = p_in + T.right_vec[run] * (sd * w)
                    srun = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(lap.xz[run], axis=0).T))])
                    closed = len(run) == self.n
                    if sd > 0:
                        buf.add_ribbon(p_in, p_out, srun, v_scale=0.25, closed=closed)
                    else:
                        buf.add_ribbon(p_out, p_in, srun, v_scale=0.25, closed=closed)
                    n_sp += 1
        self.stats["limit_line_spans"] = n_sp

    def _aprons(self) -> None:
        T = self.track
        ap = self.ov.get("aprons") or {}
        street = bool(self.prof.get("street"))
        widths = {-1.0: float(ap.get("left_m", 4.2 if street else 7.5)), 1.0: float(ap.get("right_m", 4.2 if street else 7.5))}
        self.apron_w = widths
        buf = self.B("Permanent_Track_Aprons", "Apron")
        lap = self.lap
        clipped = {}
        for side in (-1.0, 1.0):
            edge = T.left_edge if side < 0 else T.right_edge
            w = np.full(self.n, widths[side])
            # On deck stations the slab only reaches 0.6 m past the asphalt (bake-ground DECK_SHOULDER_M): a full
            # apron would float over the lower road.
            w[self.deck_mask] = np.minimum(w[self.deck_mask], 0.6)
            # Never lay the apron over drivable asphalt (inside of a hairpin, another branch) or over the pit lane
            # beside the track (z-fighting with Permanent_Track_PitLane): keep the largest clear fraction.
            exy = np.asarray(edge, dtype=np.float64)[:, [0, 2]]
            rv = lap.rv * side
            good = np.ones(self.n, dtype=bool)
            keep = np.full(self.n, 0.08)
            for fr in (0.15, 0.3, 0.5, 0.7, 0.85, 1.0):
                q = exy + rv * (w * fr)[:, None]
                ok = lap.clear(q, 0.02)
                if len(self.pit_P) >= 2:
                    ok &= ~self.in_pit(q, self.pit_hw + 0.1)
                good &= ok
                keep = np.where(good, fr, keep)
            narrow = keep < 1.0
            w = np.where(narrow, np.maximum(0.05, w * keep), w)
            clipped["left" if side < 0 else "right"] = int(narrow.sum())
            outer = edge + T.right_vec * (side * w)[:, None] - np.array([0, 0.03, 0])
            if side > 0:
                buf.add_ribbon(edge - np.array([0, 0.02, 0]), outer, self.s, v_scale=0.1, closed=True)
            else:
                buf.add_ribbon(outer, edge - np.array([0, 0.02, 0]), self.s, v_scale=0.1, closed=True)
        self.stats["apron_clipped_stations"] = clipped

    # =========================================================================
    # Barriers, Tecpro, tyre walls, catch fences, sponsors
    # =========================================================================
    def _barriers(self) -> None:
        T, lap, n, s = self.track, self.lap, self.n, self.s
        bc = self.ov.get("barriers") or {}
        street = bool(self.prof.get("street"))
        codes = {"concrete": 0, "armco": 1, "tecpro": 2, "tyre": 3}
        dflt = codes.get(str(bc.get("default_type", "concrete")), 0)
        h_def = float(bc.get("height_m", 1.05))
        rule = bc.get("catch_fence") or ("street" if street else "corners")
        cfg: dict[float, dict[str, np.ndarray]] = {}
        for sd, key in ((-1.0, "offset_left_m"), (1.0, "offset_right_m")):
            cfg[sd] = {
                "off": np.full(n, float(bc.get(key, 3.6 if street else 7.0))), "typ": np.full(n, dflt, dtype=np.int8),
                "h": np.full(n, h_def), "fence": np.full(n, -1, dtype=np.int8), "forced": np.zeros(n, dtype=bool),
                "gap": np.zeros(n, dtype=bool),
            }
        tapers: list[tuple[float, np.ndarray, float]] = []
        for seg in bc.get("segments") or []:
            r = lap.range(seg, "barriers.segments")
            if r is None:
                continue
            m = lap.range_mask(*r)
            for sd in _sides(seg.get("side", "both")):
                c = cfg[sd]
                c["forced"] |= m
                if "type" in seg:
                    c["typ"][m] = codes.get(seg["type"], dflt)
                if "offset_m" in seg:
                    if "offset_to_m" in seg:
                        # offset ramps linearly from offset_m at 'from' to offset_to_m at 'to'
                        frac = ((s[m] - r[0]) % lap.lap) / max(1e-6, (r[1] - r[0]) % lap.lap)
                        c["off"][m] = float(seg["offset_m"]) + (float(seg["offset_to_m"]) - float(seg["offset_m"])) * np.clip(frac, 0.0, 1.0)
                    else:
                        c["off"][m] = float(seg["offset_m"])
                if "height_m" in seg:
                    c["h"][m] = float(seg["height_m"])
                if "fence" in seg:
                    c["fence"][m] = 1 if seg["fence"] else 0
                if float(seg.get("taper_m", 0.0) or 0.0) > 0.0:
                    tapers.append((sd, m.copy(), float(seg["taper_m"])))
        # barriers.segments[].taper_m: at each end of a tapered segment the offset changes linearly over taper_m
        # (inside the segment) instead of jumping between two consecutive stations.
        for sd, m, tap in tapers:
            off = cfg[sd]["off"]
            ds_m = max(0.5, lap.lap / n)
            k = max(1, int(round(tap / ds_m)))
            for run in _cyclic_runs(m):
                if len(run) < 2:
                    continue
                for ends, outside in ((run[: k], (run[0] - 1) % n), (run[::-1][: k], (run[-1] + 1) % n)):
                    v_out = float(off[outside])
                    v_in = float(off[ends[-1]]) if len(ends) == k else float(off[ends[0]])
                    for q, st in enumerate(ends):
                        off[st] = v_out + (v_in - v_out) * (q + 1) / (len(ends) + 1)
        for g in bc.get("gaps") or []:
            r = lap.range(g, "barriers.gaps")
            if r is None:
                continue
            m = lap.range_mask(*r)
            for sd in _sides(g.get("side", "both")):
                cfg[sd]["gap"] |= m

        # Declared escape openings (barrier line enters the area; same probes as track.py and the QA)
        esc_open = {sd: np.zeros(n, dtype=bool) for sd in (-1.0, 1.0)}
        for _, poly, _, side in self.esc:
            for sd in _sides(side):
                edge = (lap.le if sd < 0 else lap.re)[:, [0, 2]]
                p2 = edge + lap.rv * (2.0 * sd)
                p24 = edge + lap.rv * (2.4 * sd)
                esc_open[sd] |= shapely.contains_xy(poly.buffer(2.0), p2[:, 0], p2[:, 1]) | shapely.contains_xy(poly, p24[:, 0], p24[:, 1])
        # Pit merges: the track's pit openings near the pit entry/exit on the pit side. Overture side-street
        # openings elsewhere are closed (street circuits block them with barriers and gates).
        pit_open = {sd: np.zeros(n, dtype=bool) for sd in (-1.0, 1.0)}
        if len(self.pit_P) >= 2:
            _, ends = lap.tree.query(self.pit_P[[0, -1]][:, [0, 2]])
            near = (lap.ds(s, s[ends[0]]) <= 100.0) | (lap.ds(s, s[ends[1]]) <= 100.0)
            psd = self.pit_side
            pit_open[psd] = np.asarray(T.open_right if psd > 0 else T.open_left, dtype=bool) & near
        structural = self.shell_mask | self.deck_parapet

        armco = self.B("Temporary_Track_Barriers_Armco", "Armco")
        conc = self.B("Temporary_Track_Barriers_Concrete", "ConcreteBarrier")
        tecpro = self.B("Temporary_Track_Tecpro", "Tecpro")
        fence_buf = self.B("Temporary_Track_CatchFences", "CatchFence")
        sponsor = self.B("Temporary_Track_Sponsors", "SponsorBoard")
        tyre_buf: MeshBuf | None = None
        curv = np.asarray(T.curvature, dtype=np.float64)
        cov: dict[str, Any] = {}
        self.barrier_open = {}
        # Barrier quads may not cross the pit lane (a segment offset jump or a run-off barrier beside a pit entry
        # joins two valid samples across it): the pit corridor as the QA sees it (pit hw + 0.5 m).
        pit_poly = None
        if len(self.pit_P) >= 2:
            pit_poly = sgeom.LineString(self.pit_P[:, [0, 2]]).buffer(self.pit_hw + 0.5)
            shapely.prepare(pit_poly)
        self.barrier_off = {}
        n_pit_cut = 0
        for sd in (-1.0, 1.0):
            c = cfg[sd]
            self.barrier_off[sd] = c["off"].copy()
            # pit merges open the barrier unless a barriers.segments entry forces one there (e.g. a wall along the
            # outside of a pit-exit merge lane); in_pit below still drops forced samples inside the pit lane itself
            declared = esc_open[sd] | (pit_open[sd] & ~c["forced"]) | c["gap"] | (structural & ~c["forced"])
            self.barrier_open[sd] = declared
            edge = T.left_edge if sd < 0 else T.right_edge
            Bp = np.asarray(edge, dtype=np.float64) + np.asarray(T.right_vec, dtype=np.float64) * (sd * c["off"])[:, None]
            bxz = Bp[:, [0, 2]]
            r_clear = lap.clear(bxz, 0.85)
            r_esc = self.in_escape(bxz, 0.5)
            r_pit = self.in_pit(bxz, self.pit_hw + 1.2)
            active = ~declared & r_clear & ~r_esc & ~r_pit
            self.stats.setdefault("_barrier_reasons", {})["left" if sd < 0 else "right"] = {
                "declared": declared, "esc_open": esc_open[sd], "pit_open": pit_open[sd], "gap": c["gap"],
                "structural": structural & ~c["forced"], "not_clear": ~r_clear, "escape": r_esc, "in_pit": r_pit}
            mids = 0.5 * (bxz + np.roll(bxz, -1, axis=0))
            mid_ok = lap.clear(mids, 0.65) & ~self.in_escape(mids, 0.5)
            if pit_poly is not None:
                # footprint of the barrier body between the two samples (face - 0.1 m .. face + 0.3 m)
                rxz = lap.rv * sd
                q0, q1 = bxz - rxz * 0.1, np.roll(bxz, -1, axis=0) - np.roll(rxz, -1, axis=0) * 0.1
                q2, q3 = np.roll(bxz, -1, axis=0) + np.roll(rxz, -1, axis=0) * 0.3, bxz + rxz * 0.3
                quads = shapely.polygons(np.stack([q0, q1, q2, q3, q0], axis=1))
                cut = shapely.intersects(pit_poly, quads)
                n_pit_cut += int((cut & mid_ok & active & np.roll(active, -1)).sum())
                mid_ok &= ~cut
            covered = np.zeros(n, dtype=bool)
            for run in _cyclic_runs(active):
                for a, b in _run_pairs(run, n):
                    if not mid_ok[a]:
                        continue
                    p0, p1 = Bp[a], Bp[b]
                    mid = 0.5 * (p0 + p1)
                    r_out = np.asarray(T.right_vec[a], dtype=np.float64) * sd
                    t = int(c["typ"][a])
                    h = float(c["h"][a])
                    s0 = float(s[a])
                    s1 = s0 + float(np.hypot(p1[0] - p0[0], p1[2] - p0[2]))
                    primary = armco if t in (1, 3) else conc
                    legacy_tecpro = (curv[a] * sd < -0.011) and not c["forced"][a] and t in (0, 1)
                    plain_wall = True
                    if t == 2 or legacy_tecpro:
                        if bool(lap.clear((mid - r_out * 0.6)[[0, 2]], 0.5)[0]):
                            _add_extruded_wall(tecpro, p0 - r_out * 0.6, p1 - r_out * 0.6, 0.0, h + 0.03, 0.85, r_out, 0.25, s0, s1)
                            plain_wall = False
                        else:
                            _add_extruded_wall(primary, p0, p1, 0.0, h, 0.48, r_out, 0.25, s0, s1)
                    elif t == 3:
                        if bool(lap.clear((mid - r_out * 0.95)[[0, 2]], 0.5)[0]):
                            if tyre_buf is None:
                                tyre_buf = self.B("Temporary_Track_TyreWalls", self.need_mat("TyreWall", color=(0.05, 0.05, 0.055), rough=0.92))
                            _add_extruded_wall(tyre_buf, p0 - r_out * 0.95, p1 - r_out * 0.95, 0.0, min(h, 1.0), 0.9, r_out, 0.5, s0, s1)
                            plain_wall = False
                        _add_extruded_wall(armco, p0, p1, 0.0, h, 0.48, r_out, 0.25, s0, s1)
                    else:
                        _add_extruded_wall(primary, p0, p1, 0.0, h, 0.48, r_out, 0.25, s0, s1)
                    covered[a] = True
                    fv = int(c["fence"][a])
                    want_fence = (fv == 1) if fv >= 0 else (rule == "street" or (rule == "corners" and abs(curv[a]) > 0.006))
                    if want_fence:
                        f0 = p0 + r_out * 0.35 + np.array([0, h - 0.03, 0])
                        f1 = p1 + r_out * 0.35 + np.array([0, h - 0.03, 0])
                        ft0 = f0 + np.array([0, 2.45, 0]) - r_out * 0.22
                        ft1 = f1 + np.array([0, 2.45, 0]) - r_out * 0.22
                        u0, u1 = s0 * 0.22, s1 * 0.22
                        u0, u1 = u0 - math.floor(u0), u1 - math.floor(u0)   # small per-panel UVs (half-float safe)
                        fence_buf.add_quad(f0, f1, ft1, ft0, (u0, 0), (u1, 0), (u1, 1), (u0, 1))
                    if plain_wall and t in (0, 1) and (a % 20) < 12:
                        k_h = h / 1.05
                        sp0 = p0 - r_out * 0.04 + np.array([0, 0.14 * k_h, 0])
                        sp1 = p1 - r_out * 0.04 + np.array([0, 0.14 * k_h, 0])
                        up = np.array([0, 0.84 * k_h, 0])
                        u0, u1 = s0 * 0.07, s1 * 0.07
                        u0, u1 = u0 - math.floor(u0), u1 - math.floor(u0)
                        if sd > 0:
                            sponsor.add_quad(sp0, sp1, sp1 + up, sp0 + up, (u0, 1), (u1, 1), (u1, 0), (u0, 0))
                        else:
                            sponsor.add_quad(sp1, sp0, sp0 + up, sp1 + up, (u1, 1), (u0, 1), (u0, 0), (u1, 0))
            name = "left" if sd < 0 else "right"
            denom = int((~declared).sum())
            cov[f"coverage_{name}"] = round(float((covered & ~declared).sum()) / max(1, denom), 4)
            cov[f"openings_{name}"] = int(declared.sum())
            # Why each stretch has no barrier (first matching reason per station, majority per run), so an
            # unexplained gap in QA can be traced to its cause: declared openings first, then the build tests.
            why = np.full(n, "", dtype=object)
            pit_cut_mask = np.zeros(n, dtype=bool)
            if pit_poly is not None:
                pit_cut_mask = cut & ~covered
            for label, m in (("escape_opening", esc_open[sd]), ("pit_merge", pit_open[sd] & ~c["forced"]),
                             ("segments_gap", c["gap"]), ("structural", structural & ~c["forced"]),
                             ("on_other_asphalt", ~r_clear), ("in_escape_lane", r_esc), ("in_pit_lane", r_pit),
                             ("crosses_pit_lane", pit_cut_mask), ("span_not_clear", ~mid_ok)):
                why[(why == "") & m & ~covered] = label
            why[(why == "") & ~covered] = "other"
            gaps = []
            for run in _cyclic_runs(~covered):
                if len(run) < 3:
                    continue
                labels, counts = np.unique(why[run].astype(str), return_counts=True)
                gaps.append({"from_s": round(float(s[run[0]]), 1), "to_s": round(float(s[run[-1]]), 1),
                             "stations": int(len(run)), "reason": str(labels[int(np.argmax(counts))])})
            cov[f"gaps_{name}"] = sorted(gaps, key=lambda g: -g["stations"])[:40]
        cov["pit_crossing_quads_dropped"] = n_pit_cut
        self.stats["barriers"] = cov

    # =========================================================================
    # Terrain grid (bench, explicit tunnel cut) and water bodies
    # =========================================================================
    def _water_bodies(self, venue_box: sgeom.Polygon) -> list[dict[str, Any]]:
        T, cid = self.track, self.cid
        wc = self.ov.get("water") or {}
        keep_pools = bool(wc.get("keep_pools", False))
        datum = wc.get("datum_m")
        raw: list[tuple[sgeom.Polygon, str]] = []
        path = DATA_DIR / cid / "water.parquet"
        if path.is_file():
            t_w = pq.read_table(path)
            cols = [c for c in ("subtype", "class", "geometry") if c in t_w.column_names]
            for row in t_w.select(cols).to_pylist():
                tag = f"{str(row.get('subtype') or '').lower()} {str(row.get('class') or '').lower()}"
                if "swimming_pool" in tag and not keep_pools:
                    continue
                g = wkb.loads(row["geometry"])
                for p in _polys_of(g):
                    lx, lz = T.frame.lonlat_to_xz(np.asarray([c[0] for c in p.exterior.coords]), np.asarray([c[1] for c in p.exterior.coords]))
                    holes = []
                    for ring in p.interiors:
                        hx, hz = T.frame.lonlat_to_xz(np.asarray([c[0] for c in ring.coords]), np.asarray([c[1] for c in ring.coords]))
                        holes.append(list(zip(hx, hz)))
                    sp = sgeom.Polygon(list(zip(lx, lz)), holes)
                    if not sp.is_valid:
                        sp = sp.buffer(0)
                    if sp.is_empty:
                        continue
                    for cp in _polys_of(sp.intersection(venue_box)):
                        if cp.area >= 120.0:
                            raw.append((cp, tag))
        if not raw:
            return []
        # water.min_area_m2: smaller connected bodies are not modelled (perched ponds far from the track)
        min_area = max(120.0, float(wc.get("min_area_m2", 120.0) or 120.0))
        comps = [c for c in _polys_of(shapely.union_all([p for p, _ in raw])) if c.area >= min_area]
        comps.sort(key=lambda c: (-round(c.area, 1), round(c.centroid.x, 2), round(c.centroid.y, 2)))
        rtree = shapely.STRtree([p for p, _ in raw])
        per_body = []
        for pb in wc.get("per_body") or []:
            try:
                px, pz = T.frame.lonlat_to_xz(float(pb["ll"][0]), float(pb["ll"][1]))
                per_body.append((sgeom.Point(float(px), float(pz)), pb))
            except Exception as e:  # noqa: BLE001
                self.warn(f"water.per_body {pb!r}: {e}")
        bodies = []
        for comp in comps:
            members = [raw[int(i)] for i in rtree.query(comp, predicate="intersects")]
            is_ocean = comp.area > 120000.0 or any(k in tag for _, tag in members for k in ("ocean", "sea", "bay", "strait"))
            level: float | None = None
            sea = False
            src = "shore_p10"
            drop = False
            shore = None
            for pt, pb in per_body:
                if comp.buffer(5.0).contains(pt):
                    sea = bool(pb.get("sea", False))
                    drop = bool(pb.get("drop", False))
                    if pb.get("shore_rise_m") is not None:
                        shore = (float(pb["shore_rise_m"]), float(pb.get("shore_band_m", 60.0)))
                    if pb.get("level_m") is not None:
                        level, src = float(pb["level_m"]), "per_body"
                    break
            if drop:
                # water.per_body[].drop: no surface and no seabed clamp for this body
                self.stats.setdefault("water_dropped", 0)
                self.stats["water_dropped"] += 1
                continue
            if level is None and is_ocean and datum is not None:
                level, src, sea = float(datum), "datum", True
            if level is None:
                ring = comp.exterior
                k = max(16, int(ring.length / 4.0))
                pts = np.array([ring.interpolate(d).coords[0] for d in np.linspace(0.0, ring.length, k, endpoint=False)])
                level = float(np.percentile(self.elev.sample(pts[:, 0], pts[:, 1]), 10)) - 0.15
            # Never cover the asphalt: remove the road corridor where the road is not clearly above the water.
            low = self.lap.road_top < level + 0.3
            if low.any():
                x0, z0, x1, z1 = comp.bounds
                near = (self.lap.xz[:, 0] > x0 - 60) & (self.lap.xz[:, 0] < x1 + 60) & (self.lap.xz[:, 1] > z0 - 60) & (self.lap.xz[:, 1] < z1 + 60)
                corr = self.corridor(low & near, 1.0) if (low & near).any() else None
                if corr is not None and corr.intersects(comp):
                    comp = comp.difference(corr)
            parts = [p for p in _polys_of(comp) if p.area >= 1.0]
            if parts:
                bodies.append({"polys": parts, "level": float(level), "sea": sea, "source": src, "shore": shore})
        return bodies

    def _terrain_and_water(self) -> None:
        T, lap = self.track, self.lap
        min_x, max_x = float(T.center[:, 0].min()) - 420.0, float(T.center[:, 0].max()) + 420.0
        min_z, max_z = float(T.center[:, 2].min()) - 420.0, float(T.center[:, 2].max()) + 420.0
        self.min_x, self.max_x, self.min_z, self.max_z = min_x, max_x, min_z, max_z
        gn = 210
        gx = np.linspace(min_x, max_x, gn)
        gz = np.linspace(min_z, max_z, gn)
        XX, ZZ = np.meshgrid(gx, gz)
        Y = self.elev.sample(XX.ravel(), ZZ.ravel()).astype(np.float64)

        # Water: one level per connected body; seabed 2.2 m below it
        bodies = self._water_bodies(sgeom.box(min_x, min_z, max_x, max_z))
        self.water_bodies = bodies
        wpolys = []
        wc = self.ov.get("water") or {}
        shore_clamp = bool(wc.get("shore_clamp", True))
        cd = 1.4143 * max((max_x - min_x) / (gn - 1), (max_z - min_z) / (gn - 1))   # grid cell diagonal
        Xr, Zr = XX.ravel(), ZZ.ravel()
        in_water = np.zeros(len(Y), dtype=bool)
        raise_to = np.full(len(Y), -np.inf)
        n_rim = n_out = 0
        for b in bodies:
            lv = b["level"]
            for p in b["polys"]:
                inside = shapely.contains_xy(p, Xr, Zr)
                in_water |= inside
                if inside.any():
                    if shore_clamp:
                        # Seabed only one grid cell in from the shore; the rim vertices sit just under the surface,
                        # so shoreline triangles do not dive below the water outside the outline.
                        core = p.buffer(-cd)
                        deep = inside & shapely.contains_xy(core, Xr, Zr) if not core.is_empty else np.zeros_like(inside)
                        rim = inside & ~deep
                        Y[deep] = np.minimum(Y[deep], lv - 2.2)
                        Y[rim] = np.minimum(Y[rim], lv - 0.35)
                        n_rim += int(rim.sum())
                    else:
                        Y[inside] = np.minimum(Y[inside], lv - 2.2)
                if shore_clamp:
                    near = shapely.contains_xy(p.buffer(cd), Xr, Zr) & ~inside
                    raise_to[near] = np.maximum(raise_to[near], lv + 0.05)
                if b.get("shore") is not None:
                    # water.per_body[].shore_rise_m: land rises from the level to level + rise over shore_band_m
                    rise, band = b["shore"]
                    bb = shapely.contains_xy(p.buffer(band), Xr, Zr) & ~inside
                    if bb.any():
                        dd = shapely.distance(p, shapely.points(Xr[bb], Zr[bb]))
                        t = np.clip(dd / max(1e-6, band), 0.0, 1.0)
                        w = t * t * (3.0 - 2.0 * t)
                        raise_to[bb] = np.maximum(raise_to[bb], lv + rise * w)
                wpolys.append(p)
        lift = (~in_water) & (Y < raise_to)
        n_out = int(lift.sum())
        Y[lift] = raise_to[lift]
        self.stats["water_shore"] = {"rim_vertices": n_rim, "raised_outside": n_out, "clamp": shore_clamp}
        self.water_union = shapely.union_all(wpolys) if wpolys else None

        # Bench: road surface - 0.34 m of the nearest station AND of the nearest other-branch station
        P = np.column_stack([XX.ravel(), ZZ.ravel()])
        R = lap.hw_top + 11.5 + 12.0
        K = min(96, lap.n)
        dk, jk = lap.tree.query(P, k=K, distance_upper_bound=R)
        valid = np.isfinite(dk)
        jk = np.where(valid, jk, 0)
        rows = np.arange(len(P))
        j0, d0 = jk[:, 0], dk[:, 0]
        far = valid & (lap.ds(lap.s[jk], lap.s[j0][:, None]) > 70.0)
        has1 = far.any(axis=1)
        first = np.argmax(far, axis=1)
        j1, d1 = jk[rows, first], dk[rows, first]
        no_bench = self.shell_mask

        def lowering(j: np.ndarray, d: np.ndarray, ok: np.ndarray) -> np.ndarray:
            hwc = lap.hw_max[j] + 11.5
            dd = np.where(ok, d, 1e9)
            w = np.where(dd < hwc, 1.0, np.clip((hwc + 12.0 - dd) / 12.0, 0.0, 1.0))
            w = np.where(ok & ~no_bench[j], w, 0.0)
            target = lap.surface_y(j, lap.lateral(P, j)) - 0.34
            return w * np.maximum(0.0, Y - target)

        Y = Y - np.maximum(lowering(j0, d0, valid[:, 0]), lowering(j1, d1, has1))

        # Every vertex of a quad that reaches the road envelope (hw + 1.5 m) gets the FULL bench, so a coarse
        # triangle can never carry hillside height from its outer vertex over the asphalt.
        cell_diag = float(math.hypot(gx[1] - gx[0], gz[1] - gz[0]))
        qc = np.column_stack([(0.5 * (XX[:-1, :-1] + XX[1:, 1:])).ravel(), (0.5 * (ZZ[:-1, :-1] + ZZ[1:, 1:])).ravel()])
        dq, jq = lap.tree.query(qc, k=min(4, lap.n))
        dq, jq = dq.reshape(len(qc), -1), jq.reshape(len(qc), -1)
        touch_q = np.any((dq - 0.5 * cell_diag < lap.hw_max[jq] + 1.5) & ~no_bench[jq], axis=1).reshape(gn - 1, gn - 1)
        force = np.zeros((gn, gn), dtype=bool)
        force[:-1, :-1] |= touch_q
        force[:-1, 1:] |= touch_q
        force[1:, :-1] |= touch_q
        force[1:, 1:] |= touch_q
        fv = np.flatnonzero(force.ravel())
        if len(fv):
            # Target: lowest road point (centre or edge) of every benching station whose asphalt a triangle at
            # this vertex can reach (within cell diagonal + half width), minus 0.34 m.
            road_low = np.minimum(lap.c[:, 1], np.minimum(lap.le[:, 1], lap.re[:, 1]))
            road_low = np.where(no_bench, np.inf, road_low)
            hits = lap.tree.query_ball_point(P[fv], r=cell_diag + lap.hw_top + 0.5)
            tgt = np.full(len(fv), np.inf)
            for q, hs in enumerate(hits):
                if hs:
                    hs = np.asarray(hs)
                    dd = np.hypot(lap.xz[hs, 0] - P[fv[q], 0], lap.xz[hs, 1] - P[fv[q], 1])
                    hs = hs[dd <= cell_diag + lap.hw_max[hs] + 0.5]
                    if len(hs):
                        tgt[q] = float(road_low[hs].min()) - 0.34
            Y[fv] = np.minimum(Y[fv], tgt)
        self.stats["terrain_forced_vertices"] = int(len(fv))

        # A cut-and-cover underpass has its own roof. Bench the terrain
        # beneath its floor too, so sloping terrain cannot fill the bore.
        if len(self.pit_P) > 3 and (~self.pit_tun).any():
            cut = any(t.get("depth_m", 0) > 0 for t in overrides.get(self.ov, "pit.tunnels", []) or [])
            pp = self.pit_P if cut else self.pit_P[~self.pit_tun]
            ptree = cKDTree(pp[:, [0, 2]])
            dp, ip = ptree.query(P)
            full_r = self.pit_hw + 6.0
            wgt = np.clip((full_r + 10.0 - dp) / 10.0, 0.0, 1.0)
            Y = Y - wgt * np.maximum(0.0, Y - (pp[ip, 1] - 0.34))
            # every vertex of a quad that reaches the pit corridor gets the full bench (coarse-cell guard)
            dq, _ = ptree.query(qc)
            tq = (dq - 0.5 * cell_diag < self.pit_hw + 1.5).reshape(gn - 1, gn - 1)
            fp_ = np.zeros((gn, gn), dtype=bool)
            fp_[:-1, :-1] |= tq
            fp_[:-1, 1:] |= tq
            fp_[1:, :-1] |= tq
            fp_[1:, 1:] |= tq
            fpv = np.flatnonzero(fp_.ravel())
            for q, hs in zip(fpv, ptree.query_ball_point(P[fpv], r=cell_diag + self.pit_hw + 0.5)):
                if hs:
                    Y[q] = min(Y[q], float(pp[hs, 1].min()) - 0.34)
        # On two-level streets the closest lap station may be on the road above.
        # Apply the venue's lower street grade before building or sampling terrain.
        grade = getattr(self.venue, "grade_terrain", None)
        if grade is not None:
            grade(P, Y)
        YY = Y.reshape(gn, gn)

        # Explicit shell tunnels only: remove quads within shell half width + 1 m (+ portal mouths)
        skip_quad = np.zeros((gn - 1, gn - 1), dtype=bool)
        cut_geoms = []
        for sp in self.shells:
            for run in _cyclic_runs(sp["mask"]):
                pts = lap.xz[run]
                if len(pts) < 2:
                    continue
                t0 = pts[0] - pts[1]
                t1 = pts[-1] - pts[-2]
                pts = np.vstack([pts[0] + t0 / max(1e-6, np.hypot(*t0)) * 12.0, pts, pts[-1] + t1 / max(1e-6, np.hypot(*t1)) * 12.0])
                cut_geoms.append(sgeom.LineString(pts).buffer(sp["hw"] + 1.0, cap_style="flat"))
        if cut_geoms:
            band = shapely.union_all(cut_geoms)
            boxes = shapely.box(XX[:-1, :-1].ravel(), ZZ[:-1, :-1].ravel(), XX[1:, 1:].ravel(), ZZ[1:, 1:].ravel())
            skip_quad = shapely.intersects(band, boxes).reshape(gn - 1, gn - 1)
        self.stats["terrain_cut_quads"] = int(skip_quad.sum())

        t_pos = np.column_stack([XX.ravel(), YY.ravel(), ZZ.ravel()]).astype(np.float32)
        t_uv = self.ortho.project_uv(t_pos)
        gi = np.arange(gn - 1, dtype=np.uint32)
        jj, ii = np.meshgrid(gi, gi, indexing="ij")
        keep_q = ~skip_quad.ravel()
        v00 = (jj * gn + ii).ravel()[keep_q]
        v10 = v00 + 1
        v01 = v00 + gn
        v11 = v01 + 1
        t_tris = np.column_stack([v00, v01, v11, v00, v11, v10]).reshape(-1, 3)
        tn = np.zeros_like(t_pos, dtype=np.float64)
        p0, p1, p2 = t_pos[t_tris[:, 0]].astype(np.float64), t_pos[t_tris[:, 1]].astype(np.float64), t_pos[t_tris[:, 2]].astype(np.float64)
        fn = np.cross(p1 - p0, p2 - p0)
        for k in range(3):
            np.add.at(tn, t_tris[:, k], fn)
        tn_len = np.linalg.norm(tn, axis=1)
        tn[tn_len < 1e-6] = np.array([0.0, 1.0, 0.0], dtype=np.float64)
        tn /= np.maximum(1e-6, np.linalg.norm(tn, axis=1))[:, None]
        self.B("Permanent_Terrain_Ground", "OrthoGround").add(t_pos, tn.astype(np.float32), t_uv, t_tris.reshape(-1))
        self.terrain = _Terrain(gx, gz, YY.astype(np.float64), self.elev)
        self.ctx.terrain_y = self.terrain

        water = self.B("Permanent_Water", "Water")
        for b in bodies:
            for p in b["polys"]:
                wpos, wuv, wtris = _triangulate_polygon_xz(p, lambda x, z, y=b["level"]: y, ortho=None)
                if len(wpos):
                    wn = np.tile(np.array([0.0, 1.0, 0.0], dtype=np.float32), (len(wpos), 1))
                    water.add(wpos, wn, wuv * 0.10, wtris.reshape(-1))
        self.stats["water_bodies"] = [{"level": round(b["level"], 3), "source": b["source"], "sea": b["sea"],
                                       "area_m2": round(sum(p.area for p in b["polys"]), 1)} for b in bodies]

    # =========================================================================
    # Corridors and the pit garage strip
    # =========================================================================
    def _corridors(self) -> None:
        clip = float(overrides.get(self.ov, "buildings.clip_corridor_m", 2.4) or 0.0)
        self.clip = clip
        open_parts = [self.corridor(~self.shell_mask, clip, any_end=True)]
        if self.pit_corr is not None:
            open_parts.append(self.pit_corr)
        open_parts += [p for _, p, pave, _ in self.esc if pave]
        open_parts = [g for g in open_parts if g is not None and not g.is_empty]
        self.corr_open = shapely.union_all(open_parts) if open_parts else None
        self.corr_tun = self.corridor(self.shell_mask, clip) if self.shell_mask.any() else None
        parts = [g for g in (self.corr_open, self.corr_tun) if g is not None]
        self.corr_all = shapely.union_all(parts) if parts else None
        if self.corr_all is not None:
            shapely.prepare(self.corr_all)
        # Stand/paddock keep-out: track corridor + pit corridor + escape areas
        block = [g for g in (self.corr_all, self.esc_union.buffer(1.5) if self.esc_union is not None else None) if g is not None]
        self.keep_out = shapely.union_all(block) if block else None
        if self.keep_out is not None:
            shapely.prepare(self.keep_out)

    def _garage_strip(self) -> None:
        """Working lane of the pit (far enough from the track, outside pit tunnels) and the garage band."""
        self.garage = None
        P = self.pit_P
        M = len(P)
        if M < 12:
            return
        gcfg = overrides.get(self.ov, "pit.garages", {}) or {}
        depth = float(gcfg.get("depth_m", 15.0))
        height = float(gcfg.get("height_m", 11.6))
        pxz = P[:, [0, 2]]
        pr = self.pit_right[:, [0, 2]]
        _, j = self.lap.tree.query(pxz)
        lat = self.lap.lateral(pxz, j)
        ok = (np.abs(lat) >= self.lap.side_hw(lat, j) + self.pit_hw + 1.0) & ~self.pit_tun
        ok &= self.lap.clear(pxz, self.pit_hw + 1.0)
        runs = _contiguous_spans(ok, min_len=2)
        if not runs:
            return
        a, b = max(runs, key=lambda r: self.pit_s[r[1]] - self.pit_s[r[0]])
        if self.pit_s[b] - self.pit_s[a] < 40.0:
            return
        side_cfg = gcfg.get("side", "away")
        if side_cfg == "left":
            g_sign = -1.0
        elif side_cfg == "right":
            g_sign = 1.0
        else:
            away = pxz[a: b + 1] - self.lap.xz[j[a: b + 1]]
            g_sign = 1.0 if float(np.median(away[:, 0] * pr[a: b + 1, 0] + away[:, 1] * pr[a: b + 1, 1])) >= 0 else -1.0
        front = self.pit_hw + 3.8
        fpts = pxz[a: b + 1] + pr[a: b + 1] * (g_sign * front)
        bpts = pxz[a: b + 1] + pr[a: b + 1] * (g_sign * (front + depth))
        strip = sgeom.Polygon(np.vstack([fpts, bpts[::-1]])).buffer(0)
        from_ids = set(str(i) for i in (gcfg.get("from_building_ids") or []))
        # Generic garage modules: off when the real pit building is declared (from_building_ids) unless
        # pit.garages.modules says otherwise; pit.garages.range limits them to a stretch of the lap.
        modules = gcfg.get("modules")
        modules = (not from_ids) if modules is None else bool(modules)
        mod_mask = None
        if gcfg.get("range") is not None:
            r = self.lap.range(gcfg["range"], "pit.garages.range")
            if r is not None:
                mod_mask = self.lap.range_mask(*r)
        self.garage = {"a": a, "b": b, "sign": g_sign, "front": front, "depth": depth, "height": height, "strip": strip,
                       "from_ids": from_ids, "modules": modules, "range_mask": mod_mask}

    # =========================================================================
    # Buildings
    # =========================================================================
    def _facade_style(self, arche: str | None, h: float, area: float, key: str) -> str:
        if arche in _PLAIN_ARCH:
            return "Industrial"
        if arche in ("pit_building", "pavilion"):
            return "Paddock"
        pal = self.prof.get("facade_palette") or _DEFAULT_PALETTE

        def pick(weights: dict[str, float]) -> str:
            items = [(k, float(v)) for k, v in weights.items() if float(v) > 0 and k in _FACADE_STYLES]
            if not items:
                return "Subtropical"
            tot = sum(v for _, v in items)
            u = _unit(self.cid, key, "facade") * tot
            acc = 0.0
            for k, v in items:
                acc += v
                if u < acc:
                    return k
            return items[-1][0]

        if pal.get("night_tower_min_m") is not None and h > float(pal["night_tower_min_m"]):
            return "NightTower"
        if pal.get("large_footprint") in _FACADE_STYLES and area > float(pal.get("large_min_m2", 4000.0)):
            return str(pal["large_footprint"])
        if pal.get("high_rise") and h > float(pal.get("high_rise_min_m", 22.0)):
            return pick(pal["high_rise"])
        return pick(pal.get("low_rise") or {"Subtropical": 1.0})

    def _facade_buf(self, style: str) -> MeshBuf:
        if style == "Industrial":
            self.need_mat("Facade_Industrial", color=(0.60, 0.61, 0.62), normal=self.textures["armco_norm"], rough=0.72, metal=0.25)
        return self.B(f"Permanent_Buildings_{style}", f"Facade_{style}")

    @staticmethod
    def _extrude(buf: MeshBuf, poly: sgeom.Polygon, base: float, roof: float, col: tuple, uv_h: float = 24.0, uv_w: float = 22.0) -> None:
        ps = poly.simplify(0.6, preserve_topology=True)
        if ps.is_empty or ps.geom_type != "Polygon":
            ps = poly
        ps = _orient(ps, 1.0)
        v_top = max(0.25, (roof - base) / uv_h)
        for ring in [ps.exterior, *ps.interiors]:
            co = list(ring.coords)
            u = 0.0
            for k in range(len(co) - 1):
                x0, z0 = co[k]
                x1, z1 = co[k + 1]
                sl = math.hypot(x1 - x0, z1 - z0)
                if sl < 0.4:
                    continue
                un = u + sl / uv_w
                buf.add_quad([x1, base, z1], [x0, base, z0], [x0, roof, z0], [x1, roof, z1], (un, 0), (u, 0), (u, v_top), (un, v_top), col)
                u = un

    def _roof_cap(self, poly: sgeom.Polygon, y: float) -> None:
        rpos, ruv, rtris = _triangulate_polygon_xz(poly, lambda x, z, yy=y: yy, ortho=self.ortho)
        if len(rpos):
            rn = np.tile(np.array([0.0, 1.0, 0.0], dtype=np.float32), (len(rpos), 1))
            self.B("Permanent_Roofs", "OrthoRoofs").add(rpos, rn, ruv, rtris.reshape(-1))

    def _ground_min(self, poly: sgeom.Polygon) -> float:
        r = np.asarray(poly.exterior.coords, dtype=np.float64)
        return float(min(np.min(self.elev.sample(r[:, 0], r[:, 1])), np.min(self.ground(r[:, 0], r[:, 1]))))

    def _over_tunnel_base(self, poly: sgeom.Polygon, clearance: float) -> float:
        lap = self.lap
        r = np.vstack([np.asarray(poly.exterior.coords, dtype=np.float64), [[poly.centroid.x, poly.centroid.y]]])
        _, j = lap.tree.query(r, k=min(8, lap.n))
        j = np.unique(j.ravel())
        j = j[self.shell_mask[j]]
        if not len(j):
            _, j0 = lap.tree.query([[poly.centroid.x, poly.centroid.y]])
            sh = np.flatnonzero(self.shell_mask)
            j = sh[np.argsort(np.hypot(*(lap.xz[sh] - lap.xz[int(j0[0])]).T))[:8]] if len(sh) else np.array([int(j0[0])])
        return float(lap.road_top[j].max()) + clearance

    def _buildings(self) -> None:
        T, lap, cid = self.track, self.lap, self.cid
        bc = self.ov.get("buildings") or {}
        over_clr = float(bc.get("over_tunnel_clearance_m", 6.0))
        max_count = int(bc.get("max_count", 1500))
        excl_ids = set(str(i) for i in (bc.get("exclude_ids") or []))
        keep_ids = set(str(i) for i in (bc.get("keep_ids") or []))
        excl_polys = [p for p in (_ll_poly(T.frame, r) for r in (bc.get("exclude_polygons_ll") or [])) if p is not None]
        h_by_id = {str(o["id"]): float(o["height_m"]) for o in (bc.get("height_overrides") or []) if "id" in o}
        h_by_pt = []
        for o in bc.get("height_overrides") or []:
            if "ll" in o:
                x, z = T.frame.lonlat_to_xz(float(o["ll"][0]), float(o["ll"][1]))
                h_by_pt.append((sgeom.Point(float(x), float(z)), float(o["height_m"])))
        arch_by_id = {str(a["id"]): a["archetype"] for a in (bc.get("archetypes") or []) if "id" in a}
        arch_by_poly = [(p, a["archetype"]) for a in (bc.get("archetypes") or []) if "polygon_ll" in a
                        for p in [_ll_poly(T.frame, a["polygon_ll"])] if p is not None]
        stands_auto = bool(self.ov.get("grandstands_auto", False))
        # grandstands[].footprint_id: that Overture footprint IS the stand (raked stand, never a building)
        fp_stand = {str(g["footprint_id"]): g for g in (self.ov.get("grandstands") or []) if g.get("footprint_id")}
        claim = getattr(self.venue, "claim_building", None)
        self.stand_footprints: list[tuple[str, sgeom.Polygon, dict[str, Any]]] = []
        self.pit_buildings: list[sgeom.Polygon] = []
        stats = {"candidates": 0, "built": 0, "pieces": 0, "clipped": 0, "over_tunnel": 0, "dropped_small": 0,
                 "lidar_heights": 0, "height_source": {}, "styles": {}, "stand_footprints": 0, "claimed": 0, "canopies": 0}

        path = DATA_DIR / cid / "building.parquet"
        if not path.is_file():
            self.stats["buildings"] = stats
            return
        t_b = pq.read_table(path)
        avail = [c for c in ("id", "height", "num_floors", "class", "subtype", "is_underground", "geometry", "min_height", "min_floor", "facade_material", "roof_shape") if c in t_b.column_names]
        rows = t_b.select(avail).to_pylist()
        parts = city.mapped_parts(path.parent, T.frame)
        stats.update(courtyards=0, stepped=0, survey_infill=0, rejected_shore=0, raised=0, duplicates=0)
        cands = []
        shells = []
        seen = set()
        for ri, row in enumerate(rows):
            if row.get("is_underground"):
                continue
            bid = str(row.get("id") or f"{cid}-{ri}")
            for pj, p in enumerate(_polys_of(wkb.loads(row["geometry"]))):
                sp = city.local_polygon(T.frame, p)
                if sp.is_empty or sp.geom_type != "Polygon" or sp.area < 18.0:
                    continue
                shells.append(sp)
                signature = (sp.normalize().wkb, city.clearance(row))
                if signature in seen and bid not in keep_ids and bid not in fp_stand:
                    stats["duplicates"] += 1
                    continue
                seen.add(signature)
                cen = sp.centroid
                dc = float(lap.tree.query([cen.x, cen.y])[0])
                kept = bid in keep_ids
                if dc > 920.0 and not kept:
                    continue
                if claim is not None and claim(self.ctx, sp, row):
                    stats["claimed"] += 1
                    continue
                if bid in excl_ids or any(ep.contains(cen) for ep in excl_polys):
                    continue
                cands.append((0 if (kept or bid in fp_stand) else 1, round(dc, 6), ri, pj, sp, row, bid))
        # Fill gaps on the surveyed hillside, never on race infrastructure or
        # in manually excluded lots. Mapped shells always win the selection.
        if bc.get("survey_infill", False):
            for i, sp in enumerate(city.missing_roofs(self.lidar, shells, self.corr_all)):
                cen = sp.centroid
                dc = float(lap.tree.query([cen.x, cen.y])[0])
                # Large yachts and movable quayside shelters are often class 6.
                # Keep the entire footprint clear of the harbour, including piers.
                if not city.on_dry_land(self.lidar, sp, self.water_union):
                    stats["rejected_shore"] += 1
                    continue
                if 45 < dc <= 920 and not any(ep.intersects(sp) for ep in excl_polys):
                    cands.append((2, round(dc, 6), len(rows)+i, 0, sp, {}, f"survey-{i}"))
        cands.sort(key=lambda c: (c[0], c[1], c[2], c[3]))
        n_keep = sum(1 for c in cands if c[0] == 0)
        selected = cands[: n_keep + max_count]
        stats["candidates"] = len(cands)
        g = self.garage
        pit_ids = set(str(i) for i in (overrides.get(self.ov, "pit.garages.from_building_ids", []) or []))
        bcfg = self.ov.get("buildings") or {}
        # buildings.min_overture_height_m (default 2.5): Overture heights from this value up to 2.5 m are kept as
        # max(2.6, h) instead of being dropped to the 10 m class default (rural sheds, pavilions).
        min_ov_h = float(bcfg.get("min_overture_height_m", 2.5))
        small_unclassed = bcfg.get("small_unclassed_m")
        # buildings.height_fallback 'median': footprints with no height/floors/LiDAR take the median of the
        # venue's known Overture heights for the same archetype (>= 3 samples) instead of the class default.
        med_by_arch: dict[str | None, float] = {}
        if bcfg.get("height_fallback", "class") == "median":
            known: dict[str | None, list[float]] = {}
            for _, _, _, _, sp_k, row_k, bid_k in selected:
                try:
                    hv = float(row_k.get("height")) if row_k.get("height") is not None else None
                except (TypeError, ValueError):
                    hv = None
                if hv is None or not (2.5 <= hv <= 320.0):
                    continue
                cls_k = str(row_k.get("class") or "").lower()
                a_k = arch_by_id.get(bid_k) or _ARCH_BY_CLASS.get(cls_k) or _ARCH_BY_SUBTYPE.get(str(row_k.get("subtype") or "").lower())
                known.setdefault(a_k, []).append(hv)
            med_by_arch = {a: float(np.median(v)) for a, v in known.items() if len(v) >= 3}
        for priority, dc, ri, pj, sp, row, bid in selected:
            key = f"{bid}:{pj}"
            cls = str(row.get("class") or "").lower()
            arche = arch_by_id.get(bid)
            if arche is None:
                cen = sp.centroid
                arche = next((a for p, a in arch_by_poly if p.contains(cen)), None)
            if arche is None:
                arche = _ARCH_BY_CLASS.get(cls) or _ARCH_BY_SUBTYPE.get(str(row.get("subtype") or "").lower())
            if bid in pit_ids and arche not in ("grandstand", "canopy"):
                arche = "pit_building"   # declared pit building, wherever the generic garage band lies
            elif g is not None and arche not in ("grandstand", "canopy") and sp.intersects(g["strip"]):
                ov_a = sp.intersection(g["strip"]).area
                if cls in ("garage", "garages", "pit", "paddock") or bid in g["from_ids"] or \
                        (not cls and sp.area >= 2000.0 and ov_a >= 0.25 * sp.area):
                    arche = "pit_building"

            # Clip to the track/pit/escape corridor; pieces over explicit tunnel spans are lifted.
            pieces: list[tuple[sgeom.Polygon, float | None]] = []
            if self.corr_all is not None and self.corr_all.intersects(sp):
                stats["clipped"] += 1
                rest = sp.difference(self.corr_all)
                for q in _polys_of(rest):
                    if q.area >= 18.0 and (priority == 0 or city.usable_fragment(q, sp.area)):
                        pieces.append((q, None))
                    else:
                        stats["dropped_small"] += 1
                if self.corr_tun is not None and self.corr_tun.intersects(sp):
                    over = sp.intersection(self.corr_tun)
                    if self.corr_open is not None:
                        over = over.difference(self.corr_open)
                    for q in _polys_of(over):
                        if q.area >= 18.0:
                            pieces.append((q, self._over_tunnel_base(q, over_clr)))
                        else:
                            stats["dropped_small"] += 1
            else:
                pieces.append((sp, None))
            if not pieces:
                continue

            if bid in fp_stand or (arche == "grandstand" and stands_auto):
                for q, ob in pieces:
                    if ob is None:
                        self.stand_footprints.append((key, q, fp_stand.get(bid) or {}))
                        stats["stand_footprints"] += 1
                continue

            # Surveyed roof elevations take precedence over estimated heights, after manual edits.
            base0 = self._ground_min(sp) - 0.5
            h, src = None, None
            for pt, hv in h_by_pt:
                if sp.contains(pt):
                    h, src = hv, "override"
                    break
            if h is None and bid in h_by_id:
                h, src = h_by_id[bid], "override"
            if h is None and row.get("height") is not None:
                try:
                    hv = float(row["height"])
                    if 2.5 <= hv <= 320.0:
                        h, src = hv, "overture"
                    elif min_ov_h <= hv < 2.5:
                        h, src = max(2.6, hv), "overture_low"
                except (TypeError, ValueError):
                    pass
            if h is None and row.get("num_floors") is not None:
                try:
                    nf = float(row["num_floors"])
                    if 1 <= nf <= 85:
                        h, src = nf * 3.2, "floors"
                except (TypeError, ValueError):
                    pass
            if src != "override" and self.lidar is not None:
                roof_abs = city.measured_roof(self.lidar, sp)
                if roof_abs is not None:
                    hc = (roof_abs - self.elev.base_offset_m) - base0
                    if 3.2 <= hc <= 165.0:
                        h, src = float(hc), "lidar"
                        stats["lidar_heights"] += 1
            if priority == 2 and src != "lidar":
                continue
            if h is None and med_by_arch.get(arche) is not None:
                h = med_by_arch[arche] * (1.0 + 0.10 * (2.0 * _unit(cid, key, "h") - 1.0))
                src = "venue_median"
            if h is None and small_unclassed is not None and not cls and arche is None and sp.area < 400.0 \
                    and not self.prof.get("street"):
                h = float(small_unclassed) * (1.0 + 0.10 * (2.0 * _unit(cid, key, "h") - 1.0))
                src = "small_unclassed"
            if h is None:
                h = _ARCH_HEIGHT.get(arche, 10.0) * (1.0 + 0.15 * (2.0 * _unit(cid, key, "h") - 1.0))
                src = "class_default"
            stats["height_source"][src] = stats["height_source"].get(src, 0) + 1
            stats["survey_infill"] += int(priority == 2)
            stats["courtyards"] += len(sp.interiors)
            raised = city.clearance(row)
            if raised:
                stats["raised"] += 1
                if h <= raised:
                    h = raised + 3.2
            steps = parts.get(bid, ()) if arche not in ("canopy", "pit_building") and src != "override" else ()
            if steps:
                stats["stepped"] += 1
            tint = 0.86 + 0.20 * _unit(cid, key, "tint")
            col = (min(1.0, tint * (0.96 + 0.08 * _unit(cid, key, "r"))), min(1.0, tint),
                   min(1.0, tint * (0.95 + 0.08 * _unit(cid, key, "b"))), 1.0)
            for shell, over_base in pieces:
                for region, lo, hi in city.volumes(shell, steps, raised, h):
                    for q in _polys_of(region):
                        if q.area < 4:
                            continue
                        base = (base0 + lo + .5 if lo else self._ground_min(q) - .5)
                        if over_base is not None:
                            base = max(base, over_base)
                            stats["over_tunnel"] += 1
                        roof = max(base0 + hi, base + 1.5)
                        style = self._facade_style(arche, hi, q.area, key)
                        if row.get("facade_material") == "glass" and style not in ("Industrial", "Paddock", "NightTower"):
                            style = "Tower"
                        fbuf = self._facade_buf(style)
                        if arche == "canopy":
                            self._canopy(fbuf, q, base, roof, col)
                            stats["canopies"] += 1
                        else:
                            self._extrude(fbuf, q, base, roof, col)
                            self._roof_cap(q, roof)
                            if not steps and src != "lidar" and q.area > 350.0 and (roof - base) > 10.0:
                                pc = q.centroid if q.contains(q.centroid) else q.representative_point()
                                bx, bz = min(8.0, math.sqrt(q.area) * 0.22), min(6.0, math.sqrt(q.area) * 0.18)
                                if q.contains(sgeom.box(pc.x - 0.5 * bx, pc.y - 0.5 * bz, pc.x + 0.5 * bx, pc.y + 0.5 * bz)):
                                    self.B("Permanent_Roofs", "OrthoRoofs").add_box(np.array([pc.x, roof + 1.1, pc.y]), bx, 2.2, bz,
                                                                                   color=(0.72, 0.73, 0.75, 1))
                        self.kept_buildings.append(q)
                        if arche == "pit_building":
                            self.pit_buildings.append(q)
                        stats["pieces"] += 1
                        stats["styles"][style] = stats["styles"].get(style, 0) + 1
            stats["built"] += 1
        self.occupied.extend(self.kept_buildings)
        self.stats["buildings"] = stats

    def _canopy(self, fbuf: MeshBuf, q: sgeom.Polygon, base: float, roof: float, col: tuple) -> None:
        """Roof/carport footprints: thin slab on posts (no full-height walls)."""
        slab = 0.35
        self._extrude(fbuf, q, roof - slab, roof, col)
        self._roof_cap(q, roof)
        self._roof_cap(q, roof - slab)
        ring = np.asarray(q.simplify(1.5, preserve_topology=True).exterior.coords, dtype=np.float64)[:-1]
        if len(ring) > 8:
            ring = ring[np.linspace(0, len(ring) - 1, 8).astype(int)]
        cen = np.array([q.centroid.x, q.centroid.y])
        for x, z in ring:
            d = cen - np.array([x, z])
            d = d / max(1e-6, float(np.hypot(*d)))
            px, pz = x + d[0] * 0.6, z + d[1] * 0.6
            gy = float(self.ground(px, pz)[0]) - 0.3
            hh = (roof - slab) - gy
            if hh > 0.5:
                fbuf.add_box(np.array([px, gy + 0.5 * hh, pz]), 0.3, hh, 0.3, 0.0, color=col)

    # =========================================================================
    # Venue module (venues/<cid>.py)
    # =========================================================================
    def _venue_build(self) -> None:
        if self.venue is None:
            return
        self.ctx.state.setdefault("in_escape_zone", lambda px, pz: bool(self.in_escape(np.array([[px, pz]]), 1.5)[0]))
        self.venue.build(self.ctx)

    # =========================================================================
    # Pit complex: garages along the working lane, awning, race control
    # =========================================================================
    def _pit_complex(self) -> None:
        paddock = self.B("Temporary_Paddock_Complex", "Facade_Paddock")
        gs_struct = self.B("Temporary_Grandstands", "Concrete")
        P = self.pit_P
        stats = {"garage_modules": 0, "skipped_track": 0, "skipped_building": 0, "race_control": None}
        bld_union = shapely.union_all(self.kept_buildings) if self.kept_buildings else None
        if bld_union is not None:
            shapely.prepare(bld_union)
        g = self.garage
        if g is not None and not g.get("modules", True):
            stats["garage_modules_disabled"] = "pit.garages.from_building_ids" if g.get("from_ids") else "pit.garages.modules"
        if g is not None and g.get("modules", True):
            a, b, sgn, front, depth, height = g["a"], g["b"], g["sign"], g["front"], g["depth"], g["height"]
            ps = self.pit_s
            pxz = P[:, [0, 2]]
            edges = [a]
            for k in range(a + 1, b + 1):
                if ps[k] - ps[edges[-1]] >= 12.0 or k == b:
                    edges.append(k)
            for k0, k1 in zip(edges[:-1], edges[1:]):
                d = pxz[k1] - pxz[k0]
                ln = float(np.hypot(*d))
                if ln < 2.0:
                    continue
                u = d / ln
                r = np.array([-u[1], u[0]])
                mid = 0.5 * (pxz[k0] + pxz[k1])
                c = mid + r * (sgn * (front + 0.5 * depth))
                yaw = math.atan2(u[0], u[1])
                L = ln + 0.2
                fp = sgeom.Polygon([c + u * L / 2 + r * depth / 2, c - u * L / 2 + r * depth / 2, c - u * L / 2 - r * depth / 2, c + u * L / 2 - r * depth / 2])
                if g.get("range_mask") is not None and not bool(g["range_mask"][int(self.lap.tree.query(c)[1])]):
                    stats.setdefault("skipped_range", 0)
                    stats["skipped_range"] += 1
                    continue
                if self.corr_all is not None and self.corr_all.intersects(fp):
                    stats["skipped_track"] += 1
                    continue
                if bld_union is not None and bld_union.intersects(fp):
                    stats["skipped_building"] += 1
                    continue
                py = float(0.5 * (P[k0, 1] + P[k1, 1]))
                gy = float(min(py, float(self.ground(c[0], c[1])[0]))) - 0.3
                top = py + height
                paddock.add_box(np.array([c[0], 0.5 * (gy + top), c[1]]), depth, top - gy, L, yaw, uv_scale=0.05, color=(0.94, 0.95, 0.96, 1))
                a0, a1 = self.pit_hw + 1.6, front + 0.5
                ac = mid + r * (sgn * 0.5 * (a0 + a1))
                gs_struct.add_box(np.array([ac[0], py + 4.8, ac[1]]), a1 - a0, 0.45, L, yaw, color=(0.24, 0.26, 0.30, 1))
                self.occupied.append(fp)
                stats["garage_modules"] += 1

        # Race control tower: override ll, else the pit midpoint (legacy 48 % sample, 18 m to the garage side)
        rc = overrides.get(self.ov, "pit.race_control", None) or {}
        h = float(rc.get("height_m", 19.0)) if isinstance(rc, dict) else 19.0
        pos = None
        if isinstance(rc, dict) and rc.get("enabled", True) is False:
            stats["race_control"] = "disabled"
        elif isinstance(rc, dict) and rc.get("ll"):
            x, z = self.track.frame.lonlat_to_xz(float(rc["ll"][0]), float(rc["ll"][1]))
            pos, push = np.array([float(x), float(z)]), None
        elif len(P) >= 12:
            k = int(len(P) * 0.48)
            sgn = g["sign"] if g is not None else (-self.pit_side)
            push = self.pit_right[k, [0, 2]] * sgn
            pos = P[k, [0, 2]] + push * 18.0
        if pos is not None:
            yaw = 0.0
            if len(P) >= 2:
                _, kk = self.pit_tree.query(pos)
                fw = self.pit_fwd[int(kk)] if hasattr(self, "pit_fwd") else np.array([0.0, 0.0, 1.0])
                yaw = math.atan2(fw[0], fw[2])
            if push is None:
                _, ji = self.lap.tree.query(pos)
                push = pos - self.lap.xz[int(ji)]
                push = push / max(1e-6, float(np.hypot(*push)))
            for _ in range(25):
                fp = sgeom.Point(pos[0], pos[1]).buffer(8.6)
                if self.keep_out is None or not self.keep_out.intersects(fp):
                    break
                pos = pos + push * 3.0
            gy = float(self.ground(pos[0], pos[1])[0]) - 0.3
            paddock.add_box(np.array([pos[0], gy + 0.5 * h, pos[1]]), 10.0, h, 14.0, yaw, uv_scale=0.06, color=(0.88, 0.90, 0.94, 1))
            self.occupied.append(sgeom.Point(pos[0], pos[1]).buffer(8.6))
            stats["race_control"] = [round(float(pos[0]), 2), round(float(pos[1]), 2)]
        self.stats["pit_complex"] = stats

    # =========================================================================
    # Grandstands
    # =========================================================================
    def _stand(self, F: np.ndarray, w: np.ndarray, L: float, tiers: int, gy: float, roof: bool) -> sgeom.Polygon:
        """Stepped stand: front-row centre F (xz), away direction w (unit xz), length L, tiers, ground gy.
        Spectator quads (a, b, c, d): a->b along the stand, d - a up and away from the track."""
        gs_struct = self.B("Temporary_Grandstands", "Concrete")
        gs_specs = self.B("Temporary_Spectators", "Spectators")
        d = np.array([w[1], -w[0]])
        yaw = math.atan2(d[0], d[1])
        w3 = np.array([w[0], 0.0, w[1]])
        d3 = np.array([d[0], 0.0, d[1]])
        for k in range(tiers):
            tc2 = F + w * (k * 2.1)
            ty = gy + 1.4 + k * 1.45
            # Each tier box reaches down to the lowest terrain under it (rear tiers over falling ground no longer
            # float); the seating rake itself stays referenced to gy.
            cq = np.array([tc2 + w * sw + d * sl for sw in (-1.1, 1.1) for sl in (-0.5 * L, 0.0, 0.5 * L)])
            bot = min(gy, float(np.min(self.ground(cq[:, 0], cq[:, 1])))) - 0.3
            hh = ty - bot
            gs_struct.add_box(np.array([tc2[0], ty - 0.5 * hh, tc2[1]]), 2.2, hh, L, yaw, color=(0.52, 0.54, 0.58, 1))
            tc = np.array([tc2[0], ty, tc2[1]])
            a0 = tc - d3 * (L * 0.48) - w3 * 0.9
            a1 = tc + d3 * (L * 0.48) - w3 * 0.9
            b1 = tc + d3 * (L * 0.48) + w3 * 0.9 + np.array([0, 1.38, 0])
            b0 = tc - d3 * (L * 0.48) + w3 * 0.9 + np.array([0, 1.38, 0])
            gs_specs.add_quad(a0, a1, b1, b0, (0, 0), (L / 14.0, 0), (L / 14.0, 0.22), (0, 0.22))
        top_tier = gy + 1.4 + (tiers - 1) * 1.45
        depth = (tiers - 1) * 2.1 + 2.2
        if roof:
            ry = top_tier + 4.2
            rc = F + w * (0.5 * depth - 1.1)
            gs_struct.add_box(np.array([rc[0], ry, rc[1]]), depth + 2.0, 0.45, L + 1.0, yaw, color=(0.90, 0.91, 0.93, 1))
            for col_u in (-0.42, 0.0, 0.42):
                cc = F + w * ((tiers - 1) * 2.1 + 1.0) + d * (L * col_u)
                cg = float(self.ground(cc[0], cc[1])[0])
                gs_struct.add_cylinder(np.array([cc[0], cg, cc[1]]), np.array([cc[0], ry, cc[1]]), 0.28, 0.24, 6, color=(0.45, 0.48, 0.52, 1))
        c0 = F - w * 1.1
        c1 = F + w * (depth - 1.1)
        fp = sgeom.Polygon([c0 - d * L / 2, c0 + d * L / 2, c1 + d * L / 2, c1 - d * L / 2])
        self.occupied.append(fp)
        self._stand_count += 1
        return fp

    def _grandstands(self) -> None:
        T, lap = self.track, self.lap
        self._stand_count = 0
        stats = {"override_modules": 0, "footprint_stands": 0, "legacy_stands": 0, "skipped": 0}
        bc = self.ov.get("barriers") or {}
        street = bool(self.prof.get("street"))
        off = {-1.0: float(bc.get("offset_left_m", 3.6 if street else 7.0)), 1.0: float(bc.get("offset_right_m", 3.6 if street else 7.0))}

        def free(fp: sgeom.Polygon) -> bool:
            if self.keep_out is not None and self.keep_out.intersects(fp.buffer(1.2)):
                return False
            sh = fp.buffer(-1.0)
            return self.water_union is None or sh.is_empty or not self.water_union.intersects(sh)

        # 1. Explicit stands along track ranges (footprint_id stands are built in section 2 from their footprint)
        for st in self.ov.get("grandstands") or []:
            if st.get("footprint_id"):
                continue
            r = lap.range(st, "grandstands")
            if r is None:
                continue
            m = lap.range_mask(*r)
            sd = 1.0 if st.get("side", "left") == "right" else -1.0
            setback = float(st.get("setback_m", off[sd] + 2.5))
            tiers = int(st.get("tiers", 6))
            roof = bool(st.get("roof", True))
            for run in _cyclic_runs(m):
                for c0 in range(0, len(run) - 1, 5):
                    chunk = run[c0: min(len(run), c0 + 6)]
                    if len(chunk) < 2:
                        continue
                    edge = (lap.le if sd < 0 else lap.re)[chunk][:, [0, 2]]
                    w = lap.rv[chunk].mean(axis=0) * sd
                    w = w / max(1e-6, float(np.hypot(*w)))
                    F = edge.mean(axis=0) + w * (setback + 1.1)
                    L = float(np.hypot(*(edge[-1] - edge[0]))) + 0.4
                    d = np.array([w[1], -w[0]])
                    depth = (tiers - 1) * 2.1 + 2.2
                    c1 = F - w * 1.1
                    if st.get("base", "track") == "front":
                        # stand set back on rising ground: base it on the ground under its own front edge
                        fe = np.array([c1 + d * (t * L) for t in (-0.5, -0.25, 0.0, 0.25, 0.5)])
                        gy = float(np.min(self.ground(fe[:, 0], fe[:, 1])))
                    else:
                        gy = float(min(np.min(self.ground(edge[:, 0], edge[:, 1])), float(self.ground(F[0], F[1])[0])))
                    probe = sgeom.Polygon([c1 - d * L / 2, c1 + d * L / 2, c1 + w * depth + d * L / 2, c1 + w * depth - d * L / 2])
                    if not free(probe):
                        stats["skipped"] += 1
                        continue
                    self._stand(F, w, L, tiers, gy, roof)
                    stats["override_modules"] += 1

        # 2. Overture grandstand footprints (grandstands_auto) and footprint_id stands
        for key, q, cfg in getattr(self, "stand_footprints", []):
            mrr = q.minimum_rotated_rectangle
            if mrr.geom_type != "Polygon":
                continue
            co = np.asarray(mrr.exterior.coords, dtype=np.float64)[:4]
            e0, e1 = co[1] - co[0], co[2] - co[1]
            if np.hypot(*e0) >= np.hypot(*e1):
                u, L, depth = e0 / max(1e-6, np.hypot(*e0)), float(np.hypot(*e0)), float(np.hypot(*e1))
            else:
                u, L, depth = e1 / max(1e-6, np.hypot(*e1)), float(np.hypot(*e1)), float(np.hypot(*e0))
            cen = co.mean(axis=0)
            w = np.array([-u[1], u[0]])
            _, ji = lap.tree.query(cen)
            if float(np.dot(cen - lap.xz[int(ji)], w)) < 0:
                w = -w
            r = np.asarray(q.exterior.coords, dtype=np.float64)
            gy = float(np.min(self.ground(r[:, 0], r[:, 1])))
            # (u offset, length, front offset along w from cen, depth) per module. A long footprint whose depth
            # varies (a deep central bay) is sliced into ~20 m chunks, each raked to its own depth.
            mods = [(0.0, L, -0.5 * depth, depth)]
            if L > 60.0:
                nc = int(math.ceil(L / 20.0))
                chunks = []
                for jc in range(nc):
                    u0, u1 = -0.5 * L + jc * L / nc, -0.5 * L + (jc + 1) * L / nc
                    box = sgeom.Polygon([cen + u * u0 - w * depth, cen + u * u1 - w * depth, cen + u * u1 + w * depth, cen + u * u0 + w * depth])
                    piece = q.intersection(box)
                    if piece.is_empty or piece.area < 20.0:
                        continue
                    pc = np.vstack([np.asarray(pp.exterior.coords) for pp in _polys_of(piece)])
                    pw = (pc - cen) @ w
                    chunks.append((0.5 * (u0 + u1), u1 - u0, float(pw.min()), float(pw.max() - pw.min())))
                if chunks and max(c[3] for c in chunks) - min(c[3] for c in chunks) > 4.0:
                    mods = chunks
            for uc, Lm, f0, dep_m in mods:
                tiers = int(cfg["tiers"]) if cfg.get("tiers") else int(np.clip(round(dep_m / 2.1), 2, 14))
                roof = bool(cfg["roof"]) if "roof" in cfg else dep_m >= 8.0
                F = cen + u * uc + w * (f0 + 1.1)
                # The footprint's bounding rectangle may reach back into the track/pit corridor (clipped, odd-shaped
                # footprints): drop front tiers and shorten the stand until it and its roof overhang are clear.
                Ls = max(4.0, Lm - 0.4) if len(mods) == 1 else max(4.0, Lm)
                d2 = np.array([w[1], -w[0]])
                placed = False
                for shrink in range(0, 12):
                    t_k = tiers - (shrink + 1) // 2
                    L_k = Ls * (1.0 - 0.07 * (shrink // 2))
                    F_k = F + w * (2.1 * (tiers - t_k))
                    if t_k < 2 or L_k < 4.0:
                        break
                    dep = (t_k - 1) * 2.1 + 2.2
                    c0, c1 = F_k - w * 1.1, F_k + w * (dep - 1.1)
                    fp = sgeom.Polygon([c0 - d2 * L_k / 2, c0 + d2 * L_k / 2, c1 + d2 * L_k / 2, c1 - d2 * L_k / 2])
                    if free(fp):
                        self._stand(F_k, w, L_k, t_k, gy, roof)
                        stats["footprint_stands"] += 1
                        placed = True
                        break
                if not placed:
                    stats["skipped"] += 1

        # 3. LEGACY evenly spaced stands (only while grandstands_legacy is declared)
        gl = self.ov.get("grandstands_legacy")
        if gl is not None and self.ov.get("grandstands_auto", False):
            count = int(gl.get("count", 14))
            dist_extra = float(gl.get("offset_m", 17.5))
            gl_len = float(gl.get("length_m", 46.0))
            occ = shapely.union_all(self.occupied) if self.occupied else None
            for gi_s in np.linspace(0, self.n - 1, count, dtype=int):
                if T.in_tunnel[gi_s]:
                    continue
                for side in (-1.0, 1.0):
                    if (side < 0 and T.open_left[gi_s]) or (side > 0 and T.open_right[gi_s]):
                        continue
                    hw = T.half_width_l[gi_s] if side < 0 else T.half_width_r[gi_s]
                    pos_g = T.center[gi_s] + T.right_vec[gi_s] * (side * (hw + dist_extra))
                    if bool(self.in_escape(pos_g[[0, 2]], 1.5)[0]):
                        continue
                    if float(lap.tree.query(pos_g[[0, 2]])[0]) < hw + 7.5:
                        continue
                    if len(self.pit_P) > 3 and float(np.min(np.hypot(self.pit_P[:, 0] - pos_g[0], self.pit_P[:, 2] - pos_g[2]))) < 14.0:
                        continue
                    gy = float(self.elev.sample(np.array([pos_g[0]]), np.array([pos_g[2]]))[0])
                    if abs(gy - T.center[gi_s, 1]) > 8.0:
                        continue
                    t_dir = T.tangent[gi_s, [0, 2]]
                    r_dir = T.right_vec[gi_s, [0, 2]] * side
                    probes = np.asarray([pos_g[[0, 2]] + t_dir * al + r_dir * dp for al in (-0.55 * gl_len, -0.28 * gl_len, 0.0, 0.28 * gl_len, 0.55 * gl_len)
                                         for dp in (-3.5, -1.0, 4.5, 11.5)])
                    d_gs, i_gs = lap.tree.query(probes)
                    if np.any(d_gs < lap.hw_max[i_gs] + 3.2):
                        continue
                    if self.in_escape(probes, 1.5).any():
                        continue
                    w = r_dir / max(1e-6, float(np.hypot(*r_dir)))
                    d = np.array([w[1], -w[0]])
                    fp = sgeom.Polygon([pos_g[[0, 2]] - w * 1.2 - d * gl_len / 2, pos_g[[0, 2]] - w * 1.2 + d * gl_len / 2,
                                        pos_g[[0, 2]] + w * 11.0 + d * gl_len / 2, pos_g[[0, 2]] + w * 11.0 - d * gl_len / 2])
                    if (occ is not None and occ.intersects(fp)) or (self.keep_out is not None and self.keep_out.intersects(fp)):
                        stats["skipped"] += 1
                        continue
                    self._stand(pos_g[[0, 2]], w, gl_len, 5, gy, True)
                    occ = fp if occ is None else occ.union(fp)
                    stats["legacy_stands"] += 1
                    break
        if self._stand_count == 0:
            self.warn("no grandstands built (bake-cinema.py needs Temporary_Spectators)")
        self.stats["grandstands"] = stats

    # =========================================================================
    # Overhead structures: overpasses, pedestrian bridges, legacy fake bridges
    # =========================================================================
    def _overpass_entries(self) -> list[dict[str, Any]]:
        T, lap = self.track, self.lap
        ent = getattr(T, "overpasses", None)
        out = []
        if ent is not None:
            for o in ent:
                if o.get("confirmed") is False or o.get("source") not in (None, "override"):
                    continue
                out.append(dict(o))
            return out
        for k, ot in enumerate(overrides.get(self.ov, "bridges.over_track", []) or []):
            anchor = ot["at"] if "at" in ot else {"ll": ot["ll"]}
            s_m = lap.s_of(anchor, "bridges.over_track")
            if s_m is None:
                continue
            kind = ot["kind"]
            clr, depth, width = _OVERHEAD_DEFAULTS.get(kind, (5.5, 1.4, 10.0))
            yaw = ot.get("yaw", "track")
            out.append({"s": s_m, "kind": kind, "clearance_m": float(ot.get("clearance_m", clr)), "deck_depth_m": float(ot.get("deck_depth_m", depth)),
                        "width_m": float(ot.get("width_m", width)), "span_m": ot.get("span_m"),
                        "span_left_m": ot.get("span_left_m"), "span_right_m": ot.get("span_right_m"),
                        "crossfall_pct": ot.get("crossfall_pct"),
                        "yaw_deg": None if yaw == "track" else float(yaw), "label": ot.get("label") or f"{kind} {k + 1}"})
        return out

    @staticmethod
    def _tilt_tail(buf: MeshBuf, v0: int, pivot: np.ndarray, axis: np.ndarray, ang: float, lift: float = 0.0) -> None:
        """Rotate every vertex added to buf after the first v0 about the line (pivot, axis) by ang, then lift."""
        axis = axis / max(1e-9, float(np.linalg.norm(axis)))
        c, s_ = math.cos(ang), math.sin(ang)
        K = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
        R = np.eye(3) + s_ * K + (1 - c) * (K @ K)
        seen = 0
        for k in range(len(buf.pos)):
            nv = len(buf.pos[k])
            if seen + nv > v0:
                a = max(0, v0 - seen)
                pts = buf.pos[k][a:].astype(np.float64) - pivot
                buf.pos[k][a:] = (pts @ R.T + pivot + np.array([0.0, lift, 0.0])).astype(np.float32)
                buf.norm[k][a:] = (buf.norm[k][a:].astype(np.float64) @ R.T).astype(np.float32)
            seen += nv

    def _overhead(self) -> None:
        lap = self.lap
        bc = self.ov.get("barriers") or {}
        street = bool(self.prof.get("street"))
        off = {-1.0: float(bc.get("offset_left_m", 3.6 if street else 7.0)), 1.0: float(bc.get("offset_right_m", 3.6 if street else 7.0))}
        ped = self.B("Temporary_PedestrianBridges", "Steel")
        built = []
        for o in self._overpass_entries():
            kind = str(o.get("kind", "road"))
            clr_d, depth_d, width_d = _OVERHEAD_DEFAULTS.get(kind, (5.5, 1.4, 10.0))
            clr = float(o.get("clearance_m") or clr_d)
            depth = float(o.get("deck_depth_m") or depth_d)
            width = float(o.get("width_m") or width_d)
            fr = self.frame_at(float(o["s"]))
            rv2 = fr["rv"][[0, 2]] / max(1e-9, float(np.hypot(fr["rv"][0], fr["rv"][2])))
            yd = o.get("yaw_deg")
            if yd is None or o.get("yaw") == "track":
                ax = rv2
            else:
                ax = np.array([math.cos(math.radians(float(yd))), math.sin(math.radians(float(yd)))])
                if float(np.dot(ax, rv2)) < 0:
                    ax = -ax
            cosang = max(0.25, abs(float(np.dot(ax, rv2))))
            half = {}
            boff = getattr(self, "barrier_off", None)
            for sd in (-1.0, 1.0):
                hw = fr["hw_r"] if sd > 0 else fr["hw_l"]
                # piers stand behind THIS station's barrier line (per-segment offsets), not the global offset
                o_sd = float(boff[sd][fr["i"]]) if boff is not None else off[sd]
                half[sd] = (hw + o_sd + 1.5) / cosang
                if o.get("span_m"):
                    half[sd] = max(half[sd], 0.5 * float(o["span_m"]))
                own = o.get("span_right_m" if sd > 0 else "span_left_m")
                if own:
                    half[sd] = float(own)   # asymmetric deck: explicit half span on this side
            c2 = fr["c"][[0, 2]]
            # Road height under the deck footprint (+-width/2 along the track)
            i_lo = np.flatnonzero(lap.range_mask(float(o["s"]) - 0.5 * width - 2.0, float(o["s"]) + 0.5 * width + 2.0))
            road_y = float(lap.road_top[i_lo].max()) if len(i_lo) else float(fr["c"][1])
            under = road_y + clr
            along = np.array([ax[1], -ax[0]])
            yaw_box = math.atan2(along[0], along[1])  # MeshBuf.add_box local +Z along the track, +X across
            # Piers must stand clear of every track branch and the pit lane (skewed decks next to corners): walk
            # each one outward until it is.
            for sd in (-1.0, 1.0):
                for _ in range(40):
                    pp = c2 + ax * (sd * half[sd])
                    if bool(lap.clear_all(pp[None, :], 1.2)[0]) and not bool(self.in_pit(pp, self.pit_hw + 1.2)[0]):
                        break
                    half[sd] += 1.0
            pL = c2 - ax * half[-1.0]
            pR = c2 + ax * half[1.0]
            span = float(np.hypot(*(pR - pL)))
            mid = 0.5 * (pL + pR)
            xfall = math.atan(float(o.get("crossfall_pct") or 0.0) / 100.0)
            v_deck0 = sum(len(a) for a in self.B("Permanent_Overpasses", "Concrete").pos)
            if kind in _PED_KINDS:
                # EXACTLY three boxes (deck with soffit = 24 vertices, left pier, right pier = 20 each): Film/Season/bake.py
                # moves each 64-vertex group rigidly and dresses block[:24] (the deck)
                ped.add_box(np.array([mid[0], under + 0.5 * depth, mid[1]]), span + 1.4, depth, max(0.5, width), yaw_box, color=(0.86, 0.88, 0.90, 1),
                            bottom=True)
                for pp in (pL, pR):
                    gyp = float(self.ground(pp[0], pp[1])[0]) - 0.3
                    hh = max(0.2, under - gyp)
                    ped.add_box(np.array([pp[0], gyp + 0.5 * hh, pp[1]]), 1.6, hh, min(3.2, max(0.5, width)), yaw_box, color=(0.38, 0.40, 0.44, 1))
            else:
                buf = self.B("Permanent_Overpasses", "Concrete")
                ext = 12.0
                full = span + 2 * ext
                if kind == "monorail":
                    buf.add_box(np.array([mid[0], under + 0.5 * depth, mid[1]]), full, depth, max(0.8, min(width, 1.4)), yaw_box, color=(0.80, 0.81, 0.82, 1),
                                bottom=True)
                else:
                    slab = min(0.45, 0.35 * depth)
                    buf.add_box(np.array([mid[0], under + depth - 0.5 * slab, mid[1]]), full, slab, width, yaw_box, color=(0.80, 0.80, 0.79, 1),
                                bottom=True)
                    gd = depth - slab
                    if gd > 0.05:
                        ng = max(2, int(width // 3.5))
                        for gk in range(ng):
                            off_a = (gk + 0.5) / ng - 0.5
                            gc = mid + along * (off_a * (width - 1.0))
                            buf.add_box(np.array([gc[0], under + 0.5 * gd, gc[1]]), full, gd, 0.6, yaw_box, color=(0.74, 0.74, 0.73, 1),
                                        bottom=True)
                    if kind in ("road", "rail", "grandstand_wing", "hotel"):
                        ph = 1.1 if kind != "hotel" else 0.0
                        if ph > 0:
                            for sgn in (-1.0, 1.0):
                                pc = mid + along * (sgn * (0.5 * width - 0.15))
                                buf.add_box(np.array([pc[0], under + depth + 0.5 * ph, pc[1]]), full, ph, 0.3, yaw_box, color=(0.82, 0.82, 0.80, 1))
                if abs(xfall) > 1e-4 and kind in ("road", "rail"):
                    # Crossfall: tilt the deck (slab, girders, parapets) about its long axis, keeping the lowest
                    # underside point at the declared clearance.
                    self._tilt_tail(buf, v_deck0, np.array([mid[0], under, mid[1]]), np.array([ax[0], 0.0, ax[1]]), xfall,
                                    lift=0.5 * width * abs(math.sin(xfall)))
                # Piers outside the barriers, abutments at the approach ends
                for pp in (pL, pR):
                    gyp = float(self.ground(pp[0], pp[1])[0]) - 0.3
                    hh = max(0.2, under - gyp)
                    for sgn in ((-1.0, 1.0) if width > 6.0 and kind != "monorail" else (0.0,)):
                        pc = pp + along * (sgn * (0.5 * width - 1.2))
                        buf.add_box(np.array([pc[0], gyp + 0.5 * hh, pc[1]]), 1.4, hh, 1.4 if sgn else 1.8, yaw_box, color=(0.76, 0.76, 0.75, 1))
                for end in (-1.0, 1.0):
                    ep = mid + ax * (end * (0.5 * full - 0.8))
                    # no abutment on another branch of the track or in the pit lane
                    if not bool(lap.clear_all(ep[None, :], 1.0)[0]) or bool(self.in_pit(ep, self.pit_hw + 1.0)[0]):
                        continue
                    gye = float(self.ground(ep[0], ep[1])[0]) - 0.3
                    hh = max(0.2, under + depth - gye)
                    if hh < 40.0 and kind != "monorail":
                        buf.add_box(np.array([ep[0], gye + 0.5 * hh, ep[1]]), 1.6, hh, width, yaw_box, color=(0.78, 0.78, 0.77, 1))
            built.append({"kind": kind, "s": round(float(o["s"]), 2), "clearance_m": round(under - road_y, 3), "span_m": round(span, 2),
                          "half_left_m": round(half[-1.0], 2), "half_right_m": round(half[1.0], 2)})

        # LEGACY generic footbridges at lap fractions (only while bridges.fake_fractions is declared)
        fake = overrides.get(self.ov, "bridges.fake_fractions", None)
        if fake:
            T, n = self.track, self.n
            for b_frac in fake:
                bi = int(n * float(b_frac)) % n
                if T.in_tunnel[bi]:
                    continue
                c_b = T.center[bi]
                r_b = T.right_vec[bi]
                bw = float(T.half_width_l[bi] + T.half_width_r[bi]) + 10.5
                yaw_b = math.atan2(T.tangent[bi, 0], T.tangent[bi, 2])
                ped.add_box(c_b + np.array([0, 8.1, 0]), bw + 1.4, 2.2, 3.6, yaw_b, color=(0.86, 0.88, 0.90, 1))
                ped.add_box(c_b - r_b * (bw * 0.5) + np.array([0, 4.2, 0]), 1.6, 8.4, 3.2, yaw_b, color=(0.38, 0.40, 0.44, 1))
                ped.add_box(c_b + r_b * (bw * 0.5) + np.array([0, 4.2, 0]), 1.6, 8.4, 3.2, yaw_b, color=(0.38, 0.40, 0.44, 1))
                built.append({"kind": "legacy_footbridge", "s": round(float(self.s[bi]), 2), "clearance_m": 7.0})
        self.stats["overhead"] = built

    def _track_decks(self) -> None:
        """Deck spans (track on a bridge): underside slab, fascias, parapets, abutments, piers clear of the lower road."""
        if not self.decks:
            return
        T, lap = self.track, self.lap
        buf = self.B("Permanent_TrackDecks", "Concrete")
        dep = 1.2
        for dk in self.decks:
            runs = _cyclic_runs(dk["mask"])
            if not runs:
                continue
            run = max(runs, key=len)
            if len(run) < 2:
                continue
            le, re = lap.le[run], lap.re[run]
            rv = np.asarray(T.right_vec, dtype=np.float64)[run]
            sv = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(lap.xz[run], axis=0).T))])
            lo = le - rv * 0.6 - np.array([0, 0.05, 0])
            ro = re + rv * 0.6 - np.array([0, 0.05, 0])
            dn = np.array([0, dep, 0])
            buf.add_ribbon(lo - dn, ro - dn, sv, v_scale=0.1, force_up=True)       # underside (double-sided material)
            for E, sgn in ((lo, -1.0), (ro, 1.0)):
                for k in range(len(run) - 1):
                    buf.add_quad(E[k] - dn, E[k + 1] - dn, E[k + 1] + np.array([0, 0.05, 0]), E[k] + np.array([0, 0.05, 0]))
                    if dk["parapet"]:
                        _add_extruded_wall(buf, E[k], E[k + 1], 0.0, 1.1, 0.3, rv[k] * sgn, 0.25, sv[k], sv[k + 1])
            rv_all = np.asarray(T.right_vec, dtype=np.float64)
            for kk, step_dir in ((0, -1), (len(run) - 1, 1)):
                # Abutment at each deck end. On a skewed crossing a box corner at the flat-deck end can reach the
                # LOWER branch's asphalt (Suzuka: 6 cm inside its edge), so walk outward along the upper road
                # (up to ~24 m) until every corner clears the other branch by its side half-width + 1 m.
                placed = False
                for j in range(0, 13):
                    st = int((run[kk] + step_dir * j) % lap.n)
                    lo_j = lap.le[st] - rv_all[st] * 0.6 - np.array([0, 0.05, 0])
                    ro_j = lap.re[st] + rv_all[st] * 0.6 - np.array([0, 0.05, 0])
                    c = 0.5 * (lo_j + ro_j)
                    t = T.tangent[st]
                    tz = np.array([t[0], t[2]], dtype=np.float64)
                    tz /= max(float(np.hypot(*tz)), 1e-9)
                    half_w = 0.5 * float(np.hypot(*(ro_j - lo_j)[[0, 2]]))
                    across = np.array([-tz[1], tz[0]])
                    corners = np.array([c[[0, 2]] + a * across * half_w + b * tz * 0.8 for a in (-1, 1) for b in (-1, 1)])
                    dd, jj = lap.tree.query(corners, k=min(16, lap.n))
                    other = lap.ds(lap.s[jj], lap.s[st]) > 60.0
                    clash = False
                    for ci in range(len(corners)):
                        lat = lap.lateral(np.repeat(corners[ci][None], jj.shape[1], axis=0), jj[ci])
                        if np.any(other[ci] & (np.abs(lat) < lap.side_hw(lat, jj[ci]) + 1.0) & (dd[ci] < lap.hw_top + 4.0)):
                            clash = True
                            break
                    if clash:
                        continue
                    gy = float(self.ground(c[0], c[2])[0]) - 0.3
                    hh = float(c[1]) - gy
                    if hh > 0.5:
                        buf.add_box(np.array([c[0], gy + 0.5 * hh, c[2]]), 2.0 * half_w, hh, 1.6,
                                    math.atan2(t[0], t[2]), color=(0.78, 0.78, 0.77, 1))
                    placed = True
                    break
                if not placed:
                    self.warn(f"deck {dk.get('kind')}: no abutment position clear of the other branch near station {run[kk]}")
            # Piers every ~25 m, not inside the corridor of another branch
            sd_run = lap.s[run]
            for k in range(1, len(run) - 1):
                if int(sv[k] // 25.0) == int(sv[k - 1] // 25.0):
                    continue
                for sgn, E in ((-1.0, le[k] + rv[k] * 1.0), (1.0, re[k] - rv[k] * 1.0)):
                    pxz = E[[0, 2]]
                    dd, jj = lap.tree.query(pxz, k=min(16, lap.n))
                    other = lap.ds(lap.s[jj], sd_run[k]) > 60.0
                    lat = lap.lateral(np.repeat(pxz[None], len(jj), axis=0), jj)
                    if np.any(other & (np.abs(lat) < lap.side_hw(lat, jj) + 2.0) & (dd < lap.hw_top + 4.0)):
                        continue
                    gy = float(self.ground(pxz[0], pxz[1])[0]) - 0.3
                    hh = float(E[1] - dep) - gy
                    if hh > 1.0:
                        buf.add_box(np.array([pxz[0], gy + 0.5 * hh, pxz[1]]), 1.2, hh, 1.2, 0.0, color=(0.76, 0.76, 0.75, 1))

    # =========================================================================
    # Run-off surfaces and paved escape lanes
    # =========================================================================
    def _runoff(self) -> None:
        entries = self.ov.get("runoff") or []
        if not entries:
            return
        T, lap = self.track, self.lap
        bc = self.ov.get("barriers") or {}
        street = bool(self.prof.get("street"))
        off = {-1.0: float(bc.get("offset_left_m", 3.6 if street else 7.0)), 1.0: float(bc.get("offset_right_m", 3.6 if street else 7.0))}
        count = 0
        n = self.n
        boff = getattr(self, "barrier_off", None) or {sd: np.full(n, v) for sd, v in off.items()}
        for k_e, e in enumerate(entries):
            r = lap.range(e, "runoff")
            if r is None or e.get("kind") not in _RUNOFF:
                continue
            label, mkw = _RUNOFF[e["kind"]]
            kw = dict(mkw)
            kw["normal"] = self.textures["asphalt_norm"] if e["kind"] in ("asphalt", "painted") else self.textures["concrete_norm"]
            if e.get("color"):
                # runoff[].color IS the surface colour (painted run-off stripes, light-grey asphalt): a white-base
                # variant of the kind's material, so the vertex colour is not multiplied by the kind's base colour.
                kw["color"] = (1.0, 1.0, 1.0)
                buf = self.B(f"Permanent_Runoff_{label}Paint", self.need_mat(f"Runoff{label}Paint", **kw))
                col = (*_hex_lin(e["color"]), 1.0)
            else:
                buf = self.B(f"Permanent_Runoff_{label}", self.need_mat(f"Runoff{label}", **kw))
                col = (1.0, 1.0, 1.0, 1.0)
            m = lap.range_mask(*r)
            start = float(e.get("start_m", 0.0) or 0.0)
            # consecutive entries overlap by one station (no seam); alternate 1 cm lifts keep them from z-fighting
            lift = 0.01 * (k_e % 2)
            for sd in _sides(e.get("side", "both")):
                apron = self.apron_w.get(sd, 0.0)
                for run in _cyclic_runs(m):
                    if len(run) < 2:
                        continue
                    if len(run) < n:
                        run = np.r_[run, (run[-1] + 1) % n]
                    # default width: up to THIS station's barrier face (per-segment offsets), not the global offset
                    if e.get("width_m"):
                        wid = np.full(len(run), float(e["width_m"]))
                    else:
                        wid = np.maximum(0.5, boff[sd][run] - 0.3 - start)
                    nu = max(1, int(math.ceil(float(wid.max()) / 1.5)))
                    fr = np.linspace(0.0, 1.0, nu + 1)
                    us = start + wid[:, None] * fr[None, :]
                    E = (lap.le if sd < 0 else lap.re)[run]
                    rv = np.asarray(T.right_vec, dtype=np.float64)[run] * sd
                    pts = E[:, None, :] + rv[:, None, :] * us[:, :, None]
                    flat = pts.reshape(-1, 3)
                    ty = self.ground(flat[:, 0], flat[:, 2]).reshape(len(run), nu + 1)
                    ey = E[:, 1][:, None] - 0.012 - 0.08 * np.maximum(0.0, us - apron)
                    pts[:, :, 1] = np.maximum(ty + 0.02, ey) + lift
                    # quad centres: lift a quad whose interior sits under a terrain ridge (coarse terrain triangles)
                    cen = 0.25 * (pts[:-1, :-1] + pts[1:, :-1] + pts[:-1, 1:] + pts[1:, 1:])
                    tc = self.ground(cen[:, :, 0].ravel(), cen[:, :, 2].ravel()).reshape(cen.shape[:2]) + 0.02 + lift
                    # never over another branch's asphalt
                    _, j = lap.tree.query(flat[:, [0, 2]])
                    lat = lap.lateral(flat[:, [0, 2]], j)
                    own = np.repeat(run, nu + 1)
                    bad = ((lap.ds(lap.s[j], lap.s[own]) > 30.0) & (np.abs(lat) < lap.side_hw(lat, j) + 0.3)).reshape(len(run), nu + 1)
                    for a in range(len(run) - 1):
                        for b in range(nu):
                            if bad[a, b] or bad[a + 1, b] or bad[a, b + 1] or bad[a + 1, b + 1]:
                                continue
                            q = [pts[a, b].copy(), pts[a, b + 1].copy(), pts[a + 1, b + 1].copy(), pts[a + 1, b].copy()]
                            for v in q:
                                v[1] = max(v[1], tc[a, b])
                            _quad_up(buf, q[0], q[1], q[2], q[3], color=col)
                            count += 1
        self.stats["runoff_quads"] = count

    def _escape_lanes(self) -> None:
        paved = [(name, poly) for name, poly, pave, _ in self.esc if pave and poly is not None]
        if not paved:
            return
        lap = self.lap
        corr = self.corridor(np.ones(self.n, dtype=bool), 1.05)
        buf = self.B("Permanent_Track_EscapeLanes", "AsphaltMain")

        def y_at(x: float, z: float) -> float:
            _, j = lap.tree.query([x, z])
            j = int(j)
            lat = float(lap.lateral(np.array([[x, z]]), np.array([j]))[0])
            hw = float(lap.hw_r[j] if lat >= 0 else lap.hw_l[j])
            ey = float(lap.surface_y(np.array([j]), np.array([lat]))[0])
            d = abs(lat) - hw
            return max(float(self.ground(x, z)[0]) + 0.02, ey - 0.03 - 0.04 * max(0.0, d - 1.0))

        cells = 0
        for name, poly in paved:
            area = poly.difference(corr) if corr is not None else poly
            x0, z0, x1, z1 = area.bounds if not area.is_empty else (0, 0, 0, 0)
            for gx in np.arange(math.floor(x0 / 4.0) * 4.0, x1, 4.0):
                for gz in np.arange(math.floor(z0 / 4.0) * 4.0, z1, 4.0):
                    cell = area.intersection(sgeom.box(gx, gz, gx + 4.0, gz + 4.0))
                    for cp in _polys_of(cell):
                        pos, uv, tris = _triangulate_polygon_xz(cp, y_at, ortho=None)
                        if len(pos):
                            nrm = np.tile(np.array([0.0, 1.0, 0.0], dtype=np.float32), (len(pos), 1))
                            buf.add(pos, nrm, (pos[:, [0, 2]] * 0.14).astype(np.float32), tris.reshape(-1))
                            cells += 1
        self.stats["escape_lane_cells"] = cells

    # =========================================================================
    # Recovery cranes / TV towers (legacy placement, now clear of other branches and buildings)
    # =========================================================================
    def _cranes(self) -> None:
        T, lap, n = self.track, self.lap, self.n
        cc = self.ov.get("cranes") or {}
        if cc.get("enabled", True) is False:
            self.stats["cranes"] = 0
            return
        crane = self.B("Temporary_Cranes_TVTowers", "Steel")
        occ = shapely.union_all(self.occupied) if self.occupied else None
        boff = getattr(self, "barrier_off", None)
        runoff_union = None
        ro = []
        for e in self.ov.get("runoff") or []:
            r = lap.range(e, "cranes/runoff")
            if r is None:
                continue
            m = lap.range_mask(*r)
            for sd in _sides(e.get("side", "both")):
                w = float(e.get("width_m") or (boff[sd][m].max() if boff is not None and m.any() else 8.0))
                c = self.corridor(m, 0.0, any_end=True) if m.any() else None
                if c is not None:
                    ro.append(c.buffer(w + float(e.get("start_m", 0.0) or 0.0)))
        if ro:
            runoff_union = shapely.union_all(ro)
            shapely.prepare(runoff_union)
        stations = []
        if cc.get("at"):
            for a in cc["at"]:
                anchor = a.get("at", a) if isinstance(a, dict) and ("at" in a or "side" in a) else a
                v = lap.s_of(anchor, "cranes.at")
                if v is not None:
                    st = int(lap.at(v)[0])
                    sdv = a.get("side") if isinstance(a, dict) else None
                    stations.append((st, None if sdv is None else (1.0 if sdv == "right" else -1.0)))
        else:
            stations = [(ci_s, None) for ci_s in range(0, n, max(1, n // 9))]
        built = 0
        for ci_s, side_f in stations:
            if T.in_tunnel[ci_s] or (side_f is None and abs(T.curvature[ci_s]) < 0.008):
                continue
            side = side_f if side_f is not None else (-1.0 if T.curvature[ci_s] >= 0 else 1.0)
            hw = T.half_width_l[ci_s] if side < 0 else T.half_width_r[ci_s]
            # behind the barrier line at this station (segment offsets, gravel traps), never inside a run-off area
            setb = 9.5 if boff is None else max(9.5, float(boff[side][ci_s]) + 3.0)
            pos_c = T.center[ci_s] + T.right_vec[ci_s] * (side * (hw + setb))
            pxz = pos_c[[0, 2]]
            if bool(self.in_escape(pxz, 1.5)[0]) or not bool(lap.clear(pxz, 3.0)[0]) or bool(self.in_pit(pxz, self.pit_hw + 4.5)[0]):
                continue
            if runoff_union is not None and bool(shapely.contains_xy(runoff_union, pxz[0], pxz[1])):
                continue
            if occ is not None and bool(shapely.contains_xy(occ, pxz[0], pxz[1])):
                continue
            cy = float(self.ground(pxz[0], pxz[1])[0])
            crane.add_cylinder(np.array([pos_c[0], cy, pos_c[2]]), np.array([pos_c[0], cy + 7.5, pos_c[2]]), 0.35, 0.25, 6, color=(0.88, 0.64, 0.12, 1))
            crane.add_box(np.array([pos_c[0], cy + 7.8, pos_c[2]]), 2.6, 0.6, 2.6, color=(0.24, 0.26, 0.30, 1))
            crane.add_cylinder(np.array([pos_c[0], cy + 8.0, pos_c[2]]), np.array([pos_c[0] - T.right_vec[ci_s, 0] * side * 6.0, cy + 12.2, pos_c[2] - T.right_vec[ci_s, 2] * side * 6.0]),
                               0.18, 0.12, 5, color=(0.88, 0.64, 0.12, 1))
            built += 1
        self.stats["cranes"] = built

    # =========================================================================
    # Landmarks (landmarks.py / kit.py)
    # =========================================================================
    def _landmarks(self) -> None:
        if not (self.ov.get("landmarks") or []):
            return
        from . import landmarks as _landmarks  # lazy: landmarks.py imports MeshBuf from here
        self.stats["landmarks"] = _landmarks.build_landmarks(self.ctx)

    # =========================================================================
    # Emission
    # =========================================================================
    def _emit_all(self) -> None:
        done = set()
        for name, _ in _EMIT_ORDER:
            if name in self.bufs:
                if name not in self.buf_mat:
                    self.buf_mat[name] = dict(_EMIT_ORDER).get(name, "Concrete")
                info = self.bufs[name].emit(self.glb, name, self.buf_mat[name])
                if info:
                    self.layers.append(info)
                done.add(name)
        for name in list(self.bufs.keys()):
            if name in done:
                continue
            # a buffer a venue module put straight into ctx.bufs without ctx.B(): default material, no KeyError
            mat = self.buf_mat.get(name)
            if mat is None:
                mat = "Concrete"
                self.warn(f"buffer {name} has no registered material; using Concrete (use ctx.B(name, material))")
            info = self.bufs[name].emit(self.glb, name, mat)
            if info:
                self.layers.append(info)

    # =========================================================================
    # Instances (HISM): vegetation, lamps, floodlights
    # =========================================================================
    def _instances(self) -> dict[str, list[list[float]]]:
        T, lap, cid = self.track, self.lap, self.cid
        instances: dict[str, list[list[float]]] = {"Island": [], "Shrub": [], "Lamp": [], "Palm": [], "Floodlight": []}
        rng_i = np.random.default_rng(_seed(f"{cid}_inst"))
        veg = self.ov.get("vegetation") or {}
        palms = bool(veg.get("palms", False))
        species = {str(k): float(v) for k, v in (veg.get("species") or {}).items() if float(v) > 0}
        sp_palm = (species.get("palm", 0.0) / sum(species.values())) if species else None
        tree_src = veg.get("tree_source", "auto")
        if tree_src not in ("auto", "none"):
            self.warn(f"vegetation.tree_source={tree_src} not implemented; using the legacy chain")
        # The generic canopy/land-cover trees are the tropical 'Island' prototype. Where the circuit declares a
        # non-tropical species mix AND bake-ground's forest carries the trees (vegetation.forest), they are wrong
        # (Spa's spruce/fir, Monza's park): no Island instances. vegetation.instance_trees overrides either way.
        island_ok = (not species) or any(k in species for k in ("island", "palm", "tropical")) or not bool(veg.get("forest", False))
        instance_trees = bool(veg.get("instance_trees", True))
        if veg.get("instance_trees") is None:
            instance_trees = True
        else:
            island_ok = True
        cap = int(veg.get("max_instances", 380))
        excl = [p for p in (_ll_poly(T.frame, r) for r in (veg.get("exclude_polygons_ll") or [])) if p is not None]
        veg_excl = shapely.union_all(excl) if excl else None
        occ_parts = list(self.occupied) + ([self.pit_corr] if self.pit_corr is not None else [])
        occ = shapely.union_all(occ_parts) if occ_parts else None
        for g in (occ, veg_excl, self.water_union):
            if g is not None:
                shapely.prepare(g)
        kk = min(8, lap.n)
        rejected = {"track": 0, "occupied": 0, "water": 0, "escape": 0, "exclude": 0}

        def ok_xz(x: float, z: float, tree: bool) -> bool:
            d, j = lap.tree.query([x, z], k=kk)
            if np.any(np.atleast_1d(d) < lap.hw_max[np.atleast_1d(j)] + 3.0):
                rejected["track"] += 1
                return False
            if occ is not None and shapely.contains_xy(occ, x, z):
                rejected["occupied"] += 1
                return False
            if self.water_union is not None and shapely.contains_xy(self.water_union, x, z):
                rejected["water"] += 1
                return False
            if self.esc_union is not None and bool(self.in_escape(np.array([[x, z]]), 1.5)[0]):
                rejected["escape"] += 1
                return False
            if tree and veg_excl is not None and shapely.contains_xy(veg_excl, x, z):
                rejected["exclude"] += 1
                return False
            return True

        def row(x: float, z: float, yaw: float, sc: float) -> list[float]:
            return [round(float(x), 2), round(float(self.ground(x, z)[0]), 2), round(float(z), 2), round(float(yaw), 3), round(float(sc), 3)]

        def palm_share(legacy: float) -> float:
            if not palms:
                return 0.0
            return sp_palm if sp_palm is not None else legacy

        if tree_src != "none" and instance_trees:
            # 1. LiDAR canopy height model
            if self.lidar is not None:
                lidar = self.lidar
                share = palm_share(0.38)
                step_c = max(4, int(round(12.0 / lidar.cell_m)))
                for iz in range(0, lidar.nz, step_c):
                    for ix in range(0, lidar.nx, step_c):
                        ch = float(lidar.canopy[iz, ix])
                        if ch < 3.5 or ch > 28.0:
                            continue
                        tx = lidar.x_min + ix * lidar.cell_m + float(rng_i.uniform(-3.0, 3.0))
                        tz = lidar.z_min + iz * lidar.cell_m + float(rng_i.uniform(-3.0, 3.0))
                        dc, ci = lap.tree.query([tx, tz])
                        if dc < float(lap.hw_max[ci]) + 7.0 or dc > 580.0 or not ok_xz(tx, tz, True):
                            continue
                        yaw = float(rng_i.uniform(-math.pi, math.pi))
                        sc = float(np.clip(ch / 8.5, 0.55, 1.85))
                        kind = "Palm" if (share > 0 and rng_i.random() < share) else "Island"
                        if kind == "Island" and not island_ok:
                            continue
                        instances[kind].append(row(tx, tz, yaw, sc))
            # 2. ESA WorldCover tree/shrub cover when LiDAR found few trees
            if len(instances["Palm"]) + len(instances["Island"]) < 80:
                lc_path = DATA_DIR / cid / "landcover.tif"
                share = palm_share(0.50)
                if lc_path.is_file():
                    with rasterio.open(lc_path) as src:
                        lc = src.read(1)
                        b = src.bounds
                        rows_lc, cols_lc = np.where((lc == 10) | (lc == 20))
                        if len(rows_lc) > 0:
                            pick = rng_i.choice(len(rows_lc), size=min(420, len(rows_lc)), replace=False)
                            for idx_p in pick:
                                r_i, c_i = int(rows_lc[idx_p]), int(cols_lc[idx_p])
                                lon = b.left + (c_i + 0.5) / src.width * (b.right - b.left)
                                lat = b.top - (r_i + 0.5) / src.height * (b.top - b.bottom)
                                tx, tz = T.frame.lonlat_to_xz(lon, lat)
                                tx, tz = float(tx), float(tz)
                                dc, ci = lap.tree.query([tx, tz])
                                if dc < float(lap.hw_max[ci]) + 9.0 or dc > 620.0 or not ok_xz(tx, tz, True):
                                    continue
                                yaw = float(rng_i.uniform(-math.pi, math.pi))
                                sc = float(rng_i.uniform(0.75, 1.55))
                                if lc[r_i, c_i] == 20:
                                    instances["Shrub"].append(row(tx, tz, yaw, sc))
                                elif share > 0 and rng_i.random() < share:
                                    instances["Palm"].append(row(tx, tz, yaw, sc))
                                elif island_ok:
                                    instances["Island"].append(row(tx, tz, yaw, sc))
        n_generic = {k: len(v) for k, v in instances.items()}
        extra = getattr(self.venue, "extra_instances", None)
        if extra is not None:
            def add(kind: str, x: float, z: float, yaw: float, scale: float) -> None:
                if kind == "Palm" and not palms:
                    kind = "Island"
                if kind in instances and ok_xz(x, z, kind in ("Island", "Palm", "Shrub")):
                    instances[kind].append(row(x, z, yaw, scale))
            extra(self.ctx, add, rng_i)

        for k in ("Island", "Palm", "Shrub"):
            if len(instances[k]) > cap:
                ng = n_generic.get(k, len(instances[k]))
                n_extra = len(instances[k]) - ng
                if n_extra <= 0 or n_extra >= cap:
                    sel = rng_i.choice(len(instances[k]), size=cap, replace=False)
                    instances[k] = [instances[k][i] for i in sel]
                else:
                    # venue extra_instances rows are explicit placements: keep them all, sample the generic rest
                    sel = rng_i.choice(ng, size=cap - n_extra, replace=False)
                    instances[k] = [instances[k][i] for i in sel] + instances[k][ng:]

        # Trackside lamps / floodlight towers
        lc_cfg = self.ov.get("lamps") or {}
        night, street = bool(self.prof.get("night")), bool(self.prof.get("street"))
        if lc_cfg.get("enabled", night or street):
            spacing = float(lc_cfg.get("spacing_m", 36.0 if night else 56.0))
            setback = float(lc_cfg.get("setback_m", 8.8))
            key = "Floodlight" if lc_cfg.get("type", "floodlight" if night else "lamp") == "floodlight" else "Lamp"
            for k, s_m in enumerate(np.arange(0.0, lap.lap - 0.5 * spacing + 1e-6, spacing)):
                i, j, f = lap.at(float(s_m))
                i = i if f < 0.5 else j
                side = 1.0 if k % 2 == 0 else -1.0
                if T.in_tunnel[i] or self.shell_mask[i]:
                    continue
                if (side < 0 and T.open_left[i]) or (side > 0 and T.open_right[i]):
                    continue
                hw = T.half_width_l[i] if side < 0 else T.half_width_r[i]
                lp = T.center[i] + T.right_vec[i] * (side * (hw + setback))
                if not ok_xz(float(lp[0]), float(lp[2]), False):
                    continue
                yaw_l = math.atan2(-T.right_vec[i, 0] * side, -T.right_vec[i, 2] * side)
                instances[key].append(row(float(lp[0]), float(lp[2]), yaw_l, 1.0)[:4] + [1.0])
        self.stats["instances"] = {k: len(v) for k, v in instances.items()}
        self.stats["instances_rejected"] = rejected
        return instances

    # =========================================================================
    # Provenance
    # =========================================================================
    def _provenance(self) -> None:
        b = self.stats.get("buildings", {})
        self.provenance.add(
            layer="buildings_and_rooftops",
            category="permanent",
            source=(f"Overture buildings and parts ({b.get('built', 0)} buildings / {b.get('pieces', 0)} pieces, "
                    f"{b.get('clipped', 0)} clipped to the track corridor, {b.get('over_tunnel', 0)} over tunnels, "
                    f"{b.get('lidar_heights', 0)} LiDAR heights, {b.get('survey_infill', 0)} LiDAR infill footprints)"),
            capture_date="2024-2026",
            crs="EPSG:4326 -> local Y-up metres",
            resolution="Clipped footprints. Parent heights follow overrides, classified LiDAR p78, map height, floors x 3.2, then estimates.",
            license="ODbL / CDLA-Permissive-2.0 (Overture Maps)",
            confidence=0.95 if b.get("lidar_heights") else 0.84,
        )
        try:
            sha = overrides.file_sha256(self.cid)
        except Exception:  # noqa: BLE001
            sha = "n/a"
        summary = {
            "overrideSHA256": sha,
            "barriers": self.stats.get("barriers"),
            "gantry": self.stats.get("gantry"),
            "waterBodies": len(self.stats.get("water_bodies", [])),
            "terrainCutQuads": self.stats.get("terrain_cut_quads"),
            "terrainForcedBenchVertices": self.stats.get("terrain_forced_vertices"),
            "pitOverlapsTrackSamples": self.stats.get("pit_overlaps_track_samples"),
            "landmarks": self.stats.get("landmarks"),
            "buildings": {k: v for k, v in (self.stats.get("buildings") or {}).items() if isinstance(v, (int, float, str))},
            "grandstands": self.stats.get("grandstands"),
            "pitComplex": self.stats.get("pit_complex"),
            "overhead": self.stats.get("overhead"),
            "instances": self.stats.get("instances"),
            "cranes": self.stats.get("cranes"),
            "apronClippedStations": self.stats.get("apron_clipped_stations"),
            "waterShore": self.stats.get("water_shore"),
            "waterDropped": self.stats.get("water_dropped"),
            "limitLineSpans": self.stats.get("limit_line_spans"),
            "warnings": self.warnings[:20],
        }
        self.provenance.add(
            layer="venue_overrides",
            category="permanent",
            source=f"circuits/{self.cid}.json via overrides.load (sha256 {sha[:16]})",
            capture_date="2026 season",
            crs="local Y-up metres",
            resolution="Per-circuit override document",
            license="Project data",
            confidence=0.9,
            notes=json.dumps(summary, sort_keys=True, default=str),
        )


def build_venue_glb_and_instances(
    track: TrackData,
    elev: ElevationModel,
    lidar: LidarProduct | None,
    ortho: OrthoProduct,
    textures: dict[str, Path],
    provenance: ProvenanceLog,
    out_dir: Path,
    stem: str,
) -> tuple[Path, Path, list[dict[str, Any]], dict[str, list[float]]]:
    """Assemble the complete Permanent + Temporary venue GLB and HISM Instances JSON."""
    builder = _VenueBuilder(track, elev, lidar, ortho, textures, provenance)
    return builder.run(out_dir, stem)
