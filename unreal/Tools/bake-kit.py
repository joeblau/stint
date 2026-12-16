# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy"]
# ///
"""Bake the shared, logo-free kit meshes into unreal/Assets/_shared/kit/<name>.glb (W3-KIT).

    uv run unreal/Tools/bake-kit.py                      bake every kit + index.json
    uv run unreal/Tools/bake-kit.py --only ferris_wheel sphere
    uv run unreal/Tools/bake-kit.py --out build/track-audit/_kit/scratch     scratch folder
    uv run unreal/Tools/bake-kit.py --check              re-read the folder, verify budgets/dims/LODs
    uv run unreal/Tools/bake-kit.py --list               print the kit table

Everything is procedural numpy geometry: no downloads, no Blender, no randomness except
crc32-seeded jitter, so the bytes are identical on every run (the GLB carries no timestamps).

FILE CONVENTION (what circuit_builder/kit.py reads)
    Binary glTF 2.0, Y-up metres, origin at the base centre on the ground (linear trackside modules:
    on the module centreline, see "front" below). Local +Z is the kit's forward direction; kit.py
    rotates it by the landmark yaw exactly like MeshBuf.add_box (+Z -> (sin yaw, 0, cos yaw)).
      point props   (floodlight_pole, tv_tower, tv_crane, marshal_post, race_control_tower):
                    +Z faces the track, like the 'Floodlight' HISM prototype of environment.py.
      linear modules (grandstand_*, pit_garage_bay, pit_wall_module, tyre_wall, tecpro_block,
                    debris_fence_*, crowd_card*, stadium_bowl_segment): length along local Z and
                    the track-facing front is local +X, the convention of environment.py _stand().
      start_gantry  spans local X across the track; +Z is the race direction, the lamps face -Z.
    LODs: the scene holds one root node (mesh <name>_LOD0). LOD1/LOD2 are separate nodes outside the
    scene, linked from the root with MSFT_lod {"ids": [lod1, lod2]} and extras.MSFT_screencoverage.
    kit.py therefore loads LOD0 only; engines that understand MSFT_lod get the chain.
    Sockets: children of the root without a mesh, named SOCKET_<Kind>_<nn>. Their local -Z is the
    aim direction (glTF light/camera convention). Light sockets also carry a KHR_lights_punctual
    spot light, and extras {type, dir, fov_deg, lumens, color_k} for the W3-RENDER floodlight rig.
    Materials are named M_<Name>. Names that exist in environment.py _materials() (Steel, Concrete,
    GlassDark, FloodlightLED, StadiumRoof, Spectators, Tecpro, TyreWall, CatchFence, SponsorBoard,
    StartLights, Armco) reuse the circuit's own textured material when kit.py places the kit; the
    other names (PaintWhite, PaintGrey, PaintRed, SeatPlastic, Rubber, Aluminium, LEDShell,
    LEDPanel, Bronze) become Kit_<Name> from baseColorFactor (linear). Dielectrics have metallic 0.
    UVs: metres x 0.25 on boxes/planes (MeshBuf.add_box), metres x 0.22 along catch fences
    (environment.py fences), L/14 per row on Spectators cards (environment.py _stand).
    The root node and asset carry extras {kit, category, kind, dims_m, tris, front, ...}.

index.json (same folder) lists every kit: file, category, landmark kind, documented and measured
dimensions, triangle counts per LOD, budget, materials, sockets and placement notes.
Use from circuits/<cid>.json:  {"kind": "ferris_wheel", "ll": [...], "kit": "ferris_wheel",
"params": {"scale": 1}} (scale 1 keeps the documented size; height_m rescales uniformly).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import struct
import sys
import zlib
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
KIT_DIR = ROOT / "unreal" / "Assets" / "_shared" / "kit"
GENERATOR = "unreal/Tools/bake-kit.py (W3-KIT) v1"
UV_M = 0.25          # MeshBuf.add_box uv_scale: 1 UV unit per 4 m
FENCE_U_M = 0.22     # environment.py catch fences: u = metres * 0.22, v = height / 2.45


# =============================================================================================
# Materials
# =============================================================================================

# venue=True: the name exists in environment.py _materials(), so kit.py reuses the circuit material.
MATERIALS: dict[str, dict[str, Any]] = {
    "Steel": dict(color=(0.74, 0.76, 0.79), rough=0.36, metal=0.82, venue=True),
    "Concrete": dict(color=(0.92, 0.92, 0.90), rough=0.90, metal=0.0, venue=True),
    "GlassDark": dict(color=(0.08, 0.14, 0.20), rough=0.06, metal=0.0, double=True, venue=True),
    "FloodlightLED": dict(color=(0.98, 0.99, 1.0), rough=0.10, emissive=(1.0, 0.98, 0.94), venue=True),
    "StadiumRoof": dict(color=(0.96, 0.97, 0.98), rough=0.48, double=True, venue=True),
    "Spectators": dict(color=(1.0, 1.0, 1.0), rough=0.82, double=True, venue=True),
    "Tecpro": dict(color=(0.98, 0.98, 0.98), rough=0.44, venue=True),
    "TyreWall": dict(color=(0.05, 0.05, 0.055), rough=0.92, venue=True),
    "CatchFence": dict(color=(0.88, 0.90, 0.92), rough=0.50, metal=0.65, alpha="MASK", double=True, venue=True),
    "SponsorBoard": dict(color=(0.96, 0.96, 0.96), rough=0.42, venue=True),
    "StartLights": dict(color=(0.98, 0.10, 0.08), rough=0.18, emissive=(1.0, 0.04, 0.02), venue=True),
    "Armco": dict(color=(0.96, 0.96, 0.98), rough=0.35, metal=1.0, venue=True),
    # Kit-only materials (kit.py registers them as Kit_<name>).
    "PaintWhite": dict(color=(0.78, 0.79, 0.80), rough=0.42),
    "PaintGrey": dict(color=(0.045, 0.048, 0.052), rough=0.55),
    "PaintRed": dict(color=(0.52, 0.035, 0.03), rough=0.40),
    "SeatPlastic": dict(color=(0.030, 0.085, 0.30), rough=0.45),
    "Rubber": dict(color=(0.018, 0.018, 0.020), rough=0.92),
    "Aluminium": dict(color=(0.62, 0.63, 0.65), rough=0.38, metal=1.0),
    "LEDShell": dict(color=(0.035, 0.09, 0.24), rough=0.22, emissive=(0.05, 0.16, 0.50)),
    "LEDPanel": dict(color=(0.02, 0.02, 0.025), rough=0.30, emissive=(0.90, 0.88, 0.80)),
    "Bronze": dict(color=(0.42, 0.28, 0.15), rough=0.40, metal=1.0),
}


# =============================================================================================
# Geometry helpers
# =============================================================================================

def _unit(v: Any) -> np.ndarray:
    v = np.asarray(v, dtype=np.float64)
    n = np.linalg.norm(v, axis=-1, keepdims=True)
    return v / np.maximum(n, 1e-12)


def jitter(*key: Any) -> float:
    """Deterministic value in [0, 1) (crc32 of the key)."""
    return (zlib.crc32("|".join(str(k) for k in key).encode()) & 0xFFFFFFFF) / 4294967296.0


def T(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> np.ndarray:
    m = np.eye(4)
    m[:3, 3] = (x, y, z)
    return m


def Ry(a: float) -> np.ndarray:
    """Rotation about +Y in the MeshBuf.add_box convention: local +Z -> (sin a, 0, cos a)."""
    c, s = math.cos(a), math.sin(a)
    m = np.eye(4)
    m[:3, :3] = [[c, 0, s], [0, 1, 0], [-s, 0, c]]
    return m


def Rx(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    m = np.eye(4)
    m[:3, :3] = [[1, 0, 0], [0, c, -s], [0, s, c]]
    return m


def Rz(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    m = np.eye(4)
    m[:3, :3] = [[c, -s, 0], [s, c, 0], [0, 0, 1]]
    return m


def S(x: float, y: float | None = None, z: float | None = None) -> np.ndarray:
    m = np.eye(4)
    m[0, 0], m[1, 1], m[2, 2] = x, x if y is None else y, x if z is None else z
    return m


def _perp(axis: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """u, v with u x v = axis (right-handed), both perpendicular to axis."""
    a = _unit(axis)
    ref = np.array([0.0, 1.0, 0.0]) if abs(a[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
    u = _unit(np.cross(a, ref))
    v = np.cross(a, u)
    return u, v


def _earcut(poly: np.ndarray) -> list[tuple[int, int, int]]:
    """Ear clipping of a simple CCW polygon (n, 2); returns index triples (CCW)."""
    n = len(poly)
    idx = list(range(n))
    area = 0.5 * sum(poly[i, 0] * poly[(i + 1) % n, 1] - poly[(i + 1) % n, 0] * poly[i, 1] for i in range(n))
    if area < 0:
        idx.reverse()
    out: list[tuple[int, int, int]] = []

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    guard = 0
    while len(idx) > 3 and guard < 10000:
        guard += 1
        m = len(idx)
        for k in range(m):
            i0, i1, i2 = idx[(k - 1) % m], idx[k], idx[(k + 1) % m]
            a, b, c = poly[i0], poly[i1], poly[i2]
            if cross(a, b, c) <= 1e-12:
                continue
            ok = True
            for j in idx:
                if j in (i0, i1, i2):
                    continue
                p = poly[j]
                if cross(a, b, p) >= 0 and cross(b, c, p) >= 0 and cross(c, a, p) >= 0:
                    ok = False
                    break
            if ok:
                out.append((i0, i1, i2))
                idx.pop(k)
                break
        else:
            break
    if len(idx) == 3:
        out.append((idx[0], idx[1], idx[2]))
    return out


class Mesh:
    """Per-material triangle accumulator with a transform stack (Y-up metres, CCW = front)."""

    def __init__(self) -> None:
        self.parts: dict[str, list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]] = {}
        self._xf: list[np.ndarray] = [np.eye(4)]

    # -- transform stack -------------------------------------------------------------------
    @contextmanager
    def at(self, m: np.ndarray):
        self._xf.append(self._xf[-1] @ m)
        try:
            yield self
        finally:
            self._xf.pop()

    def add(self, mat: str, p: Any, n: Any, uv: Any, idx: Any) -> None:
        if mat not in MATERIALS:
            raise KeyError(f"unknown kit material {mat}")
        p = np.asarray(p, dtype=np.float64).reshape(-1, 3)
        if len(p) == 0:
            return
        n = np.asarray(n, dtype=np.float64).reshape(-1, 3)
        uv = np.asarray(uv, dtype=np.float64).reshape(-1, 2)
        idx = np.asarray(idx, dtype=np.int64).reshape(-1)
        M = self._xf[-1]
        p = p @ M[:3, :3].T + M[:3, 3]
        nm = np.linalg.inv(M[:3, :3]).T
        if np.linalg.det(M[:3, :3]) < 0:
            idx = idx.reshape(-1, 3)[:, ::-1].reshape(-1)
        n = n @ nm.T
        bad = ~(np.linalg.norm(n, axis=1) > 1e-9) | ~np.isfinite(n).all(axis=1)
        if bad.any():
            # Vertices on an axis or a collapsed row: use the area-weighted face normals around them.
            tri = idx.reshape(-1, 3)
            fn = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]])
            acc = np.zeros_like(p)
            for c in range(3):
                np.add.at(acc, tri[:, c], fn)
            n = np.where(bad[:, None], acc, n)
            still = ~(np.linalg.norm(n, axis=1) > 1e-9) | ~np.isfinite(n).all(axis=1)
            n[still] = (0.0, 1.0, 0.0)
        n = _unit(n)
        uv = np.where(np.isfinite(uv), uv, 0.0)
        self.parts.setdefault(mat, []).append((p, n, uv, idx))

    # -- statistics -------------------------------------------------------------------------
    def tris(self) -> int:
        return int(sum(len(i) for parts in self.parts.values() for (_, _, _, i) in parts) // 3)

    def bounds(self) -> tuple[np.ndarray, np.ndarray]:
        P = np.vstack([p for parts in self.parts.values() for (p, _, _, _) in parts])
        return P.min(axis=0), P.max(axis=0)

    def merged(self) -> dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]]:
        out = {}
        for mat in sorted(self.parts):
            P, N, UV, I = [], [], [], []
            base = 0
            for p, n, uv, idx in self.parts[mat]:
                P.append(p)
                N.append(n)
                UV.append(uv)
                I.append(idx + base)
                base += len(p)
            out[mat] = (np.vstack(P), np.vstack(N), np.vstack(UV), np.concatenate(I))
        return out

    # -- primitives -------------------------------------------------------------------------
    def tri(self, mat: str, a, b, c, uv=((0, 0), (1, 0), (0, 1))) -> None:
        P = np.asarray([a, b, c], dtype=np.float64)
        n = np.cross(P[1] - P[0], P[2] - P[0])
        if np.linalg.norm(n) < 1e-12:
            return
        self.add(mat, P, np.repeat(_unit(n)[None], 3, 0), uv, [0, 1, 2])

    def quad(self, mat: str, a, b, c, d, uv=None, uv_m: float = UV_M, double: bool = False) -> None:
        """Planar CCW quad a-b-c-d, normal (b-a) x (c-a). Default UVs: metres * uv_m in the quad's basis."""
        P = np.asarray([a, b, c, d], dtype=np.float64)
        n = np.cross(P[1] - P[0], P[2] - P[0])
        if np.linalg.norm(n) < 1e-12:
            n = np.cross(P[2] - P[0], P[3] - P[0])
            if np.linalg.norm(n) < 1e-12:
                return
        n = _unit(n)
        if uv is None:
            eu = _unit(P[1] - P[0])
            ev = _unit(np.cross(n, eu))
            uv = np.stack([(P - P[0]) @ eu, (P - P[0]) @ ev], axis=1) * uv_m
        self.add(mat, P, np.repeat(n[None], 4, 0), uv, [0, 1, 2, 0, 2, 3])
        if double:
            self.add(mat, P[::-1], np.repeat(-n[None], 4, 0), np.asarray(uv)[::-1], [0, 1, 2, 0, 2, 3])

    def box(self, mat: str, center, size, uv_m: float = UV_M, faces: str = "+x-x+y-y+z-z") -> None:
        """Axis-aligned box (in the current frame) with MeshBuf-like metre UVs. `faces` drops sides."""
        cx, cy, cz = center
        hx, hy, hz = 0.5 * size[0], 0.5 * size[1], 0.5 * size[2]
        c = lambda sx, sy, sz: (cx + sx * hx, cy + sy * hy, cz + sz * hz)  # noqa: E731
        if "+y" in faces:
            self.quad(mat, c(-1, 1, -1), c(-1, 1, 1), c(1, 1, 1), c(1, 1, -1), uv_m=uv_m)
        if "-y" in faces:
            self.quad(mat, c(-1, -1, -1), c(1, -1, -1), c(1, -1, 1), c(-1, -1, 1), uv_m=uv_m)
        if "+z" in faces:
            self.quad(mat, c(-1, -1, 1), c(1, -1, 1), c(1, 1, 1), c(-1, 1, 1), uv_m=uv_m)
        if "-z" in faces:
            self.quad(mat, c(1, -1, -1), c(-1, -1, -1), c(-1, 1, -1), c(1, 1, -1), uv_m=uv_m)
        if "+x" in faces:
            self.quad(mat, c(1, -1, 1), c(1, -1, -1), c(1, 1, -1), c(1, 1, 1), uv_m=uv_m)
        if "-x" in faces:
            self.quad(mat, c(-1, -1, -1), c(-1, -1, 1), c(-1, 1, 1), c(-1, 1, -1), uv_m=uv_m)

    def box_minmax(self, mat: str, lo, hi, **kw) -> None:
        lo, hi = np.asarray(lo, float), np.asarray(hi, float)
        self.box(mat, (lo + hi) / 2, hi - lo, **kw)

    def beam(self, mat: str, p0, p1, w: float, h: float, up=(0.0, 1.0, 0.0), uv_m: float = UV_M) -> None:
        """Rectangular beam from p0 to p1: width w across, height h along the projected `up`."""
        p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
        ax = p1 - p0
        L = float(np.linalg.norm(ax))
        if L < 1e-6:
            return
        a = ax / L
        up = np.asarray(up, float)
        if abs(float(np.dot(_unit(up), a))) > 0.98:
            up = np.array([1.0, 0.0, 0.0]) if abs(a[0]) < 0.9 else np.array([0.0, 0.0, 1.0])
        yv = _unit(up - a * np.dot(up, a))
        xv = np.cross(yv, a)
        M = np.eye(4)
        M[:3, 0], M[:3, 1], M[:3, 2], M[:3, 3] = xv, yv, a, (p0 + p1) / 2
        with self.at(M):
            self.box(mat, (0, 0, 0), (w, h, L), uv_m=uv_m)

    def tube(self, mat: str, p0, p1, r0: float, r1: float | None = None, segs: int = 8,
             cap0: bool = False, cap1: bool = False, a0: float = 0.0) -> None:
        """Truncated cone / cylinder with smooth side normals."""
        r1 = r0 if r1 is None else r1
        p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
        ax = p1 - p0
        L = float(np.linalg.norm(ax))
        if L < 1e-6 or segs < 3:
            return
        u, v = _perp(ax)
        t = a0 + np.linspace(0.0, 2 * math.pi, segs + 1)
        ring = np.cos(t)[:, None] * u + np.sin(t)[:, None] * v
        slope = (r0 - r1) / L
        nrm = _unit(ring + (ax / L) * slope)
        P = np.vstack([p0 + ring * r0, p1 + ring * r1])
        N = np.vstack([nrm, nrm])
        UV = np.vstack([np.stack([t / (2 * math.pi), np.zeros_like(t)], 1), np.stack([t / (2 * math.pi), np.full_like(t, L * UV_M)], 1)])
        k = np.arange(segs)
        n1 = segs + 1
        I = np.stack([k, k + 1, n1 + k + 1, k, n1 + k + 1, n1 + k], 1).reshape(-1)
        self.add(mat, P, N, UV, I)
        if cap0 and r0 > 0:
            self.disc(mat, p0, -ax, r0, segs, a0)
        if cap1 and r1 > 0:
            self.disc(mat, p1, ax, r1, segs, a0)

    def disc(self, mat: str, c, normal, r: float, segs: int = 12, a0: float = 0.0) -> None:
        c = np.asarray(c, float)
        u, v = _perp(normal)
        t = a0 + np.linspace(0.0, 2 * math.pi, segs + 1)[:-1]
        ring = c + r * (np.cos(t)[:, None] * u + np.sin(t)[:, None] * v)
        P = np.vstack([c[None], ring])
        n = _unit(normal)
        UV = np.vstack([[0.5, 0.5], np.stack([0.5 + 0.5 * np.cos(t), 0.5 + 0.5 * np.sin(t)], 1)])
        k = np.arange(segs)
        I = np.stack([np.zeros(segs, int), 1 + k, 1 + (k + 1) % segs], 1).reshape(-1)
        self.add(mat, P, np.repeat(n[None], len(P), 0), UV, I)

    def sweep(self, mat: str, pts, radius, segs: int = 8, closed: bool = False) -> None:
        """Tube along a polyline with rotation-minimising frames; radius scalar or per point."""
        pts = np.asarray(pts, float)
        n = len(pts)
        if n < 2:
            return
        rad = np.broadcast_to(np.asarray(radius, float), (n,))
        if closed:
            tan = _unit(np.roll(pts, -1, 0) - np.roll(pts, 1, 0))
        else:
            tan = _unit(np.gradient(pts, axis=0))
        u, _ = _perp(tan[0])
        U = [u]
        for i in range(1, n):
            uu = U[-1] - tan[i] * np.dot(U[-1], tan[i])
            if np.linalg.norm(uu) < 1e-9:
                uu, _ = _perp(tan[i])
            U.append(_unit(uu))
        U = np.asarray(U)
        V = np.cross(tan, U)
        t = np.linspace(0.0, 2 * math.pi, segs + 1)
        rings = np.cos(t)[None, :, None] * U[:, None, :] + np.sin(t)[None, :, None] * V[:, None, :]
        P = pts[:, None, :] + rings * rad[:, None, None]
        if closed:
            P = np.concatenate([P, P[:1]], 0)
            rings = np.concatenate([rings, rings[:1]], 0)
        s = np.concatenate([[0.0], np.cumsum(np.linalg.norm(np.diff(P[:, 0, :], axis=0), axis=1))])
        UV = np.stack(np.broadcast_arrays((t / (2 * math.pi))[None, :], (s * UV_M)[:, None]), -1)
        self._grid_raw(mat, P, rings, UV, flip=True)

    def _grid_raw(self, mat: str, P: np.ndarray, N: np.ndarray, UV: np.ndarray, flip: bool = False) -> None:
        rows, cols = P.shape[:2]
        r, c = np.meshgrid(np.arange(rows - 1), np.arange(cols - 1), indexing="ij")
        a = (r * cols + c).reshape(-1)
        b = a + 1
        d = a + cols
        e = d + 1
        # quad (a, b, e, d): row r -> r+1 is "v", col c -> c+1 is "u"; normal = (u x v) for flip=False
        I = np.stack([a, d, e, a, e, b], 1) if not flip else np.stack([a, b, e, a, e, d], 1)
        self.add(mat, P.reshape(-1, 3), N.reshape(-1, 3), UV.reshape(-1, 2), I.reshape(-1))

    def grid(self, mat: str, P: Any, UV: Any = None, orient: Any = None, flat: bool = False, double: bool = False) -> None:
        """Surface from a (rows, cols, 3) point grid. Normals from the grid gradient. `orient` is a
        point (normals face away from it), 'up'/'down', or None (as built). flat=True gives faceted
        triangles with face normals."""
        P = np.asarray(P, float)
        rows, cols = P.shape[:2]
        if UV is None:
            du = np.linalg.norm(np.diff(P, axis=1), axis=2)
            dv = np.linalg.norm(np.diff(P, axis=0), axis=2)
            uu = np.concatenate([np.zeros((rows, 1)), np.cumsum(du, 1)], 1)
            vv = np.concatenate([np.zeros((1, cols)), np.cumsum(dv, 0)], 0)
            UV = np.stack([uu, vv], -1) * UV_M
        UV = np.asarray(UV, float)
        gu = np.gradient(P, axis=1)
        gv = np.gradient(P, axis=0)
        N = np.cross(gv, gu)   # matches the winding of _grid_raw(flip=False): (a, d, e) = v then u
        bad = np.linalg.norm(N, axis=2) < 1e-12
        if bad.any():
            N[bad] = np.array([0.0, 1.0, 0.0])
        N = _unit(N)
        flip = False
        if orient is not None:
            if isinstance(orient, str):
                ref = np.array([0.0, 1.0 if orient == "up" else -1.0, 0.0])
                score = float(np.sum(N * ref))
            else:
                score = float(np.sum(N * (P - np.asarray(orient, float))))
            flip = score < 0
        if flip:
            N = -N
        if flat:
            self._grid_flat(mat, P, UV, flip)
        else:
            self._grid_raw(mat, P, N, UV, flip)
        if double:
            if flat:
                self._grid_flat(mat, P, UV, not flip)
            else:
                self._grid_raw(mat, P, -N, UV, not flip)

    def _grid_flat(self, mat: str, P: np.ndarray, UV: np.ndarray, flip: bool) -> None:
        rows, cols = P.shape[:2]
        A = P[:-1, :-1].reshape(-1, 3)
        B = P[:-1, 1:].reshape(-1, 3)
        D = P[1:, :-1].reshape(-1, 3)
        E = P[1:, 1:].reshape(-1, 3)
        uA, uB, uD, uE = (UV[:-1, :-1].reshape(-1, 2), UV[:-1, 1:].reshape(-1, 2), UV[1:, :-1].reshape(-1, 2), UV[1:, 1:].reshape(-1, 2))
        if not flip:
            t1, t2 = (A, D, E), (A, E, B)
            w1, w2 = (uA, uD, uE), (uA, uE, uB)
        else:
            t1, t2 = (A, B, E), (A, E, D)
            w1, w2 = (uA, uB, uE), (uA, uE, uD)
        for (p0, p1, p2), (q0, q1, q2) in ((t1, w1), (t2, w2)):
            Pt = np.stack([p0, p1, p2], 1)
            n = np.cross(Pt[:, 1] - Pt[:, 0], Pt[:, 2] - Pt[:, 0])
            keep = np.linalg.norm(n, axis=1) > 1e-12
            if not keep.any():
                continue
            Pt, n = Pt[keep], _unit(n[keep])
            Ut = np.stack([q0, q1, q2], 1)[keep]
            m = len(Pt)
            self.add(mat, Pt.reshape(-1, 3), np.repeat(n, 3, 0), Ut.reshape(-1, 2), np.arange(3 * m))

    def lathe(self, mat: str, profile, segs: int, a0: float = 0.0, a1: float = 2 * math.pi, center=(0.0, 0.0, 0.0),
              flat: bool = False) -> None:
        """Revolve [(r, y), ...] about the vertical axis through `center`; normals face outward."""
        pr = np.asarray(profile, float)
        t = np.linspace(a0, a1, segs + 1)
        c = np.asarray(center, float)
        P = np.stack([c[0] + pr[:, 0:1] * np.cos(t)[None, :], c[1] + np.repeat(pr[:, 1:2], len(t), 1),
                      c[2] + pr[:, 0:1] * np.sin(t)[None, :]], -1)
        axis_pts = np.stack([np.full(len(pr), c[0]), c[1] + pr[:, 1], np.full(len(pr), c[2])], -1)
        # orient per row against the axis point at the same height
        N_ref = np.repeat(axis_pts[:, None, :], len(t), 1)
        gu = np.gradient(P, axis=1)
        gv = np.gradient(P, axis=0) if len(pr) > 1 else np.zeros_like(P)
        N = np.cross(gv, gu)
        flip = float(np.sum(N * (P - N_ref))) < 0
        circ = np.cumsum(np.concatenate([[0.0], np.abs(np.diff(t))])) / (2 * math.pi)
        seg_len = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff(pr[:, 0]), np.diff(pr[:, 1])))])
        UV = np.stack(np.broadcast_arrays(circ[None, :], (seg_len * UV_M)[:, None]), -1)
        if flat:
            self._grid_flat(mat, P, UV, flip)
            return
        N = _unit(N)
        bad = ~np.isfinite(N).all(axis=2)
        N[bad] = 0.0
        self._grid_raw(mat, P, -N if flip else N, UV, flip)

    def prism(self, mat: str, poly, y0: float, y1: float, top: bool = True, bottom: bool = False, side_mat: str | None = None) -> None:
        """Vertical extrusion of a CCW (seen from +Y) XZ polygon [(x, z), ...]."""
        poly = np.asarray(poly, float)
        n = len(poly)
        q = poly * np.array([1.0, -1.0])
        if 0.5 * float(np.sum(q[:, 0] * np.roll(q[:, 1], -1) - np.roll(q[:, 0], -1) * q[:, 1])) < 0:
            poly = poly[::-1]
        sm = side_mat or mat
        for i in range(n):
            a, b = poly[i], poly[(i + 1) % n]
            self.quad(sm, (a[0], y0, a[1]), (b[0], y0, b[1]), (b[0], y1, b[1]), (a[0], y1, a[1]))
        tris = _earcut(poly[:, [0, 1]] * np.array([1.0, -1.0]))   # XZ seen from +Y: z points down the page
        for i, j, k in tris:
            if top:
                pa, pb, pc = poly[i], poly[j], poly[k]
                self.tri(mat, (pa[0], y1, pa[1]), (pb[0], y1, pb[1]), (pc[0], y1, pc[1]),
                         uv=((pa[0] * UV_M, pa[1] * UV_M), (pb[0] * UV_M, pb[1] * UV_M), (pc[0] * UV_M, pc[1] * UV_M)))
            if bottom:
                pa, pb, pc = poly[i], poly[k], poly[j]
                self.tri(mat, (pa[0], y0, pa[1]), (pb[0], y0, pb[1]), (pc[0], y0, pc[1]),
                         uv=((pa[0] * UV_M, pa[1] * UV_M), (pb[0] * UV_M, pb[1] * UV_M), (pc[0] * UV_M, pc[1] * UV_M)))

    def ellipsoid(self, mat: str, c, r, nu: int, nv: int, flat: bool = False, lat=(-math.pi / 2, math.pi / 2)) -> None:
        c = np.asarray(c, float)
        r = np.broadcast_to(np.asarray(r, float), (3,))
        la = np.linspace(lat[0], lat[1], nv + 1)
        lo = np.linspace(0.0, 2 * math.pi, nu + 1)
        P = np.stack([c[0] + r[0] * np.cos(la)[:, None] * np.cos(lo)[None, :],
                      c[1] + r[1] * np.sin(la)[:, None] * np.ones_like(lo)[None, :],
                      c[2] + r[2] * np.cos(la)[:, None] * np.sin(lo)[None, :]], -1)
        self.grid(mat, P, orient=c, flat=flat)


# =============================================================================================
# Sockets
# =============================================================================================

@dataclass
class Socket:
    name: str
    pos: tuple[float, float, float]
    dir: tuple[float, float, float]
    type: str = "spot"            # spot | point | camera
    fov_deg: float = 60.0
    lumens: float = 0.0
    color_k: float = 5700.0

    def matrix(self) -> np.ndarray:
        """Rotation whose local -Z is `dir` (glTF light / camera convention)."""
        z = -_unit(self.dir)
        up = np.array([0.0, 1.0, 0.0]) if abs(z[1]) < 0.95 else np.array([0.0, 0.0, 1.0])
        x = _unit(np.cross(up, z))
        y = np.cross(z, x)
        return np.stack([x, y, z], 1)


def _quat(R: np.ndarray) -> list[float]:
    m = R
    tr = m[0, 0] + m[1, 1] + m[2, 2]
    if tr > 0:
        s = math.sqrt(tr + 1.0) * 2
        w, x, y, z = 0.25 * s, (m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = math.sqrt(1.0 + m[0, 0] - m[1, 1] - m[2, 2]) * 2
        w, x, y, z = (m[2, 1] - m[1, 2]) / s, 0.25 * s, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s
    elif m[1, 1] > m[2, 2]:
        s = math.sqrt(1.0 + m[1, 1] - m[0, 0] - m[2, 2]) * 2
        w, x, y, z = (m[0, 2] - m[2, 0]) / s, (m[0, 1] + m[1, 0]) / s, 0.25 * s, (m[1, 2] + m[2, 1]) / s
    else:
        s = math.sqrt(1.0 + m[2, 2] - m[0, 0] - m[1, 1]) * 2
        w, x, y, z = (m[1, 0] - m[0, 1]) / s, (m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, 0.25 * s
    q = np.array([x, y, z, w])
    q /= np.linalg.norm(q)
    return [round(float(v), 7) for v in q]


def _kelvin_rgb(k: float) -> list[float]:
    """Approximate linear RGB of a black body (Tanner Helland fit), normalised to max 1."""
    t = k / 100.0
    r = 255.0 if t <= 66 else 329.698727446 * ((t - 60) ** -0.1332047592)
    g = 99.4708025861 * math.log(t) - 161.1195681661 if t <= 66 else 288.1221695283 * ((t - 60) ** -0.0755148492)
    b = 255.0 if t >= 66 else (0.0 if t <= 19 else 138.5177312231 * math.log(t - 10) - 305.0447927307)
    rgb = np.clip(np.array([r, g, b]) / 255.0, 0, 1) ** 2.2
    return [round(float(v), 4) for v in rgb / rgb.max()]


# =============================================================================================
# GLB writer
# =============================================================================================

def write_glb(path: Path, name: str, lods: list[Mesh], sockets: list[Socket], extras: dict[str, Any],
              coverage: list[float]) -> dict[str, Any]:
    mats_used: list[str] = []
    for m in lods:
        for k in sorted(m.parts):
            if k not in mats_used:
                mats_used.append(k)
    mat_index = {k: i for i, k in enumerate(mats_used)}
    doc: dict[str, Any] = {
        "asset": {"version": "2.0", "generator": GENERATOR, "extras": {"kit": name}},
        "scene": 0, "scenes": [{"name": name, "nodes": [0]}],
        "nodes": [], "meshes": [], "materials": [], "accessors": [], "bufferViews": [], "buffers": [],
    }
    blob = bytearray()
    def view(data: bytes, target: int) -> int:
        while len(blob) % 4:
            blob.append(0)
        off = len(blob)
        blob.extend(data)
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target:
            bv["target"] = target
        doc["bufferViews"].append(bv)
        return len(doc["bufferViews"]) - 1

    def accessor(arr: np.ndarray, kind: str, comp: int, target: int, minmax: bool = False) -> int:
        bv = view(arr.tobytes(), target)
        a: dict[str, Any] = {"bufferView": bv, "componentType": comp, "count": int(arr.shape[0]), "type": kind}
        if minmax:
            a["min"] = [float(v) for v in arr.min(axis=0)]
            a["max"] = [float(v) for v in arr.max(axis=0)]
        doc["accessors"].append(a)
        return len(doc["accessors"]) - 1

    images: dict[str, int] = {}

    def texture(path: Path) -> int:
        """Embed an image file (PNG/JPEG) once; returns the glTF texture index."""
        key = str(Path(path).resolve())
        if key not in images:
            data = Path(path).read_bytes()
            mime = "image/png" if data[:4] == b"\x89PNG" else "image/jpeg"
            doc.setdefault("samplers", [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}])
            doc.setdefault("images", []).append({"name": Path(path).stem, "mimeType": mime, "bufferView": view(data, 0)})
            doc.setdefault("textures", []).append({"sampler": 0, "source": len(doc["images"]) - 1})
            images[key] = len(doc["textures"]) - 1
        return images[key]

    for k in mats_used:
        spec = MATERIALS[k]
        pbr: dict[str, Any] = {"baseColorFactor": [round(float(c), 4) for c in spec["color"]] + [1.0],
                               "metallicFactor": float(spec.get("metal", 0.0)), "roughnessFactor": float(spec.get("rough", 0.6))}
        md: dict[str, Any] = {"name": f"M_{k}", "pbrMetallicRoughness": pbr, "doubleSided": bool(spec.get("double", False))}
        if spec.get("texture"):
            pbr["baseColorTexture"] = {"index": texture(spec["texture"])}
        if spec.get("normal_texture"):
            md["normalTexture"] = {"index": texture(spec["normal_texture"]), "scale": 1.0}
        if spec.get("alpha"):
            md["alphaMode"] = spec["alpha"]
            if spec["alpha"] == "MASK":
                md["alphaCutoff"] = float(spec.get("cutoff", 0.25))
        if spec.get("emissive"):
            md["emissiveFactor"] = [round(float(c), 4) for c in spec["emissive"]]
        md["extras"] = {"venueMaterial": bool(spec.get("venue", False)), **dict(spec.get("extras", {}))}
        doc["materials"].append(md)

    mesh_ids = []
    for li, m in enumerate(lods):
        prims = []
        for mat, (P, N, UV, I) in m.merged().items():
            P32 = np.ascontiguousarray(P, dtype="<f4")
            N32 = np.ascontiguousarray(N, dtype="<f4")
            UV32 = np.ascontiguousarray(UV, dtype="<f4")
            if len(P32) < 65536:
                I_arr, comp = np.ascontiguousarray(I, dtype="<u2"), 5123
            else:
                I_arr, comp = np.ascontiguousarray(I, dtype="<u4"), 5125
            prims.append({
                "attributes": {
                    "POSITION": accessor(P32, "VEC3", 5126, 34962, True),
                    "NORMAL": accessor(N32, "VEC3", 5126, 34962),
                    "TEXCOORD_0": accessor(UV32, "VEC2", 5126, 34962),
                },
                "indices": accessor(I_arr, "SCALAR", comp, 34963),
                "material": mat_index[mat],
                "mode": 4,
            })
        doc["meshes"].append({"name": f"{name}_LOD{li}", "primitives": prims})
        mesh_ids.append(len(doc["meshes"]) - 1)

    root: dict[str, Any] = {"name": name, "mesh": mesh_ids[0], "extras": dict(extras, MSFT_screencoverage=coverage[:len(lods)])}
    doc["nodes"].append(root)
    lod_nodes = []
    for li in range(1, len(lods)):
        doc["nodes"].append({"name": f"{name}_LOD{li}", "mesh": mesh_ids[li]})
        lod_nodes.append(len(doc["nodes"]) - 1)
    if lod_nodes:
        root["extensions"] = {"MSFT_lod": {"ids": lod_nodes}}
        doc.setdefault("extensionsUsed", []).append("MSFT_lod")
    lights = []
    children = []
    for s in sockets:
        node: dict[str, Any] = {"name": s.name, "translation": [round(float(v), 5) for v in s.pos],
                                "rotation": _quat(s.matrix()),
                                "extras": {"type": s.type, "dir": [round(float(v), 5) for v in _unit(s.dir)], "fov_deg": s.fov_deg,
                                           "lumens": s.lumens, "color_k": s.color_k}}
        if s.type in ("spot", "point") and s.lumens > 0:
            half = math.radians(0.5 * s.fov_deg)
            if s.type == "spot":
                cd = s.lumens / (2 * math.pi * (1 - math.cos(half)))
                light = {"type": "spot", "name": s.name, "color": _kelvin_rgb(s.color_k), "intensity": round(cd, 1),
                         "spot": {"innerConeAngle": round(half * 0.7, 5), "outerConeAngle": round(half, 5)}}
            else:
                light = {"type": "point", "name": s.name, "color": _kelvin_rgb(s.color_k), "intensity": round(s.lumens / (4 * math.pi), 1)}
            lights.append(light)
            node["extensions"] = {"KHR_lights_punctual": {"light": len(lights) - 1}}
        doc["nodes"].append(node)
        children.append(len(doc["nodes"]) - 1)
    if children:
        root["children"] = children
    if lights:
        doc["extensions"] = {"KHR_lights_punctual": {"lights": lights}}
        doc.setdefault("extensionsUsed", []).append("KHR_lights_punctual")
    while len(blob) % 4:
        blob.append(0)
    doc["buffers"].append({"byteLength": len(blob)})
    js = json.dumps(doc, separators=(",", ":"), sort_keys=False).encode("utf-8")
    js += b" " * ((4 - len(js) % 4) % 4)
    total = 12 + 8 + len(js) + 8 + len(blob)
    out = struct.pack("<4sII", b"glTF", 2, total) + struct.pack("<I4s", len(js), b"JSON") + js + struct.pack("<I4s", len(blob), b"BIN\x00") + bytes(blob)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".glb.tmp")
    tmp.write_bytes(out)
    tmp.replace(path)
    return {"bytes": len(out), "sha256": hashlib.sha256(out).hexdigest()}


# =============================================================================================
# Shared building blocks
# =============================================================================================

def railing(m: Mesh, p0, p1, h: float = 1.1, lod: int = 0, post_every: float = 2.0, mat: str = "Steel") -> None:
    p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
    L = float(np.linalg.norm(p1 - p0))
    if lod >= 2 or L < 0.2:
        return
    segs = 6 if lod == 0 else 4
    up = np.array([0.0, h, 0.0])
    m.tube(mat, p0 + up, p1 + up, 0.025, segs=segs)
    if lod == 0:
        m.tube(mat, p0 + up * 0.5, p1 + up * 0.5, 0.015, segs=4)
    n = max(1, int(round(L / post_every)))
    for k in range(n + 1):
        q = p0 + (p1 - p0) * (k / n)
        m.tube(mat, q, q + up, 0.022, segs=segs if lod == 0 else 3)


def ladder(m: Mesh, base, top_y: float, facing=(0.0, 0.0, 1.0), lod: int = 0, width: float = 0.45) -> None:
    if lod >= 2:
        return
    base = np.asarray(base, float)
    f = _unit(np.asarray(facing, float))
    side = _unit(np.cross([0.0, 1.0, 0.0], f)) * (width / 2)
    h = top_y - base[1]
    for sgn in (-1, 1):
        m.tube("Steel", base + side * sgn, base + side * sgn + [0, h, 0], 0.025, segs=4)
    if lod == 0:
        for k in range(1, int(h / 0.3)):
            y = base + [0, k * 0.3, 0]
            m.tube("Steel", y - side, y + side, 0.012, segs=3)


def lattice_mast(m: Mesh, base, top, width: float, lod: int, mat: str = "Steel", panel: float = 1.5) -> None:
    """Square lattice mast (4 legs, ledgers, diagonals) from base to top (vertical)."""
    base, top = np.asarray(base, float), np.asarray(top, float)
    h = float(top[1] - base[1])
    hw = width / 2
    corners = [np.array(c) for c in ((-hw, 0, -hw), (hw, 0, -hw), (hw, 0, hw), (-hw, 0, hw))]
    segs = (6, 4, 3)[lod]
    rl = 0.05 if width < 2 else 0.08
    for c in corners:
        m.tube(mat, base + c, base + c + [0, h, 0], rl, segs=segs)
    if lod >= 2:
        return
    n = max(1, int(round(h / panel)))
    for k in range(n + 1):
        y = base + [0, h * k / n, 0]
        for i in range(4):
            m.tube(mat, y + corners[i], y + corners[(i + 1) % 4], rl * 0.6, segs=max(3, segs - 2))
        if k < n and lod == 0:
            y1 = base + [0, h * (k + 1) / n, 0]
            for i in range(4):
                a, b = (corners[i], corners[(i + 1) % 4]) if k % 2 == 0 else (corners[(i + 1) % 4], corners[i])
                m.tube(mat, y + a, y1 + b, rl * 0.45, segs=3)


# =============================================================================================
# Infrastructure kits
# =============================================================================================

GS_LEN, GS_ROWS, GS_TREAD, GS_RISE, GS_H0, GS_WALL, GS_BACK = 24.0, 16, 0.80, 0.42, 2.2, 0.30, 1.6
GS_DEPTH = GS_ROWS * GS_TREAD + GS_WALL + GS_BACK
GS_AISLES = (-6.0, 6.0)


def _gs_row_front(i: int) -> float:
    """x of the front (track-side) edge of row i's tread (front of the module is +X)."""
    return GS_DEPTH / 2 - GS_WALL - i * GS_TREAD


def _gs_row_y(i: int) -> float:
    return GS_H0 + i * GS_RISE


def grandstand_base(m: Mesh, lod: int) -> dict[str, float]:
    """Tiered, open grandstand module: 24 m along Z, 16 rows, front (track side) +X."""
    L, hl = GS_LEN, GS_LEN / 2
    xf = GS_DEPTH / 2
    xb = -GS_DEPTH / 2
    y_top = _gs_row_y(GS_ROWS - 1)
    # Front fascia wall + parapet, hoarding band on its face (generic boards, no text)
    m.box_minmax("Concrete", (xf - GS_WALL, 0.0, -hl), (xf, GS_H0 + 1.0, hl), faces="+x-x+y-z+z")
    if lod < 2:
        m.quad("SponsorBoard", (xf + 0.01, 0.35, hl), (xf + 0.01, 0.35, -hl), (xf + 0.01, 1.25, -hl), (xf + 0.01, 1.25, hl),
               uv=((0, 0), (L / 14.0, 0), (L / 14.0, 1), (0, 1)))
    if lod >= 2:
        # Massing: one stepped wedge
        prof = [(xf - GS_WALL, GS_H0), (xb, y_top)]
        a, b = prof
        m.quad("Concrete", (a[0], a[1], hl), (a[0], a[1], -hl), (b[0], b[1], -hl), (b[0], b[1], hl))
        m.quad("Concrete", (b[0], 0, -hl), (b[0], 0, hl), (b[0], b[1], hl), (b[0], b[1], -hl))
        for z, sgn in ((hl, 1), (-hl, -1)):
            pts = [(a[0], 0.0), (a[0], a[1]), (b[0], b[1]), (b[0], 0.0)]
            q = [(p[0], p[1], z) for p in pts]
            if sgn > 0:
                m.quad("Concrete", q[3], q[0], q[1], q[2])
            else:
                m.quad("Concrete", q[0], q[3], q[2], q[1])
        return {"y_top": y_top, "x_back": xb}
    # Terraces: tread + riser per row
    for i in range(GS_ROWS):
        x1 = _gs_row_front(i)
        x0 = x1 - GS_TREAD if i < GS_ROWS - 1 else xb
        y = _gs_row_y(i)
        m.quad("Concrete", (x0, y, -hl), (x0, y, hl), (x1, y, hl), (x1, y, -hl), uv_m=UV_M)
        y_lo = _gs_row_y(i - 1) if i > 0 else GS_H0
        if i > 0:
            m.quad("Concrete", (x1, y_lo, hl), (x1, y_lo, -hl), (x1, y, -hl), (x1, y, hl))
    # Underside soffit (sloped, facing down), back wall, stepped end walls down to the soffit
    xs0 = xf - GS_WALL

    def soffit(x: float) -> float:
        return GS_H0 - 0.35 + (xs0 - x) * (y_top - GS_H0) / (xs0 - xb)

    m.quad("Concrete", (xs0, soffit(xs0), -hl), (xs0, soffit(xs0), hl), (xb, soffit(xb), hl), (xb, soffit(xb), -hl))
    m.quad("Concrete", (xb, y_top - 0.35, -hl), (xb, y_top - 0.35, hl), (xb, y_top, hl), (xb, y_top, -hl))
    for z, sgn in ((hl, 1.0), (-hl, -1.0)):
        for i in range(GS_ROWS):
            x1 = _gs_row_front(i)
            x0 = x1 - GS_TREAD if i < GS_ROWS - 1 else xb
            y_hi = _gs_row_y(i) + 0.15
            q = [(x0, soffit(x0), z), (x1, soffit(x1), z), (x1, y_hi, z), (x0, y_hi, z)]
            if sgn > 0:
                m.quad("Concrete", *q)
            else:
                m.quad("Concrete", q[1], q[0], q[3], q[2])
    # Raker beams and columns under the stand
    for z in (-11.4, -6.0, 0.0, 6.0, 11.4):
        m.beam("Steel", (xs0, soffit(xs0) - 0.3, z), (xb, soffit(xb) - 0.3, z), 0.3, 0.6)
        for xc in (xb + 0.3, 0.0):
            m.tube("Steel", (xc, 0.0, z), (xc, soffit(xc) - 0.6, z), 0.18, segs=(8, 6, 4)[lod])
    # Back windscreen railing and front handrail
    railing(m, (xb + 0.1, y_top, -hl), (xb + 0.1, y_top, hl), 1.1, lod)
    railing(m, (xf - GS_WALL / 2, GS_H0 + 1.0, -hl), (xf - GS_WALL / 2, GS_H0 + 1.0, hl), 0.15, lod, post_every=3.0)
    # Aisle steps and handrails
    for za in GS_AISLES:
        for i in range(1, GS_ROWS):
            x1 = _gs_row_front(i)
            y0 = _gs_row_y(i - 1)
            m.box_minmax("Concrete", (x1, y0, za - 0.55), (x1 + GS_TREAD / 2, y0 + GS_RISE / 2, za + 0.55), faces="+x+y-z+z")
        if lod == 0:
            pts = [(_gs_row_front(i) - GS_TREAD / 2, _gs_row_y(i) + 0.95, za) for i in range(GS_ROWS)]
            m.sweep("Steel", pts, 0.022, segs=6)
    # Seats
    seat_z = np.arange(-hl + 0.5, hl - 0.25, 0.5)
    seat_z = seat_z[np.min(np.abs(seat_z[:, None] - np.asarray(GS_AISLES)[None, :]), axis=1) > 0.7]
    for i in range(GS_ROWS):
        xr = _gs_row_front(i)
        y = _gs_row_y(i)
        xs0, xs1, xbk = xr - 0.74, xr - 0.36, xr - 0.76
        if lod == 0:
            for z in seat_z:
                z0, z1 = z - 0.22, z + 0.22
                m.quad("SeatPlastic", (xs0, y + 0.42, z0), (xs0, y + 0.42, z1), (xs1, y + 0.44, z1), (xs1, y + 0.44, z0))
                m.quad("SeatPlastic", (xs1, y + 0.18, z1), (xs1, y + 0.18, z0), (xs1, y + 0.44, z0), (xs1, y + 0.44, z1))
                m.quad("SeatPlastic", (xbk, y + 0.40, z1), (xbk, y + 0.40, z0), (xbk - 0.05, y + 0.86, z0), (xbk - 0.05, y + 0.86, z1))
                m.quad("SeatPlastic", (xbk - 0.06, y + 0.40, z0), (xbk - 0.06, y + 0.40, z1), (xbk - 0.11, y + 0.86, z1), (xbk - 0.11, y + 0.86, z0))
        else:
            edges = [-hl + 0.25, GS_AISLES[0] - 0.7, GS_AISLES[0] + 0.7, GS_AISLES[1] - 0.7, GS_AISLES[1] + 0.7, hl - 0.25]
            for z0, z1 in zip(edges[0::2], edges[1::2]):
                m.quad("SeatPlastic", (xs0, y + 0.42, z0), (xs0, y + 0.42, z1), (xs1, y + 0.44, z1), (xs1, y + 0.44, z0))
                m.quad("SeatPlastic", (xbk, y + 0.40, z1), (xbk, y + 0.40, z0), (xbk - 0.05, y + 0.86, z0), (xbk - 0.05, y + 0.86, z1))
    return {"y_top": y_top, "x_back": xb}


def grandstand_tiered(m: Mesh, lod: int) -> list[Socket]:
    grandstand_base(m, lod)
    return []


def grandstand_roofed(m: Mesh, lod: int) -> list[Socket]:
    info = grandstand_base(m, lod)
    hl = GS_LEN / 2
    xb, xf = info["x_back"], GS_DEPTH / 2
    y_back = info["y_top"] + 4.5
    y_front = y_back + 1.0
    x_col = xb - 0.4
    x_tip = xf + 1.5
    # Roof deck (sheeting on top, painted soffit below)
    if lod < 2:
        m.quad("Steel", (x_col - 0.4, y_back + 0.25, -hl), (x_col - 0.4, y_back + 0.25, hl), (x_tip, y_front + 0.25, hl), (x_tip, y_front + 0.25, -hl))
        m.quad("PaintWhite", (x_col - 0.4, y_back, hl), (x_col - 0.4, y_back, -hl), (x_tip, y_front, -hl), (x_tip, y_front, hl))
        m.quad("PaintWhite", (x_tip, y_front, hl), (x_tip, y_front, -hl), (x_tip, y_front + 0.25, -hl), (x_tip, y_front + 0.25, hl))
    else:
        m.quad("Steel", (x_col - 0.4, y_back + 0.25, -hl), (x_col - 0.4, y_back + 0.25, hl), (x_tip, y_front + 0.25, hl), (x_tip, y_front + 0.25, -hl))
        m.quad("PaintWhite", (x_col - 0.4, y_back, hl), (x_col - 0.4, y_back, -hl), (x_tip, y_front, -hl), (x_tip, y_front, hl))
    cols = (-9.0, -3.0, 3.0, 9.0) if lod < 2 else (-9.0, 9.0)
    for z in cols:
        m.tube("Steel", (x_col, 0.0, z), (x_col, y_back, z), 0.28, segs=(10, 6, 4)[lod])
        if lod < 2:
            # tapered cantilever girder (two beams: top chord, raking bottom chord)
            m.beam("PaintWhite", (x_col, y_back + 0.1, z), (x_tip, y_front + 0.1, z), 0.25, 0.25)
            m.beam("PaintWhite", (x_col, y_back - 1.2, z), (x_tip - 0.5, y_front - 0.05, z), 0.22, 0.22)
            if lod == 0:
                for k in range(1, 8):
                    t0, t1 = (k - 1) / 8, k / 8
                    pa = np.array([x_col + (x_tip - x_col) * t0, 0, z])
                    pb = np.array([x_col + (x_tip - x_col) * t1, 0, z])
                    ya = y_back + 0.1 + (y_front - y_back) * t0
                    yb_low = (y_back - 1.2) + ((y_front - 0.05) - (y_back - 1.2)) * t1
                    m.tube("PaintWhite", pa + [0, ya, 0], pb + [0, yb_low, 0], 0.05, segs=4)
    # Wind screen behind the top row
    if lod < 2:
        m.quad("GlassDark", (xb - 0.05, info["y_top"] + 1.1, -hl), (xb - 0.05, info["y_top"] + 1.1, hl), (xb - 0.05, y_back, hl), (xb - 0.05, y_back, -hl))
    return []


def grandstand_membrane(m: Mesh, lod: int) -> list[Socket]:
    info = grandstand_base(m, lod)
    hl = GS_LEN / 2
    xb, xf = info["x_back"], GS_DEPTH / 2
    x_m = xb - 0.8
    mast_h = info["y_top"] + 9.5
    y_hi = info["y_top"] + 7.0
    y_lo = info["y_top"] + 4.0
    x_tip = xf + 1.0
    masts = (-hl, 0.0, hl)
    nu, nv = ((16, 12), (8, 6), (2, 2))[lod]
    for z0, z1 in zip(masts[:-1], masts[1:]):
        u = np.linspace(0, 1, nu + 1)          # along X (back -> front)
        v = np.linspace(0, 1, nv + 1)          # along Z (mast -> mast)
        U, V = np.meshgrid(u, v, indexing="xy")
        X = x_m + (x_tip - x_m) * U
        Z = z0 + (z1 - z0) * V
        Y = y_hi + (y_lo - y_hi) * U - 1.2 * (4 * U * (1 - U)) + 1.6 * (4 * V * (1 - V)) * U   # anticlastic saddle
        m.grid("StadiumRoof", np.stack([X, Y, Z], -1), orient="up", double=(lod == 0))
        if lod < 2:
            edge = np.stack([X[:, -1], Y[:, -1], Z[:, -1]], -1)
            m.sweep("Steel", edge, 0.04, segs=(6, 4, 3)[lod])
    for z in masts:
        m.tube("Steel", (x_m, 0.0, z), (x_m, mast_h, z), 0.32, 0.2, segs=(10, 6, 4)[lod])
        if lod < 2:
            m.tube("Steel", (x_m, mast_h - 0.2, z), (x_m, y_hi, z), 0.03, segs=4)
            m.tube("Steel", (x_m, mast_h - 0.2, z), (x_tip, y_lo, z), 0.03, segs=4)
            m.tube("Steel", (x_m, mast_h - 0.2, z), (x_m - 6.0, 0.0, z), 0.04, segs=4)
            m.box("Concrete", (x_m - 6.0, 0.3, z), (0.8, 0.6, 0.8))
    return []


def pit_garage_bay(m: Mesh, lod: int) -> list[Socket]:
    """One pit garage bay: 8 m wide (Z), 20 m deep (X), front opening to the pit lane at +X."""
    W, D, H1, H2 = 8.0, 20.0, 5.5, 10.0
    hw, hd = W / 2, D / 2
    door_hw, door_h = 3.5, 4.5
    # Floor, ceiling, roof
    m.box_minmax("Concrete", (-hd, 0.0, -hw), (hd, 0.08, hw), faces="+y+x")
    m.box_minmax("Concrete", (-hd, H2 - 0.5, -hw), (hd + 0.6, H2, hw), faces="+y-y+x")
    m.box_minmax("Concrete", (-hd, H1 - 0.35, -hw), (hd, H1, hw), faces="+y-y" if lod < 2 else "-y")
    # Party walls (shared with the next bay) and back wall
    for sgn in (-1, 1):
        za, zb = sorted((sgn * hw, sgn * (hw - 0.2)))
        m.box_minmax("PaintWhite", (-hd, 0.0, za), (hd, H2 - 0.5, zb), faces="+z-z+x" if lod < 2 else "+z-z")
    m.box_minmax("PaintWhite", (-hd, 0.0, -hw), (-hd + 0.25, H2 - 0.5, hw), faces="+x-x")
    # Front: lintel, pilasters, upper glazing with mullions, balcony
    m.box_minmax("Concrete", (hd - 0.3, door_h, -hw), (hd, H1, hw), faces="+x-x-y")
    for sgn in (-1, 1):
        m.box_minmax("Concrete", (hd - 0.3, 0.0, sgn * door_hw), (hd, door_h, sgn * hw), faces="+x-x+z-z" if lod < 2 else "+x")
    m.quad("GlassDark", (hd, H1, hw), (hd, H1, -hw), (hd, H2 - 0.5, -hw), (hd, H2 - 0.5, hw))
    if lod < 2:
        for z in np.linspace(-hw, hw, 7):
            m.box("Aluminium", (hd + 0.05, (H1 + H2 - 0.5) / 2, z), (0.1, H2 - 0.5 - H1, 0.08))
        m.box_minmax("Concrete", (hd, H1 - 0.25, -hw), (hd + 1.6, H1, hw), faces="+y-y+x")
        m.quad("GlassDark", (hd + 1.55, H1, hw), (hd + 1.55, H1, -hw), (hd + 1.55, H1 + 1.1, -hw), (hd + 1.55, H1 + 1.1, hw), double=True)
        # Roller shutter, two thirds open
        for k in range(8 if lod == 0 else 2):
            y0 = door_h - 1.4 + k * (1.4 / (8 if lod == 0 else 2))
            m.box("Aluminium", (hd - 0.35, y0 + 0.08, 0.0), (0.06, 1.4 / (8 if lod == 0 else 2) - 0.02, 2 * door_hw))
    # Parapet
    m.box_minmax("Concrete", (hd + 0.4, H2, -hw), (hd + 0.6, H2 + 0.6, hw), faces="+x-x+y")
    if lod == 0:
        # Interior: tyre racks, work benches, light panels
        for z in (-3.0, 3.0):
            for k in range(4):
                for j in range(2):
                    c = np.array([-hd + 1.2 + j * 0.7, 0.45 + k * 0.62, z])
                    m.tube("Rubber", c + [0, 0, -0.17], c + [0, 0, 0.17], 0.33, segs=12, cap0=True, cap1=True)
            m.box("PaintGrey", (-6.0, 0.45, z * 1.1), (3.0, 0.9, 0.8))
        for x in (-6.0, 0.0, 6.0):
            m.box("LEDPanel", (x, H1 - 0.4, 0.0), (1.2, 0.06, 0.6))
    return [Socket("SOCKET_Light_00", (-4.0, H1 - 0.45, 0.0), (0.0, -1.0, 0.0), "spot", 120.0, 8000.0, 5000.0),
            Socket("SOCKET_Light_01", (4.0, H1 - 0.45, 0.0), (0.0, -1.0, 0.0), "spot", 120.0, 8000.0, 5000.0)]


def pit_wall_module(m: Mesh, lod: int) -> list[Socket]:
    """10 m of pit wall: 1.2 m concrete wall, debris fence, team stand on the pit-lane side (-X)."""
    L = 10.0
    hl = L / 2
    m.box_minmax("Concrete", (-0.3, 0.0, -hl), (0.3, 1.2, hl), faces="+x-x+y")
    if lod < 2:
        m.quad("SponsorBoard", (0.31, 0.15, hl), (0.31, 0.15, -hl), (0.31, 1.05, -hl), (0.31, 1.05, hl),
               uv=((0, 0), (L / 14.0, 0), (L / 14.0, 1), (0, 1)))
    # Debris fence on the wall
    posts = np.linspace(-hl, hl, 4)
    for z in posts:
        if lod < 2:
            m.box("Steel", (0.0, 1.2 + 1.5, z), (0.12, 3.0, 0.12))
            m.beam("Steel", (0.0, 4.2, z), (0.5, 4.75, z), 0.12, 0.12)
    m.quad("CatchFence", (0.0, 1.2, hl), (0.0, 1.2, -hl), (0.0, 4.2, -hl), (0.0, 4.2, hl),
           uv=((0, 0), (L * FENCE_U_M, 0), (L * FENCE_U_M, 3.0 / 2.45), (0, 3.0 / 2.45)), double=True)
    m.quad("CatchFence", (0.0, 4.2, hl), (0.0, 4.2, -hl), (0.5, 4.75, -hl), (0.5, 4.75, hl),
           uv=((0, 0), (L * FENCE_U_M, 0), (L * FENCE_U_M, 0.3), (0, 0.3)), double=True)
    if lod < 2:
        for y in ((1.8, 2.6, 3.4, 4.15) if lod == 0 else (2.6, 4.15)):
            m.tube("Steel", (0.02, y, -hl), (0.02, y, hl), 0.012, segs=4)
    # Team stand: platform, desk, monitors, chairs, roof
    x0, x1 = -3.6, -0.4
    yp = 1.0
    m.box_minmax("Aluminium", (x0, yp - 0.12, -hl + 0.6), (x1, yp, hl - 0.6), faces="+y-y+x-x+z-z")
    if lod < 2:
        for x in (x0 + 0.2, x1 - 0.2):
            for z in (-hl + 0.8, 0.0, hl - 0.8):
                m.tube("Steel", (x, 0.0, z), (x, yp - 0.12, z), 0.05, segs=(6, 4, 3)[lod])
        m.box_minmax("PaintGrey", (x1 - 0.55, yp, -hl + 0.8), (x1, yp + 1.0, hl - 0.8))
        for k in range(6):
            z = -hl + 1.4 + k * (L - 2.8) / 5
            m.beam("GlassDark", (x1 - 0.35, yp + 1.0, z), (x1 - 0.2, yp + 1.45, z), 0.6, 0.05, up=(-1, 0, 0))
            if lod == 0:
                m.box("PaintGrey", (x1 - 1.2, yp + 0.55, z), (0.5, 0.1, 0.5))
                m.box("PaintGrey", (x1 - 1.45, yp + 0.9, z), (0.08, 0.7, 0.5))
                m.tube("Steel", (x1 - 1.2, yp, z), (x1 - 1.2, yp + 0.5, z), 0.03, segs=4)
        railing(m, (x0, yp, -hl + 0.6), (x0, yp, hl - 0.6), 1.0, lod)
        for z in (-hl + 0.7, hl - 0.7):
            m.tube("Steel", (x0 + 0.1, yp, z), (x0 + 0.1, 3.4, z), 0.06, segs=(6, 4, 3)[lod])
            m.tube("Steel", (x1 - 0.1, yp, z), (x1 - 0.1, 3.4, z), 0.06, segs=(6, 4, 3)[lod])
        # steps at the -Z end
        for k in range(4):
            m.box("Aluminium", (x0 + 0.9, 0.12 + k * 0.25, -hl + 0.35), (1.2, 0.05, 0.3))
    m.box_minmax("PaintGrey", (x0 - 0.2, 3.4, -hl + 0.5), (x1 + 0.6, 3.55, hl - 0.5), faces="+y-y+x-x+z-z")
    return []


def race_control_tower(m: Mesh, lod: int) -> list[Socket]:
    """Race control: 3-storey podium, core, glazed control room with inclined glass, antenna (28 m)."""
    seg = (16, 8, 8)[lod]
    m.box_minmax("Concrete", (-7.0, 0.0, -7.0), (7.0, 11.0, 7.0), faces="+x-x+y+z-z")
    if lod < 2:
        for y0 in (1.0, 4.6, 8.2):
            for face in (1, -1):
                m.quad("GlassDark", (7.01 * face, y0, 6.5 * face), (7.01 * face, y0, -6.5 * face), (7.01 * face, y0 + 2.3, -6.5 * face), (7.01 * face, y0 + 2.3, 6.5 * face))
                m.quad("GlassDark", (-6.5 * face, y0, 7.01 * face), (6.5 * face, y0, 7.01 * face), (6.5 * face, y0 + 2.3, 7.01 * face), (-6.5 * face, y0 + 2.3, 7.01 * face))
    m.box_minmax("Concrete", (-2.8, 11.0, -2.8), (2.8, 18.0, 2.8), faces="+x-x+z-z")
    a0 = math.pi / seg
    m.lathe("Concrete", [(0.0, 18.0), (6.2, 18.0), (6.2, 18.4)], seg, a0, a0 + 2 * math.pi)
    m.lathe("GlassDark", [(6.2, 18.4), (7.4, 22.2)], seg, a0, a0 + 2 * math.pi, flat=True)
    m.lathe("Concrete", [(7.4, 22.2), (7.8, 22.3), (7.8, 23.0), (0.0, 23.0)], seg, a0, a0 + 2 * math.pi, flat=True)
    if lod < 2:
        for k in range(seg):
            a = a0 + 2 * math.pi * k / seg
            m.beam("Aluminium", (6.2 * math.cos(a), 18.4, 6.2 * math.sin(a)), (7.4 * math.cos(a), 22.2, 7.4 * math.sin(a)), 0.12, 0.12)
        railing(m, (-7.0, 11.0, 7.0), (7.0, 11.0, 7.0), 1.1, lod)
        railing(m, (7.0, 11.0, 7.0), (7.0, 11.0, -7.0), 1.1, lod)
    m.tube("Steel", (0.0, 23.0, 0.0), (0.0, 28.0, 0.0), 0.12, 0.05, segs=(6, 4, 3)[lod])
    if lod == 0:
        m.box("PaintGrey", (2.5, 23.6, 2.5), (1.2, 1.2, 1.2))
        m.disc("Steel", (-2.5, 24.2, -2.0), (0.4, 0.2, 1.0), 0.6, 12)
    return []


def marshal_post(m: Mesh, lod: int) -> list[Socket]:
    """Raised marshal post with a light panel (generic, no lettering). Front (+Z) faces the track."""
    yp = 1.0
    seg = (6, 4, 3)[lod]
    m.box_minmax("Aluminium", (-1.3, yp - 0.12, -1.1), (1.3, yp, 1.1))
    for x in (-1.2, 1.2):
        for z in (-1.0, 1.0):
            m.tube("Steel", (x, 0.0, z), (x, yp - 0.12, z), 0.05, segs=seg)
    # hut: back + side walls, roof with overhang towards the track
    m.box_minmax("PaintWhite", (-1.25, yp, -1.05), (1.25, yp + 2.3, -0.95))
    for sgn in (-1, 1):
        m.box_minmax("PaintWhite", (sgn * 1.25 - 0.05, yp, -1.0), (sgn * 1.25 + 0.05, yp + 2.3, 0.4))
    m.box_minmax("PaintWhite", (-1.4, yp + 2.3, -1.2), (1.4, yp + 2.45, 1.5))
    m.box_minmax("Concrete", (-1.25, yp, 0.9), (1.25, yp + 1.0, 1.05))
    # digital flag light panel on a post
    m.tube("Steel", (1.0, yp + 2.45, 0.9), (1.0, yp + 3.0, 0.9), 0.05, segs=seg)
    m.box_minmax("PaintGrey", (0.45, yp + 3.0, 0.85), (1.55, yp + 3.75, 1.0))
    m.quad("LEDPanel", (0.5, yp + 3.05, 1.01), (1.5, yp + 3.05, 1.01), (1.5, yp + 3.7, 1.01), (0.5, yp + 3.7, 1.01))
    if lod < 2:
        for k in range(4):
            m.box("Aluminium", (0.0, 0.12 + k * 0.22, -1.25 - 0.25 * k), (0.9, 0.05, 0.25))
        railing(m, (-1.3, yp, 1.05), (1.3, yp, 1.05), 1.0, lod)
    return [Socket("SOCKET_FlagPanel_00", (1.0, yp + 3.37, 1.05), (0.0, 0.0, 1.0), "point", 90.0, 1200.0, 6500.0)]


def tv_tower(m: Mesh, lod: int) -> list[Socket]:
    """Scaffold camera tower, platform at 12 m, umbrella canopy to 15 m. Camera faces +Z."""
    yp = 12.0
    lattice_mast(m, (0, 0, 0), (0, yp, 0), 2.5, lod, panel=2.0)
    m.box_minmax("Aluminium", (-1.6, yp, -1.6), (1.6, yp + 0.1, 1.6))
    if lod < 2:
        for (a, b) in (((-1.6, -1.6), (1.6, -1.6)), ((1.6, -1.6), (1.6, 1.6)), ((-1.6, 1.6), (-1.6, -1.6))):
            railing(m, (a[0], yp + 0.1, a[1]), (b[0], yp + 0.1, b[1]), 1.0, lod, post_every=1.6)
        ladder(m, (0.0, 0.0, -1.35), yp, facing=(0, 0, -1), lod=lod)
    # camera on tripod
    m.tube("Steel", (0.0, yp + 0.1, 0.6), (0.0, yp + 1.3, 0.6), 0.05, segs=(6, 4, 3)[lod])
    m.box("PaintGrey", (0.0, yp + 1.55, 0.75), (0.35, 0.4, 0.8))
    m.tube("PaintGrey", (0.0, yp + 1.55, 1.15), (0.0, yp + 1.55, 1.75), 0.14, 0.18, segs=(10, 6, 4)[lod], cap1=True)
    # umbrella canopy
    m.tube("Steel", (-0.8, yp + 0.1, -0.8), (-0.8, yp + 2.8, -0.8), 0.03, segs=4)
    m.lathe("PaintWhite", [(0.0, yp + 3.0), (1.9, yp + 2.5)], (12, 8, 6)[lod], center=(-0.8, 0.0, -0.8), flat=True)
    return [Socket("SOCKET_Camera_00", (0.0, yp + 1.55, 1.8), (0.0, -0.18, 1.0), "camera", 30.0)]


def tv_crane(m: Mesh, lod: int) -> list[Socket]:
    """Telescopic camera crane: base, turret, 18 m boom at 25 deg towards +Z, remote head."""
    seg = (12, 8, 4)[lod]
    m.box_minmax("PaintGrey", (-1.3, 0.0, -2.0), (1.3, 1.1, 2.0))
    if lod < 2:
        for x in (-1.3, 1.3):
            for z in (-1.4, 1.4):
                m.tube("Rubber", (x - 0.15 * np.sign(x), 0.4, z), (x + 0.15 * np.sign(x), 0.4, z), 0.4, segs=seg, cap0=True, cap1=True)
    m.tube("PaintGrey", (0, 1.1, 0), (0, 2.2, 0), 0.6, 0.5, segs=seg, cap1=True)
    pivot = np.array([0.0, 2.4, 0.0])
    el = math.radians(25.0)
    d = np.array([0.0, math.sin(el), math.cos(el)])
    tip = pivot + d * 18.0
    tail = pivot - d * 3.5
    widths = ((0.55, 0.0, 7.0), (0.42, 7.0, 13.0), (0.30, 13.0, 18.0))
    for w, a, b in widths:
        m.beam("Aluminium", pivot + d * a, pivot + d * b, w, w, up=(0, 1, 0))
    m.beam("Aluminium", tail, pivot, 0.5, 0.5)
    m.box("PaintGrey", tuple(tail + [0, -0.4, 0]), (1.0, 1.0, 1.0))
    m.tube("Steel", (0.0, 2.2, 0.3), pivot + d * 4.0 + [0, -0.3, 0], 0.08, segs=(6, 4, 3)[lod])
    # remote head: yoke + camera
    m.tube("PaintGrey", tip, tip + [0, -0.5, 0], 0.06, segs=(6, 4, 3)[lod])
    if lod < 2:
        m.sweep("PaintGrey", [tip + [-0.35, -0.5, 0], tip + [-0.35, -0.95, 0], tip + [0.35, -0.95, 0], tip + [0.35, -0.5, 0]], 0.04, segs=4)
    m.box("PaintGrey", tuple(tip + [0, -0.85, 0.05]), (0.3, 0.32, 0.6))
    m.tube("PaintGrey", tip + [0, -0.85, 0.35], tip + [0, -0.85, 0.7], 0.11, 0.14, segs=(10, 6, 4)[lod], cap1=True)
    return [Socket("SOCKET_Camera_00", tuple(tip + [0, -0.85, 0.72]), (0.0, -0.26, 1.0), "camera", 40.0)]


FLOOD_TILT = math.radians(55.0)


def floodlight_pole(m: Mesh, lod: int) -> tuple[list[Socket], None]:
    """22 m floodlight mast in the frame of environment.py's 'Floodlight' HISM prototype: head
    cantilevered towards +Z (the track), 2 x 4 LED fixtures aimed 55 deg below the horizon."""
    seg = (8, 8, 6)[lod]
    m.tube("Steel", (0, 0, 0), (0, 21.5, 0), 0.36, 0.18, segs=seg, cap1=True, a0=math.pi / seg)
    m.box("Concrete", (0.0, 0.25, 0.0), (1.4, 0.5, 1.4))
    # head frame
    m.box_minmax("Steel", (-2.3, 21.0, -0.2), (2.3, 21.25, 2.9))
    m.box_minmax("Steel", (-0.25, 20.4, -0.2), (0.25, 21.0, 0.4))
    sockets: list[Socket] = []
    tilt = FLOOD_TILT
    aim = np.array([0.0, -math.sin(tilt), math.cos(tilt)])
    k = 0
    for row, zc in enumerate((0.9, 2.2)):
        for col, xc in enumerate((-1.65, -0.55, 0.55, 1.65)):
            c = np.array([xc, 20.55 - 0.1 * row, zc])
            M = np.eye(4)
            M[:3, 3] = c
            # fixture frame: local -Z = aim
            z_ax = -aim
            x_ax = np.array([1.0, 0.0, 0.0])
            y_ax = np.cross(z_ax, x_ax)
            M[:3, 0], M[:3, 1], M[:3, 2] = x_ax, y_ax, z_ax
            with m.at(M):
                if lod < 2:
                    m.box("PaintGrey", (0, 0, 0.12), (0.9, 0.55, 0.24))
                    m.quad("FloodlightLED", (0.42, -0.25, -0.005), (-0.42, -0.25, -0.005), (-0.42, 0.25, -0.005), (0.42, 0.25, -0.005))
                    if lod == 0:
                        for sgn in (-1, 1):
                            m.box("Steel", (sgn * 0.47, 0.0, 0.1), (0.04, 0.3, 0.3))
                else:
                    m.quad("FloodlightLED", (0.45, -0.28, 0.0), (-0.45, -0.28, 0.0), (-0.45, 0.28, 0.0), (0.45, 0.28, 0.0))
            sockets.append(Socket(f"SOCKET_Light_{k:02d}", tuple(c + aim * 0.02), tuple(aim), "spot", 60.0, 120000.0, 5700.0))
            k += 1
    if lod < 2:
        ladder(m, (0.0, 0.5, -0.45), 20.4, facing=(0, 0, -1), lod=lod, width=0.4)
        m.tube("PaintGrey", (0.25, 0.5, 0.0), (0.2, 20.4, 0.0), 0.04, segs=4)
    return sockets


def tyre(m: Mesh, c, axis, lod: int, ro: float = 0.31, ri: float = 0.20, w: float = 0.21) -> None:
    """Car tyre as a rounded annulus around `axis` centred at c."""
    c = np.asarray(c, float)
    a = _unit(axis)
    u, v = _perp(a)
    segs = (12, 8, 6)[lod]
    nprof = (6, 4, 4)[lod]
    th = np.linspace(0, 2 * math.pi, nprof + 1)
    # profile ellipse in (radial, axial) around the mid radius
    rm, rr, ra = (ro + ri) / 2, (ro - ri) / 2, w / 2
    pr = np.stack([rm + rr * np.cos(th), ra * np.sin(th)], 1)
    t = np.linspace(0, 2 * math.pi, segs + 1)
    ring = np.cos(t)[None, :, None] * u + np.sin(t)[None, :, None] * v
    P = c + ring * pr[:, 0, None, None] + a * pr[:, 1, None, None]
    m.grid("Rubber", P, orient=c)


def tyre_wall(m: Mesh, lod: int) -> list[Socket]:
    """4 m tyre-wall module: 2 rows deep, 5 tyres high, belt-faced on the track side (+X)."""
    L, hl = 4.0, 2.0
    if lod >= 2:
        m.box_minmax("TyreWall", (-1.3, 0.0, -hl), (0.0, 1.1, hl))
        m.quad("Rubber", (0.02, 0.0, hl), (0.02, 0.0, -hl), (0.02, 1.1, -hl), (0.02, 1.1, hl))
        return []
    n_along = 6
    pitch = L / n_along
    for row in range(2):
        x = -0.33 - row * 0.64
        for k in range(n_along):
            z = -hl + pitch * (k + 0.5)
            for lvl in range(5):
                tyre(m, (x, 0.105 + lvl * 0.215, z), (0, 1, 0), lod)
    # conveyor belt facing with bolt strips
    m.quad("Rubber", (0.02, 0.0, hl), (0.02, 0.0, -hl), (0.02, 1.12, -hl), (0.02, 1.12, hl))
    m.quad("Rubber", (0.0, 1.12, -hl), (0.0, 1.12, hl), (0.02, 1.12, hl), (0.02, 1.12, -hl))
    if lod == 0:
        for z in np.linspace(-hl + 0.3, hl - 0.3, 7):
            m.box("Steel", (0.04, 0.56, z), (0.02, 1.0, 0.06))
    return []


def _stadium_plan(r: float, half: float, n: int) -> np.ndarray:
    """Stadium (obround) outline in XZ: semicircles of radius r centred at z = +-half."""
    pts = []
    for k in range(n + 1):
        a = math.pi * k / n
        pts.append((r * math.cos(a), half + r * math.sin(a)))
    for k in range(n + 1):
        a = math.pi + math.pi * k / n
        pts.append((r * math.cos(a), -half + r * math.sin(a)))
    return np.asarray(pts)


def tecpro_block(m: Mesh, lod: int) -> list[Socket]:
    """Energy-absorbing block: stadium plan 1.2 m (Z) x 0.62 m (X), 1.0 m high, chamfered top, two straps."""
    L, Wd, H, ch = 1.2, 0.62, 1.0, 0.06
    r = Wd / 2
    half = L / 2 - r
    n = (10, 6, 3)[lod]
    poly = _stadium_plan(r, half, n)
    inset = _stadium_plan(r - ch, half, n)
    m.prism("Tecpro", poly, 0.0, H - ch, top=False)
    q = poly * np.array([1.0, -1.0])
    if 0.5 * float(np.sum(q[:, 0] * np.roll(q[:, 1], -1) - np.roll(q[:, 0], -1) * q[:, 1])) < 0:
        poly, inset = poly[::-1], inset[::-1]
    for i in range(len(poly)):
        j = (i + 1) % len(poly)
        a0, b0, a1, b1 = poly[i], poly[j], inset[i], inset[j]
        m.quad("Tecpro", (a0[0], H - ch, a0[1]), (b0[0], H - ch, b0[1]), (b1[0], H, b1[1]), (a1[0], H, a1[1]))
    m.prism("Tecpro", inset, H, H, top=True)
    if lod < 2:
        band = _stadium_plan(r + 0.012, half, n)
        for y in (0.22, 0.72):
            m.prism("PaintGrey", band, y, y + 0.06, top=False)
    return []


def debris_fence_post(m: Mesh, lod: int) -> list[Socket]:
    """Steel catch-fence post, 4.0 m upright + 0.9 m cranked top towards the track (+X)."""
    m.box("Steel", (0.0, 0.01, 0.0), (0.5, 0.02, 0.5))
    if lod < 2:
        # I-section: two flanges + web
        for sgn in (-1, 1):
            m.box("Steel", (0.0, 2.0, sgn * 0.075), (0.16, 4.0, 0.012))
        m.box("Steel", (0.0, 2.0, 0.0), (0.012, 4.0, 0.15))
        m.beam("Steel", (0.0, 3.95, 0.0), (0.65, 4.6, 0.0), 0.15, 0.15, up=(-1, 1, 0))
        for y in (0.5, 1.5, 2.5, 3.5):
            m.box("PaintGrey", (0.09, y, 0.0), (0.04, 0.08, 0.1))
    else:
        m.box("Steel", (0.0, 2.0, 0.0), (0.16, 4.0, 0.15))
        m.beam("Steel", (0.0, 3.95, 0.0), (0.65, 4.6, 0.0), 0.15, 0.15)
    return []


def debris_fence_panel(m: Mesh, lod: int) -> list[Socket]:
    """3.5 m chain-link panel (CatchFence, masked, double-sided) 4.0 m high + cranked top + cables."""
    hl = 1.75
    m.quad("CatchFence", (0.1, 0.0, hl), (0.1, 0.0, -hl), (0.1, 4.0, -hl), (0.1, 4.0, hl),
           uv=((0, 0), (2 * hl * FENCE_U_M, 0), (2 * hl * FENCE_U_M, 4.0 / 2.45), (0, 4.0 / 2.45)), double=True)
    m.quad("CatchFence", (0.1, 4.0, hl), (0.1, 4.0, -hl), (0.72, 4.6, -hl), (0.72, 4.6, hl),
           uv=((0, 0), (2 * hl * FENCE_U_M, 0), (2 * hl * FENCE_U_M, 0.35), (0, 0.35)), double=True)
    if lod < 2:
        ys = (0.4, 1.2, 2.0, 2.8, 3.6) if lod == 0 else (1.2, 3.6)
        for y in ys:
            m.tube("Steel", (0.13, y, -hl), (0.13, y, hl), 0.011, segs=(4, 3, 3)[lod])
        m.tube("Steel", (0.72, 4.6, -hl), (0.72, 4.6, hl), 0.02, segs=4)
    return []


def crowd_card(m: Mesh, lod: int, standing: bool = False) -> list[Socket]:
    """Spectator impostor card (venue Spectators texture). 7 m along Z, faces +X; <= 16 tris."""
    L, hl = 7.0, 3.5
    rows = [(0.0, 0.0, 0.0), (-0.80, 0.42, 0.25)] if not standing else [(0.0, 0.0, 0.0), (-0.55, 0.12, 0.25)]
    h = 1.38 if not standing else 1.78
    nsub = (4, 1, 1)[lod]
    if lod == 2:
        rows = rows[:1]
    for ri, (x, y, v0) in enumerate(rows):
        for k in range(nsub):
            z0 = -hl + L * k / nsub
            z1 = -hl + L * (k + 1) / nsub
            dx = 0.06 * (jitter("crowd", standing, ri, k) - 0.5) if lod == 0 else 0.0
            dy = 0.05 * (jitter("crowd-y", standing, ri, k) - 0.5) if lod == 0 else 0.0
            u0, u1 = (z0 + hl) / 14.0, (z1 + hl) / 14.0
            m.quad("Spectators", (x + dx, y + dy, z1), (x + dx, y + dy, z0), (x + dx - 0.12, y + dy + h, z0), (x + dx - 0.12, y + dy + h, z1),
                   uv=((u1, v0), (u0, v0), (u0, v0 + 0.22), (u1, v0 + 0.22)))
    return []


def crowd_card_standing(m: Mesh, lod: int) -> list[Socket]:
    return crowd_card(m, lod, standing=True)


def start_gantry(m: Mesh, lod: int) -> list[Socket]:
    """Start-light gantry: legs at X = +-10 m, truss beam at 6.6-7.6 m, 5 pods x 2 lamps (both faces).
    +Z is the race direction; the drivers' lamps face -Z."""
    hx = 10.0
    yb0, yb1 = 6.6, 7.6
    for sgn in (-1, 1):
        m.box("Concrete", (sgn * hx, 0.3, 0.0), (1.4, 0.6, 1.4))
        m.box_minmax("PaintGrey", (sgn * hx - 0.3, 0.6, -0.3), (sgn * hx + 0.3, yb1 + 0.1, 0.3))
    # truss beam: 4 chords + diagonals
    for y in (yb0, yb1):
        for z in (-0.5, 0.5):
            m.box_minmax("PaintGrey", (-hx, y - 0.075, z - 0.075), (hx, y + 0.075, z + 0.075))
    if lod < 2:
        n = 20 if lod == 0 else 8
        for k in range(n):
            x0 = -hx + 2 * hx * k / n
            x1 = -hx + 2 * hx * (k + 1) / n
            for z in (-0.5, 0.5):
                a, b = ((x0, yb0, z), (x1, yb1, z)) if k % 2 == 0 else ((x0, yb1, z), (x1, yb0, z))
                m.tube("PaintGrey", a, b, 0.04, segs=4)
            if lod == 0:
                m.tube("PaintGrey", (x0, yb0, -0.5), (x0, yb0, 0.5), 0.03, segs=4)
                m.tube("PaintGrey", (x0, yb1, -0.5), (x0, yb1, 0.5), 0.03, segs=4)
    else:
        m.box_minmax("PaintGrey", (-hx, yb0, -0.5), (hx, yb1, 0.5))
    # light panel hanging under the beam
    m.box_minmax("PaintGrey", (-2.3, yb0 - 0.2, -0.25), (2.3, yb0, 0.25))
    sockets: list[Socket] = []
    for p, xc in enumerate((-1.6, -0.8, 0.0, 0.8, 1.6)):
        m.box_minmax("PaintGrey", (xc - 0.3, yb0 - 1.5, -0.18), (xc + 0.3, yb0 - 0.2, 0.18))
        for r, yc in enumerate((yb0 - 0.55, yb0 - 1.15)):
            for face in (-1, 1):
                zc = face * 0.185
                m.disc("StartLights", (xc, yc, zc), (0, 0, face), 0.19, (16, 10, 6)[lod])
                if lod < 2:
                    # visor (half pipe above the lamp)
                    pts = []
                    nv = (8, 4, 2)[lod]
                    for k in range(nv + 1):
                        a = math.pi * k / nv
                        pts.append((xc + 0.23 * math.cos(a), yc + 0.23 * math.sin(a)))
                    for k in range(nv):
                        (xa, ya), (xb, yb) = pts[k], pts[k + 1]
                        q = [(xa, ya, zc), (xb, yb, zc), (xb, yb, zc + face * 0.16), (xa, ya, zc + face * 0.16)]
                        if face > 0:
                            m.quad("PaintGrey", q[1], q[0], q[3], q[2], double=True)
                        else:
                            m.quad("PaintGrey", *q, double=True)
            sockets.append(Socket(f"SOCKET_StartLight_{p + 1}{r + 1}", (xc, yc, -0.2), (0.0, 0.0, -1.0), "spot", 50.0, 3000.0, 1900.0))
    return sockets


# =============================================================================================
# Landmark kits
# =============================================================================================

def ferris_wheel(m: Mesh, lod: int) -> list[Socket]:
    """~50 m ferris wheel: rim radius 23 m, hub 26.5 m, 32 gondolas, A-frame legs. Wheel plane XY."""
    R, hub = 23.0, 26.5
    n_spk = 32
    rim_seg = (128, 64, 32)[lod]
    tseg = (8, 6, 4)[lod]
    zr = 1.6                      # rim planes at z = +-zr
    t = np.linspace(0, 2 * math.pi, rim_seg, endpoint=False)
    for z in (-zr, zr):
        ring = np.stack([R * np.cos(t), hub + R * np.sin(t), np.full_like(t, z)], 1)
        m.sweep("PaintWhite", ring, 0.35 if lod < 2 else 0.4, segs=tseg, closed=True)
        if lod < 2:
            inner = np.stack([(R - 1.6) * np.cos(t), hub + (R - 1.6) * np.sin(t), np.full_like(t, z)], 1)
            m.sweep("PaintWhite", inner, 0.18, segs=max(4, tseg - 2), closed=True)
    if lod == 0:
        led = np.stack([(R + 0.36) * np.cos(t), hub + (R + 0.36) * np.sin(t), np.zeros_like(t)], 1)
        m.sweep("FloodlightLED", led, 0.08, segs=4, closed=True)
    # hub + axle
    m.tube("Steel", (0, hub, -3.2), (0, hub, 3.2), 1.0, segs=(16, 10, 6)[lod], cap0=True, cap1=True)
    for k in range(n_spk):
        a = 2 * math.pi * k / n_spk
        ca, sa = math.cos(a), math.sin(a)
        p_rim = lambda z, r=R: (r * ca, hub + r * sa, z)  # noqa: E731
        if lod < 2:
            for z, zh in ((-zr, -2.6), (zr, 2.6)):
                m.tube("Steel", (1.0 * ca, hub + 1.0 * sa, zh), p_rim(z, R - 1.6), 0.07 if lod == 0 else 0.09, segs=(5, 3, 3)[lod])
            m.tube("PaintWhite", p_rim(-zr), p_rim(zr), 0.12, segs=(5, 4, 3)[lod])
            if lod == 0:
                m.tube("PaintWhite", p_rim(-zr, R - 1.6), p_rim(zr, R - 1.6), 0.08, segs=4)
                a1 = 2 * math.pi * (k + 0.5) / n_spk
                for z in (-zr, zr):
                    m.tube("PaintWhite", p_rim(z, R - 1.6), ((R) * math.cos(a1), hub + R * math.sin(a1), z), 0.07, segs=4)
        elif k % 4 == 0:
            m.tube("Steel", (0, hub, 0), p_rim(0.0), 0.15, segs=3)
        # gondola hanging below the rim pivot
        piv = np.array([R * ca, hub + R * sa, 0.0])
        c = piv + [0, -1.6, 0]
        if lod == 0:
            prof_w = [(0.0, -1.25), (0.85, -1.15), (1.05, -0.6)]
            m.lathe("PaintWhite", [(r_, y_ + c[1]) for r_, y_ in prof_w], 12, center=(c[0], 0.0, c[2]))
            m.lathe("GlassDark", [(1.05, -0.6 + c[1]), (1.05, 0.55 + c[1])], 12, center=(c[0], 0.0, c[2]))
            m.lathe("PaintRed" if k % 2 else "PaintWhite", [(1.05, 0.55 + c[1]), (0.8, 1.05 + c[1]), (0.0, 1.15 + c[1])], 12, center=(c[0], 0.0, c[2]))
            m.tube("Steel", piv, c + [0, 1.1, 0], 0.06, segs=4)
        elif lod == 1:
            m.box("GlassDark", tuple(c), (2.0, 1.4, 2.0))
            m.box("PaintRed" if k % 2 else "PaintWhite", tuple(c + [0, 0.95, 0]), (2.1, 0.5, 2.1))
            m.box("PaintWhite", tuple(c + [0, -0.95, 0]), (2.0, 0.5, 2.0))
        else:
            m.box("PaintWhite", tuple(c), (2.0, 2.4, 2.0))
    # A-frame legs (one A on each side of the wheel), cross bracing, platform
    for zs in (-1, 1):
        top = np.array([0.0, hub, zs * 3.0])
        for xs in (-1, 1):
            m.tube("Steel", (xs * 10.0, 0.0, zs * 7.5), top, 0.75, 0.55, segs=(12, 8, 6)[lod])
        if lod < 2:
            m.tube("Steel", (-5.4, hub * 0.46, zs * 5.5), (5.4, hub * 0.46, zs * 5.5), 0.3, segs=tseg)
    m.box_minmax("Concrete", (-6.0, 0.0, -4.5), (6.0, 1.2, 4.5))
    if lod < 2:
        for k in range(5):
            m.box("Concrete", (0.0, 0.12 + k * 0.24, 4.5 + 0.3 * (5 - k)), (3.0, 0.24, 0.3))
        railing(m, (-6.0, 1.2, -4.5), (6.0, 1.2, -4.5), 1.1, lod)
    for zs in (-1, 1):
        for xs in (-1, 1):
            m.box("Concrete", (xs * 10.0, 0.3, zs * 7.5), (2.4, 0.6, 2.4))
    return []


def observation_tower(m: Mesh, lod: int) -> list[Socket]:
    """77 m observation tower: concrete core, helical stair, deck at 70 m, red tubular veil (+Z side)."""
    seg = (24, 12, 8)[lod]
    H = 77.0
    m.tube("Concrete", (0, 0, 0), (0, 69.6, 0), 2.3, 2.1, segs=seg)
    # helical stair ribbon around the core
    if lod < 2:
        turns = 20 if lod == 0 else 10
        n = turns * (32 if lod == 0 else 12)
        th = np.linspace(0, 2 * math.pi * turns, n + 1)
        y = np.linspace(0.3, 69.4, n + 1)
        for r_in, r_out, mat in ((2.3, 3.6, "Concrete"),):
            P = np.stack([np.stack([r_in * np.cos(th), y, r_in * np.sin(th)], -1), np.stack([r_out * np.cos(th), y, r_out * np.sin(th)], -1)], 0)
            m.grid(mat, P, orient="up", double=True)
        rail = np.stack([3.65 * np.cos(th), y + 1.1, 3.65 * np.sin(th)], -1)
        m.sweep("Steel", rail, 0.03, segs=4)
        if lod == 0:
            outer = np.stack([3.65 * np.cos(th), y + 0.55, 3.65 * np.sin(th)], -1)
            m.sweep("Steel", outer, 0.02, segs=3)
    else:
        m.tube("Concrete", (0, 0, 0), (0, 69.6, 0), 3.6, 3.6, segs=seg)
    # observation deck
    m.lathe("Concrete", [(0.0, 69.6), (7.4, 69.6), (7.4, 70.2)], seg)
    m.lathe("GlassDark", [(7.2, 70.2), (7.6, 73.4)], seg, flat=True)
    m.lathe("PaintWhite", [(7.6, 73.4), (8.0, 73.5), (8.0, 74.1), (3.0, 74.6), (0.0, 74.7)], seg, flat=True)
    m.tube("Steel", (0, 74.6, 0), (0, H, 0), 0.25, 0.08, segs=(8, 6, 4)[lod])
    # veil: 18 red tubes sweeping from the crown down to a ground arc on the +Z side
    n_rib = (18, 18, 9)[lod]
    nseg = (48, 20, 8)[lod]
    for k in range(n_rib):
        a = math.radians(-80.0 + 160.0 * k / max(1, n_rib - 1)) + math.pi / 2
        tt = np.linspace(0.0, 1.0, nseg + 1)
        r = 3.0 + 19.0 * tt ** 1.7
        yy = 75.5 * (1.0 - tt) ** 1.15
        P = np.stack([r * np.cos(a) * 1.0, yy, r * np.sin(a)], -1)
        m.sweep("PaintRed", P, 0.30, segs=(8, 6, 4)[lod])
    # base podium
    m.lathe("Concrete", [(0.0, 0.6), (9.0, 0.6), (9.0, 0.0)], seg, flat=True)
    return []


def sphere_venue(m: Mesh, lod: int) -> list[Socket]:
    """LED-skinned sphere venue: 157 m wide, 112 m high (centre at 33.5 m), plinth and entrance."""
    R = 78.5
    cy = 112.0 - R
    lat0 = math.asin(-cy / R)
    nu, nv = ((128, 56), (64, 28), (32, 14))[lod]
    lat = np.linspace(lat0, math.pi / 2, nv + 1)
    lon = np.linspace(0, 2 * math.pi, nu + 1)
    P = np.stack([R * np.cos(lat)[:, None] * np.cos(lon)[None, :], cy + R * np.sin(lat)[:, None] * np.ones_like(lon)[None, :],
                  R * np.cos(lat)[:, None] * np.sin(lon)[None, :]], -1)
    UV = np.stack(np.broadcast_arrays((lon / (2 * math.pi))[None, :], ((lat - lat0) / (math.pi / 2 - lat0))[:, None]), -1)
    m.grid("LEDShell", P, UV=UV, orient=(0.0, cy, 0.0))
    if lod == 0:
        # exoskeleton rings just outside the LED skin
        for la in np.linspace(lat0 + 0.05, math.pi / 2 - 0.12, 16):
            rr = (R + 0.6) * math.cos(la)
            ring = np.stack([rr * np.cos(lon[:-1]), np.full(nu, cy + (R + 0.6) * math.sin(la)), rr * np.sin(lon[:-1])], 1)
            m.sweep("Steel", ring, 0.22, segs=4, closed=True)
    r0 = R * math.cos(lat0)
    seg = (96, 48, 24)[lod]
    m.lathe("Concrete", [(r0 - 3.0, 0.0), (r0 + 4.0, 0.0), (r0 + 4.0, 1.2), (r0 - 3.0, 1.6)], seg, flat=True)
    # entrance canopy on +Z
    m.box_minmax("GlassDark", (-14.0, 0.0, r0 - 6.0), (14.0, 7.0, r0 + 6.0))
    m.box_minmax("Concrete", (-16.0, 7.0, r0 - 6.0), (16.0, 8.0, r0 + 9.0))
    return []


def _icosphere(freq: int) -> tuple[np.ndarray, np.ndarray]:
    """Geodesic class-I subdivision of an icosahedron: unit vertices, faces (index triples)."""
    phi = (1 + 5 ** 0.5) / 2
    V = np.array([(-1, phi, 0), (1, phi, 0), (-1, -phi, 0), (1, -phi, 0), (0, -1, phi), (0, 1, phi), (0, -1, -phi), (0, 1, -phi),
                  (phi, 0, -1), (phi, 0, 1), (-phi, 0, -1), (-phi, 0, 1)], float)
    V = _unit(V)
    F = [(0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11), (1, 5, 9), (5, 11, 4), (11, 10, 2), (10, 7, 6), (7, 1, 8),
         (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8), (3, 8, 9), (4, 9, 5), (2, 4, 11), (6, 2, 10), (8, 6, 7), (9, 8, 1)]
    verts: list[tuple[float, float, float]] = []
    key: dict[tuple[int, int, int], int] = {}

    def vid(p: np.ndarray) -> int:
        q = _unit(p)
        k = tuple(int(round(v * 1e6)) for v in q)
        if k not in key:
            key[k] = len(verts)
            verts.append(tuple(q))
        return key[k]

    faces = []
    for a, b, c in F:
        A, B, C = V[a], V[b], V[c]
        grid = {}
        for i in range(freq + 1):
            for j in range(freq + 1 - i):
                p = A + (B - A) * (i / freq) + (C - A) * (j / freq)
                grid[(i, j)] = vid(p)
        for i in range(freq):
            for j in range(freq - i):
                faces.append((grid[(i, j)], grid[(i + 1, j)], grid[(i, j + 1)]))
                if j < freq - i - 1:
                    faces.append((grid[(i + 1, j)], grid[(i + 1, j + 1)], grid[(i, j + 1)]))
    return np.asarray(verts), np.asarray(faces)


def geodesic_sphere(m: Mesh, lod: int) -> list[Socket]:
    """Double-layer geodesic lattice: 76 m diameter, 62 m high (centre at 24 m); inner pavilion."""
    R = 38.0
    cy = 62.0 - R
    freq = (10, 10, 5)[lod]
    V, F = _icosphere(freq)
    # rotate so that icosahedron vertex 0 sits exactly at the top (pentagon crown, symmetric base)
    v0 = _unit(np.array([-1.0, (1 + 5 ** 0.5) / 2, 0.0]))
    ax = _unit(np.cross(v0, [0.0, 1.0, 0.0]))
    ang = math.acos(float(np.clip(v0[1], -1, 1)))
    K = np.array([[0, -ax[2], ax[1]], [ax[2], 0, -ax[0]], [-ax[1], ax[0], 0]])
    Rm = np.eye(3) + math.sin(ang) * K + (1 - math.cos(ang)) * K @ K
    V = V @ Rm.T
    P = V * R + [0, cy, 0]
    edges = set()
    for a, b, c in F:
        for i, j in ((a, b), (b, c), (c, a)):
            edges.add((min(i, j), max(i, j)))
    edges = sorted(edges)
    y_min = 0.15
    rs = (0.20, 0.24, 0.30)[lod]
    sg = (4, 4, 3)[lod]
    for i, j in edges:
        if P[i, 1] < y_min or P[j, 1] < y_min:
            continue
        m.tube("Steel", P[i], P[j], rs, segs=sg)
    if lod == 0:
        # inner hexagonal layer at the face centroids, plus web members
        Rin = R - 1.6
        C = _unit(V[F].mean(axis=1)) * Rin + [0, cy, 0]
        nb: dict[tuple[int, int], list[int]] = {}
        for fi, (a, b, c) in enumerate(F):
            for i, j in ((a, b), (b, c), (c, a)):
                nb.setdefault((min(i, j), max(i, j)), []).append(fi)
        for e, fs in sorted(nb.items()):
            if len(fs) != 2:
                continue
            f0, f1 = fs
            if C[f0, 1] < y_min or C[f1, 1] < y_min:
                continue
            m.tube("Steel", C[f0], C[f1], 0.14, segs=3)
        for fi, (a, b, c) in enumerate(F):
            if C[fi, 1] < y_min or fi % 2:
                continue
            for v in (a, b, c):
                if P[v, 1] >= y_min:
                    m.tube("Steel", C[fi], P[v], 0.08, segs=3)
    # ground ring + inner pavilion blocks
    rg = math.sqrt(max(0.0, R ** 2 - cy ** 2))
    ring = [(rg * math.cos(a), 0.3, rg * math.sin(a)) for a in np.linspace(0, 2 * math.pi, (64, 32, 16)[lod], endpoint=False)]
    m.sweep("Concrete", ring, 0.6, segs=(6, 4, 3)[lod], closed=True)
    for (x, z, w, d, h) in ((0.0, 0.0, 30.0, 22.0, 9.0), (-8.0, 6.0, 14.0, 12.0, 17.0), (9.0, -7.0, 12.0, 10.0, 13.0)):
        m.box_minmax("GlassDark", (x - w / 2, 0.0, z - d / 2), (x + w / 2, h, z + d / 2))
        m.box_minmax("Concrete", (x - w / 2 - 0.4, h, z - d / 2 - 0.4), (x + w / 2 + 0.4, h + 0.6, z + d / 2 + 0.4))
    return []


GRID_GAP = 34.0           # free corridor between the two hotel blocks (track + run-off)
GRID_LEN = 217.0


def gridshell_canopy(m: Mesh, lod: int) -> list[Socket]:
    """Generic hotel pair under a diamond gridshell, bridged over the track (track along Z between
    the blocks; nothing below 20 m within |x| < 12 m). 84 m wide (X), ~52 m high, 217 m long (Z)."""
    bw, bl, bh = 18.0, 92.0, 40.0
    xc = GRID_GAP / 2 + bw / 2
    floors = int(bh / 3.3)
    for sgn in (-1, 1):
        x0, x1 = sgn * xc - bw / 2, sgn * xc + bw / 2
        m.box_minmax("GlassDark", (x0, 0.0, -bl / 2), (x1, bh, bl / 2))
        if lod < 2:
            for f in range(1, floors + 1):
                y = f * 3.3
                m.box_minmax("PaintWhite", (x0 - 0.3, y - 0.25, -bl / 2 - 0.3), (x1 + 0.3, y + 0.05, bl / 2 + 0.3), faces="+x-x+z-z-y")
        m.box_minmax("Concrete", (x0 - 0.5, bh, -bl / 2 - 0.5), (x1 + 0.5, bh + 0.8, bl / 2 + 0.5))
    # link bridge over the track
    m.box_minmax("Concrete", (-xc, 22.0, -7.0), (xc, 23.2, 7.0))
    m.box_minmax("GlassDark", (-GRID_GAP / 2, 23.2, -6.5), (GRID_GAP / 2, 27.0, 6.5))
    m.box_minmax("Concrete", (-GRID_GAP / 2, 27.0, -7.0), (GRID_GAP / 2, 27.6, 7.0))
    # gridshells: superellipsoid domes over each block + saddle over the bridge
    nu, nv = ((72, 28), (36, 14), (18, 7))[lod]
    ax, az, H = 14.5, GRID_LEN / 2, 52.0
    for sgn in (-1, 1):
        u = np.linspace(-1.0, 1.0, nu + 1)                     # along Z
        v = np.linspace(0.0, math.pi, nv + 1)                  # across, from outer foot over the top to inner foot
        U, Vv = np.meshgrid(u, v, indexing="xy")
        sz = np.sign(U) * np.abs(U)                            # along
        taper = (1.0 - np.abs(sz) ** 6) ** (1 / 6)
        X = sgn * xc + ax * np.cos(Vv) * taper ** 0.4 * (1 if sgn > 0 else -1)
        Y = H * (np.sin(Vv) ** 0.25) * taper
        Z = az * sz
        G = np.stack([X, Y, Z], -1)
        _lattice(m, G, lod)
    # saddle over the bridge joining the two domes
    nu2, nv2 = ((16, 10), (8, 5), (4, 3))[lod]
    xs = np.linspace(-xc + 4.0, xc - 4.0, nv2 + 1)
    zs = np.linspace(-32.0, 32.0, nu2 + 1)
    Z2, X2 = np.meshgrid(zs, xs, indexing="xy")
    Y2 = 36.0 + 10.0 * (X2 / (xc - 4.0)) ** 2 - 4.0 * (Z2 / 32.0) ** 2
    _lattice(m, np.stack([X2, Y2, Z2], -1), lod)
    return []


def _lattice(m: Mesh, G: np.ndarray, lod: int) -> None:
    """Diamond lattice on a point grid: members along both cell diagonals, plus LED nodes on LOD0."""
    rows, cols = G.shape[:2]
    w = (0.32, 0.45, 0.6)[lod]
    for i in range(rows - 1):
        for j in range(cols - 1):
            if (i + j) % 2 == 0:
                m.beam("PaintWhite", G[i, j], G[i + 1, j + 1], w, w * 0.6)
            else:
                m.beam("PaintWhite", G[i, j + 1], G[i + 1, j], w, w * 0.6)


def flame_tower(m: Mesh, lod: int, H: float = 182.0, a: float = 23.0, b: float = 17.0, lean: float = 12.0, origin=(0.0, 0.0), yaw: float = 0.0) -> None:
    """One flame-shaped glass tower: teardrop plan (tip +X), shrinking and leaning towards +X."""
    nr, na = ((56, 48), (24, 24), (10, 12))[lod]
    th = np.linspace(0, 2 * math.pi, na + 1)
    shape_x = a * np.cos(th)
    shape_z = b * np.sin(th) * ((1 - np.cos(th)) / 2) ** 0.6
    ys = H * (1 - (1 - np.linspace(0, 1, nr + 1)) ** 1.0)
    s = (1 - (ys / H) ** 2.4) ** 0.75
    s = np.maximum(s, 0.0)
    off = lean * (ys / H) ** 2
    c, si = math.cos(yaw), math.sin(yaw)
    lx = off[:, None] + s[:, None] * shape_x[None, :]
    lz = s[:, None] * shape_z[None, :]
    X = origin[0] + lx * c + lz * si
    Z = origin[1] - lx * si + lz * c
    Y = np.repeat(ys[:, None], na + 1, 1)
    G = np.stack([X, Y, Z], -1)
    m.grid("GlassDark", G, orient=G.reshape(-1, 3).mean(axis=0))
    if lod < 2:
        nf = int(H / 3.6)
        step = 1 if lod == 0 else 3
        for f in range(1, nf, step):
            y = f * 3.6
            sc = max(0.0, (1 - (y / H) ** 2.4)) ** 0.75
            if sc < 0.08:
                continue
            o = lean * (y / H) ** 2
            lx1 = o + sc * shape_x * 1.004 + 0.12 * np.cos(th)
            lz1 = sc * shape_z * 1.004 + 0.12 * np.sin(th)
            ring = np.stack([origin[0] + lx1 * c + lz1 * si, np.full_like(th, y), origin[1] - lx1 * si + lz1 * c], -1)[:-1]
            m.sweep("Aluminium" if lod else "LEDPanel", ring, 0.12, segs=3, closed=True)


def flame_tower_kit(m: Mesh, lod: int) -> list[Socket]:
    """Single flame-shaped tower, 182 m (tallest of the trio)."""
    flame_tower(m, lod)
    m.box_minmax("Concrete", (-26.0, 0.0, -20.0), (30.0, 6.0, 20.0))
    return []


FLAME_TRIO = ((182.0, 23.0, 17.0, (14.0, 0.0), 0.0), (162.0, 21.0, 16.0, (-24.0, 30.0), math.radians(-120.0)),
              (140.0, 20.0, 15.0, (-24.0, -30.0), math.radians(120.0)))


def flame_towers(m: Mesh, lod: int) -> list[Socket]:
    """Trio of flame-shaped towers (182 / 162 / 140 m) on a shared podium, tips facing outwards."""
    for H, a, b, (ox, oz), yaw in FLAME_TRIO:
        flame_tower(m, lod, H, a, b, 0.07 * H, (ox, oz), yaw)
    m.prism("Concrete", [(44.0, 0.0), (-6.0, 58.0), (-52.0, 30.0), (-52.0, -30.0), (-6.0, -58.0)][::-1], 0.0, 7.0)
    return []


def membrane_canopy(m: Mesh, lod: int) -> list[Socket]:
    """Tensile hypar canopy 40 x 40 m on four masts; high corners 14 m, low corners 8 m."""
    hw = 20.0
    n = (24, 12, 4)[lod]
    u = np.linspace(-1, 1, n + 1)
    U, V = np.meshgrid(u, u, indexing="xy")
    # plan with cable-scalloped edges
    scal = 0.10 * (1 - U ** 2) * (np.abs(V) > 0.999) + 0.0
    X = hw * U * (1 - 0.08 * (1 - V ** 2))
    Z = hw * V * (1 - 0.08 * (1 - U ** 2))
    Y = 11.0 + 3.0 * U * V
    _ = scal
    m.grid("StadiumRoof", np.stack([X, Y, Z], -1), orient="up")
    corners = ((-1, -1), (1, -1), (1, 1), (-1, 1))
    for cu, cv in corners:
        x, z = hw * cu, hw * cv
        y_c = 11.0 + 3.0 * cu * cv
        top = y_c + 1.0
        mx, mz = x * 1.08, z * 1.08
        m.tube("Steel", (mx, 0.0, mz), (mx, top, mz), 0.35, 0.22, segs=(10, 6, 4)[lod])
        if lod < 2:
            m.tube("Steel", (mx, top - 0.1, mz), (x, y_c, z), 0.04, segs=4)
            m.tube("Steel", (mx, top - 0.1, mz), (mx * 1.35, 0.0, mz * 1.35), 0.05, segs=4)
            m.box("Concrete", (mx * 1.35, 0.3, mz * 1.35), (1.4, 0.6, 1.4))
        m.box("Concrete", (mx, 0.3, mz), (1.6, 0.6, 1.6))
    if lod < 2:
        for k in range(4):
            i0 = [(0, slice(None)), (slice(None), -1), (-1, slice(None)), (slice(None), 0)][k]
            G = np.stack([X, Y, Z], -1)
            edge = G[i0[0], i0[1]] if isinstance(i0[0], int) else G[:, i0[1]]
            m.sweep("Steel", edge, 0.05, segs=4)
    return []


def podium_bridge(m: Mesh, lod: int) -> list[Socket]:
    """Podium bridge over the track: piers at X = +-20 m, deck underside 6.5 m, glazed walkway,
    balcony cantilevered towards +Z. 48 m x 12.3 m x 8 m (+3 m balcony)."""
    hx, hz = 22.0, 4.0
    clr, dep = 6.5, 2.2
    m.box_minmax("Concrete", (-hx - 2.0, clr, -hz), (hx + 2.0, clr + dep, hz))
    m.box_minmax("GlassDark", (-hx, clr + dep, -hz + 0.3), (hx, clr + dep + 3.2, hz - 0.3), faces="+x-x+z-z")
    m.box_minmax("PaintWhite", (-hx - 0.5, clr + dep + 3.2, -hz - 0.2), (hx + 0.5, clr + dep + 3.6, hz + 0.2))
    if lod < 2:
        for x in np.linspace(-hx, hx, 23 if lod == 0 else 9):
            for z in (-hz + 0.3, hz - 0.3):
                m.box("Aluminium", (x, clr + dep + 1.6, z), (0.1, 3.2, 0.12))
    # balcony
    m.box_minmax("Concrete", (-8.0, clr + dep - 0.3, hz), (8.0, clr + dep, hz + 3.0))
    m.quad("GlassDark", (-8.0, clr + dep, hz + 3.0), (8.0, clr + dep, hz + 3.0), (8.0, clr + dep + 1.1, hz + 3.0), (-8.0, clr + dep + 1.1, hz + 3.0), double=True)
    for sgn in (-1, 1):
        for z in (-2.5, 2.5):
            m.box_minmax("Concrete", (sgn * 20.0 - 0.9, 0.0, z - 0.9), (sgn * 20.0 + 0.9, clr, z + 0.9), faces="+x-x+z-z")
        if lod < 2:
            # stair towers at both ends
            xa, xb = sorted((sgn * (hx + 2.0), sgn * (hx + 5.0)))
            m.box_minmax("GlassDark", (xa, 0.0, -3.0), (xb, clr + dep + 3.6, 3.0))
    return []


def sculpture_bull(m: Mesh, lod: int) -> list[Socket]:
    """Faceted steel sculpture of a charging bull on a plinth (generic form), 16.4 m long, 8.7 m high.
    Head towards +Z."""
    flat = True
    nu, nv = ((14, 9), (9, 6), (6, 4))[lod]
    plinth_h = 1.2
    m.box_minmax("Concrete", (-3.6, 0.0, -8.2), (3.6, plinth_h, 8.2))
    yb = plinth_h
    with m.at(T(0.0, yb, 0.0)):
        # torso: rear and front (hump) masses
        m.ellipsoid("Bronze", (0.0, 4.0, -1.8), (2.5, 2.3, 4.2), nu, nv, flat=flat)
        m.ellipsoid("Bronze", (0.0, 4.9, 1.6), (2.8, 2.6, 3.0), nu, nv, flat=flat)
        # neck + lowered head
        m.ellipsoid("Bronze", (0.0, 4.3, 4.1), (1.9, 1.9, 1.9), nu, nv, flat=flat)
        with m.at(T(0.0, 3.2, 5.6) @ Rx(math.radians(35))):
            m.ellipsoid("Bronze", (0.0, 0.0, 0.0), (1.25, 1.0, 1.9), nu, nv, flat=flat)
            m.ellipsoid("Bronze", (0.0, -0.25, 1.6), (0.9, 0.7, 0.7), max(6, nu // 2), max(4, nv // 2), flat=flat)
        # horns
        hs = (10, 6, 3)[lod]
        for sgn in (-1, 1):
            pts = [(sgn * (0.8 + 1.6 * t), 4.2 + 1.5 * t - 0.4 * t * t, 5.2 + 1.9 * t * t) for t in np.linspace(0, 1, hs + 1)]
            m.sweep("Bronze", pts, np.linspace(0.32, 0.05, hs + 1), segs=(6, 4, 3)[lod])
        # legs: charging pose (front legs reaching, hind legs pushing)
        legs = (((1.3, 3.0, 2.6), (1.4, 1.4, 4.6), (1.3, 0.0, 5.4)),
                ((-1.3, 3.0, 2.2), (-1.4, 1.5, 3.2), (-1.3, 0.0, 2.6)),
                ((1.3, 2.8, -4.4), (1.4, 1.2, -5.8), (1.3, 0.0, -7.6)),
                ((-1.3, 2.8, -3.8), (-1.4, 1.4, -4.2), (-1.3, 0.0, -5.0)))
        for a, b, c in legs:
            pts = np.asarray([a, b, c], float)
            fine = np.vstack([pts[0] + (pts[1] - pts[0]) * t for t in np.linspace(0, 1, 4)][:-1] + [pts[1] + (pts[2] - pts[1]) * t for t in np.linspace(0, 1, 4)])
            m.sweep("Bronze", fine, np.linspace(0.75, 0.32, len(fine)), segs=(7, 5, 4)[lod])
            m.ellipsoid("Bronze", tuple(pts[2] + [0, 0.25, 0.15]), (0.45, 0.3, 0.55), 6, 3, flat=flat)
        # tail
        tail = [(0.0, 5.4 - 0.2 * t - 1.6 * t * t, -5.9 - 1.6 * t) for t in np.linspace(0, 1, (8, 5, 3)[lod] + 1)]
        m.sweep("Bronze", tail, np.linspace(0.3, 0.12, len(tail)), segs=(5, 4, 3)[lod])
    return []


def _bowl(m: Mesh, lod: int, a0: float, a1: float, rx: float, rz: float, H: float, nseg: int) -> None:
    """Elliptical stadium bowl between angles a0..a1 (radians, 0 = +X). Field edge at 0.62 of the
    outer radii; lower tier, concourse, upper tier, outer facade, cantilever roof."""
    th = np.linspace(a0, a1, nseg + 1)
    # cross-section in (radial fraction f of the outer ellipse, y)
    lower_rows = (20, 10, 1)[lod]
    upper_rows = (14, 7, 1)[lod]
    f_in, f_c0, f_c1, f_out = 0.62, 0.80, 0.83, 1.0
    prof: list[tuple[float, float]] = [(f_in, 0.0), (f_in, 1.8)]
    y = 1.8
    for k in range(lower_rows):
        f0 = f_in + (f_c0 - f_in) * k / lower_rows
        f1 = f_in + (f_c0 - f_in) * (k + 1) / lower_rows
        y1 = 1.8 + 9.0 * (k + 1) / lower_rows
        prof += [(f0, y1), (f1, y1)] if lod < 2 else [(f1, y1)]
        y = y1
    prof += [(f_c1, y)]
    y_u0 = y + 3.5
    prof += [(f_c1, y_u0)]
    for k in range(upper_rows):
        f0 = f_c1 + (f_out - 0.015 - f_c1) * k / upper_rows
        f1 = f_c1 + (f_out - 0.015 - f_c1) * (k + 1) / upper_rows
        y1 = y_u0 + (H - 3.0 - y_u0) * (k + 1) / upper_rows
        prof += [(f0, y1), (f1, y1)] if lod < 2 else [(f1, y1)]
    prof += [(f_out, H - 1.5)]
    pr = np.asarray(prof)
    cos, sin = np.cos(th), np.sin(th)
    X = pr[:, 0, None] * rx * cos[None, :]
    Z = pr[:, 0, None] * rz * sin[None, :]
    Y = np.repeat(pr[:, 1, None], len(th), 1)
    G = np.stack([X, Y, Z], -1)
    m.grid("Concrete", G, orient="up", flat=False)
    # outer facade
    Fo = np.stack([np.stack([rx * cos, np.zeros_like(th), rz * sin], -1), np.stack([rx * cos, np.full_like(th, H - 1.5), rz * sin], -1)], 0)
    m.grid("Concrete", Fo, orient=(0.0, H / 2, 0.0))
    if lod < 2:
        for yy in (6.0, 13.0, 20.0):
            band = np.stack([np.stack([rx * 1.003 * cos, np.full_like(th, yy), rz * 1.003 * sin], -1),
                             np.stack([rx * 1.003 * cos, np.full_like(th, yy + 2.4), rz * 1.003 * sin], -1)], 0)
            m.grid("GlassDark", band, orient=(0.0, yy, 0.0))
    # roof: from the facade top inward, rising slightly
    f_r = 0.74
    R0 = np.stack([rx * cos, np.full_like(th, H - 1.5), rz * sin], -1)
    R1 = np.stack([f_r * rx * cos, np.full_like(th, H), f_r * rz * sin], -1)
    m.grid("StadiumRoof", np.stack([R0, R1], 0), orient="up", double=True)
    if lod < 2:
        step = max(1, int(round(nseg / max(1.0, (a1 - a0) / (2 * math.pi) * 48))))
        for k in range(0, nseg + 1, step):
            c, s = cos[k], sin[k]
            m.beam("Steel", (rx * c, H - 2.2, rz * s), (f_r * rx * c, H - 0.6, f_r * rz * s), 0.4, 0.8)
    # seat ribbons on the lower/upper rakes (backrests)
    if lod == 0:
        for k in range(len(pr) - 1):
            (fa, ya), (fb, yb) = pr[k], pr[k + 1]
            if abs(ya - yb) < 1e-6 and fb > fa and ya > 2.0 and fb - fa < 0.02:
                fm = fa + 0.6 * (fb - fa)
                A = np.stack([fm * rx * cos, np.full_like(th, ya + 0.1), fm * rz * sin], -1)
                B = np.stack([fm * rx * cos, np.full_like(th, ya + 0.75), fm * rz * sin], -1)
                m.grid("SeatPlastic", np.stack([A, B], 0), double=True)


def stadium_bowl(m: Mesh, lod: int) -> list[Socket]:
    """Closed elliptical stadium bowl: 220 m (X) x 172 m (Z), 32 m high, cantilever roof."""
    _bowl(m, lod, 0.0, 2 * math.pi, 110.0, 86.0, 32.0, (96, 48, 24)[lod])
    return []


def stadium_bowl_segment(m: Mesh, lod: int) -> list[Socket]:
    """One 10-degree segment of a circular bowl (outer radius 110 m), re-centred so the segment's
    base centre is the origin; length along Z, the pitch side faces +X. 32 m high."""
    a = math.radians(5.0)
    R = 110.0
    with m.at(T(-0.81 * R, 0.0, 0.0)):
        _bowl(m, lod, -a, a, R, R, 32.0, (12, 6, 3)[lod])
    return []


# =============================================================================================
# Kit table
# =============================================================================================

@dataclass
class KitSpec:
    name: str
    category: str                          # infrastructure | landmark | crowd
    build: Callable[[Mesh, int], Any]
    doc_dims: dict[str, float]             # documented sizes checked within 5 % (keys: w=X, h=Y, d=Z)
    budget: int                            # LOD0 triangle budget
    kind: str | None = None                # circuits/*.json landmarks[].kind this kit can replace
    front: str = "+Z"
    notes: str = ""
    coverage: list[float] = field(default_factory=lambda: [0.30, 0.10, 0.02])


INFRA_BUDGET = 20000
LANDMARK_BUDGET = 150000
CROWD_BUDGET = 64

KITS: list[KitSpec] = [
    # -- infrastructure ------------------------------------------------------------------------
    KitSpec("grandstand_tiered", "infrastructure", grandstand_tiered, {"d": 24.0}, INFRA_BUDGET, None, "+X",
            "Open stand module, 16 rows (0.80 m tread / 0.42 m rise), first row 2.2 m up, seats, aisles at z=+-6 m. Length along Z; repeat every 24 m."),
    KitSpec("grandstand_roofed", "infrastructure", grandstand_roofed, {"d": 24.0}, INFRA_BUDGET, None, "+X",
            "Tiered module with a steel cantilever roof (4 back columns, girders, glazed wind screen)."),
    KitSpec("grandstand_membrane", "infrastructure", grandstand_membrane, {"d": 24.0}, INFRA_BUDGET, None, "+X",
            "Tiered module with two anticlastic membrane bays on three back masts with stays."),
    KitSpec("pit_garage_bay", "infrastructure", pit_garage_bay, {"w": 21.6, "h": 10.6, "d": 8.0}, INFRA_BUDGET, None, "+X",
            "One garage bay (8 m wide along Z, 20 m deep), roller shutter, glazed upper floor and balcony; repeat along the pit lane."),
    KitSpec("pit_wall_module", "infrastructure", pit_wall_module, {"d": 10.0}, INFRA_BUDGET, None, "+X",
            "10 m of pit wall on its centreline (track at +X): concrete wall 1.2 m, debris fence to 4.75 m, team stand on -X."),
    KitSpec("race_control_tower", "infrastructure", race_control_tower, {"h": 28.0}, INFRA_BUDGET, None, "+Z",
            "Race control building: podium, core, inclined glazed control room at 18-22 m, antenna to 28 m."),
    KitSpec("marshal_post", "infrastructure", marshal_post, {"h": 4.75}, INFRA_BUDGET, None, "+Z",
            "Raised marshal post with roof and a blank light panel facing the track (+Z)."),
    KitSpec("tv_tower", "infrastructure", tv_tower, {"h": 15.0}, INFRA_BUDGET, None, "+Z",
            "Scaffold camera tower, platform 12 m, camera and umbrella; SOCKET_Camera_00 looks +Z."),
    KitSpec("tv_crane", "infrastructure", tv_crane, {"h": 10.0}, INFRA_BUDGET, None, "+Z",
            "Telescopic camera crane, 18 m boom at 25 degrees towards +Z; SOCKET_Camera_00 at the head."),
    KitSpec("floodlight_pole", "infrastructure", floodlight_pole, {"h": 22.0}, INFRA_BUDGET, None, "+Z",
            "Same frame as environment.py's 'Floodlight' HISM prototype (22 m, head towards +Z). 8 SOCKET_Light_NN spot sockets aimed 55 deg down."),
    KitSpec("tyre_wall", "infrastructure", tyre_wall, {"h": 1.12, "d": 4.0}, INFRA_BUDGET, None, "+X",
            "4 m tyre barrier, 2 rows x 5 high, belt-faced on the track side."),
    KitSpec("tecpro_block", "infrastructure", tecpro_block, {"w": 0.62, "h": 1.0, "d": 1.2}, INFRA_BUDGET, None, "+X",
            "Single energy-absorbing block (stadium plan) with two strap bands; chain along Z every 1.2 m."),
    KitSpec("debris_fence_post", "infrastructure", debris_fence_post, {"h": 4.6}, INFRA_BUDGET, None, "+X",
            "Catch-fence post, cranked top towards the track (+X). Space 3.5 m apart."),
    KitSpec("debris_fence_panel", "infrastructure", debris_fence_panel, {"h": 4.6, "d": 3.5}, INFRA_BUDGET, None, "+X",
            "3.5 m chain-link panel (CatchFence, masked) with cables; u = metres * 0.22 like environment.py."),
    KitSpec("crowd_card", "crowd", crowd_card, {"d": 7.0}, CROWD_BUDGET, None, "+X",
            "Two seated rows of spectators on the venue Spectators texture (u = L/14). 16/4/2 tris."),
    KitSpec("crowd_card_standing", "crowd", crowd_card_standing, {"d": 7.0}, CROWD_BUDGET, None, "+X",
            "Two staggered standing rows (1.78 m). 16/4/2 tris."),
    KitSpec("start_gantry", "infrastructure", start_gantry, {"w": 21.4, "h": 7.68}, INFRA_BUDGET, None, "+Z",
            "Start-light gantry spanning X (legs at +-10 m), 5 pods x 2 lamps on both faces; SOCKET_StartLight_<pod><row> face -Z (the grid)."),
    # -- landmarks -----------------------------------------------------------------------------
    KitSpec("ferris_wheel", "landmark", ferris_wheel, {"h": 50.0}, LANDMARK_BUDGET, "ferris_wheel", "+Z",
            "Wheel plane is local XY (axle along Z). Rim 23 m, hub 26.5 m, 32 gondolas, LED rim (LOD0)."),
    KitSpec("observation_tower", "landmark", observation_tower, {"h": 77.0}, LANDMARK_BUDGET, "observation_tower", "+Z",
            "Concrete core, helical stair, deck at 70 m, 18 red tubular ribs fanning to the +Z side."),
    KitSpec("sphere", "landmark", sphere_venue, {"w": 157.0, "h": 112.0, "d": 157.0}, LANDMARK_BUDGET, "sphere", "+Z",
            "LED-skinned sphere: 157 m wide x 112 m high, centre at 33.5 m; blank emissive skin (no content), entrance on +Z."),
    KitSpec("geodesic_sphere", "landmark", geodesic_sphere, {"w": 76.0, "h": 62.0, "d": 76.0}, LANDMARK_BUDGET, "geodesic_sphere", "+Z",
            "Open double-layer geodesic lattice (frequency 10), 76 m diameter, 62 m high, with an inner pavilion."),
    KitSpec("gridshell_canopy", "landmark", gridshell_canopy, {"d": 217.0}, LANDMARK_BUDGET, "gridshell_canopy", "+Z",
            "Two hotel blocks either side of a 34 m track corridor along Z, link bridge at 22-27.6 m, diamond gridshell 217 m long. Use yaw 'track'."),
    KitSpec("flame_tower", "landmark", flame_tower_kit, {"h": 182.0}, LANDMARK_BUDGET, "flame_towers", "+X",
            "One flame-shaped glass tower (182 m), teardrop plan with the tip and lean towards +X."),
    KitSpec("flame_towers", "landmark", flame_towers, {"h": 182.0}, LANDMARK_BUDGET, "flame_towers", "+X",
            "Trio 182/162/140 m on a shared podium, tips facing outwards; origin at the trio centre."),
    KitSpec("membrane_canopy", "landmark", membrane_canopy, {"w": 59.7, "h": 15.0, "d": 59.7}, LANDMARK_BUDGET, "membrane_canopy", "+Z",
            "Hypar tensile canopy 40 x 40 m on four masts (corners 14 / 8 m); masts at +-21.6 m, stays to ground anchors at +-29 m."),
    KitSpec("podium_bridge", "landmark", podium_bridge, {"w": 54.0, "h": 12.3}, LANDMARK_BUDGET, "podium_bridge", "+Z",
            "Bridge across the track (X), deck underside 6.5 m, glazed walkway, balcony on +Z, stair towers. Use yaw 'track'."),
    KitSpec("sculpture_bull", "landmark", sculpture_bull, {"h": 8.7, "d": 16.4}, LANDMARK_BUDGET, "sculpture", "+Z",
            "Faceted metal sculpture of a charging bull (generic animal form, no marks) on a 1.2 m plinth, 8.7 m high, 16.4 m long; head towards +Z."),
    KitSpec("stadium_bowl", "landmark", stadium_bowl, {"w": 220.0, "h": 32.0, "d": 172.0}, LANDMARK_BUDGET, "stadium_bowl", "+Z",
            "Closed elliptical bowl, two tiers, outer facade, cantilever roof ring."),
    KitSpec("stadium_bowl_segment", "landmark", stadium_bowl_segment, {"h": 32.0}, LANDMARK_BUDGET, "stadium_bowl", "+X",
            "10-degree segment of a 110 m radius bowl; array by rotating about (-89.1, 0, 0) in local X (the bowl centre)."),
]
KIT_BY_NAME = {k.name: k for k in KITS}


# =============================================================================================
# Bake / check
# =============================================================================================

def build_kit(spec: KitSpec) -> tuple[list[Mesh], list[Socket]]:
    lods: list[Mesh] = []
    sockets: list[Socket] = []
    for lod in range(3):
        m = Mesh()
        r = spec.build(m, lod)
        if lod == 0 and r:
            sockets = list(r)
        lods.append(m)
    return lods, sockets


def _dims(m: Mesh) -> list[float]:
    lo, hi = m.bounds()
    return [round(float(v), 3) for v in (hi - lo)]


def dims_check(spec: KitSpec, dims: list[float]) -> dict[str, Any]:
    out = {}
    for key, ax in (("w", 0), ("h", 1), ("d", 2)):
        if key in spec.doc_dims:
            want = spec.doc_dims[key]
            got = dims[ax]
            out[key] = {"doc_m": want, "got_m": got, "err_pct": round(100.0 * (got - want) / want, 2), "ok": abs(got - want) <= 0.05 * want}
    return out


def bake(names: list[str], out_dir: Path) -> dict[str, Any]:
    index: dict[str, Any] = {}
    for spec in KITS:
        if names and spec.name not in names:
            continue
        lods, sockets = build_kit(spec)
        tris = [m.tris() for m in lods]
        dims = _dims(lods[0])
        lo, hi = lods[0].bounds()
        mats = sorted({k for m in lods for k in m.parts})
        extras = {"kit": spec.name, "category": spec.category, "kind": spec.kind, "front": spec.front,
                  "dims_m": dims, "tris": tris, "generator": GENERATOR, "notes": spec.notes}
        info = write_glb(out_dir / f"{spec.name}.glb", spec.name, lods, sockets, extras, spec.coverage)
        index[spec.name] = {
            "file": f"{spec.name}.glb", "category": spec.category, "kind": spec.kind, "front": spec.front,
            "dims_m": {"w": dims[0], "h": dims[1], "d": dims[2]},
            "bounds_m": {"min": [round(float(v), 3) for v in lo], "max": [round(float(v), 3) for v in hi]},
            "doc_dims_m": spec.doc_dims, "dims_check": dims_check(spec, dims),
            "tris": {"LOD0": tris[0], "LOD1": tris[1], "LOD2": tris[2]}, "budget_lod0": spec.budget,
            "materials": [f"M_{k}" for k in mats], "venue_materials": [k for k in mats if MATERIALS[k].get("venue")],
            "sockets": [{"name": s.name, "type": s.type, "pos": [round(float(v), 4) for v in s.pos],
                         "dir": [round(float(v), 4) for v in _unit(s.dir)], "fov_deg": s.fov_deg, "lumens": s.lumens, "color_k": s.color_k}
                        for s in sockets],
            "screen_coverage": spec.coverage, "notes": spec.notes, "bytes": info["bytes"], "sha256": info["sha256"],
        }
        print(f"[bake-kit] {spec.name:22s} tris {tris[0]:>7d} / {tris[1]:>6d} / {tris[2]:>5d}  dims {dims}  "
              f"{len(sockets)} sockets  {info['bytes'] / 1024:.0f} KiB", flush=True)
    return index


def write_index(out_dir: Path, index: dict[str, Any], partial: bool) -> None:
    path = out_dir / "index.json"
    old: dict[str, Any] = {}
    if partial and path.is_file():
        try:
            old = json.loads(path.read_text(encoding="utf-8")).get("kits", {})
        except Exception:  # noqa: BLE001
            old = {}
    kits = {**old, **index}
    kinds: dict[str, list[str]] = {}
    for name, k in sorted(kits.items()):
        if k.get("kind"):
            kinds.setdefault(k["kind"], []).append(name)
    doc = {
        "schema": "stint-kit-index/1",
        "generator": GENERATOR,
        "convention": {
            "units": "metres, Y up", "origin": "base centre on the ground (linear modules: module centreline)",
            "forward": "+Z; kit.py rotates by the landmark yaw like MeshBuf.add_box",
            "front": "per kit: '+Z' point props face the track along +Z; '+X' linear modules run along Z and face the track at +X",
            "lods": "root node = LOD0 (the only node in the scene); MSFT_lod ids -> LOD1, LOD2; extras.MSFT_screencoverage",
            "sockets": "children of the root named SOCKET_*; local -Z = aim direction; KHR_lights_punctual spots on light sockets",
            "materials": "M_<Name>; venue names reuse the circuit material in kit.py, others become Kit_<Name>",
        },
        "landmark_kinds": kinds,
        "kits": dict(sorted(kits.items())),
    }
    path.write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8")


def check(out_dir: Path) -> int:
    """Re-read every kit: parse with circuit_builder.kit (LOD0), parse LOD chain, budgets, dims."""
    sys.path.insert(0, str(ROOT / "unreal" / "Tools"))
    import importlib

    kitmod = importlib.import_module("circuit_builder.kit")
    report = {"kits": {}, "failures": []}
    for spec in KITS:
        p = out_dir / f"{spec.name}.glb"
        r: dict[str, Any] = {"exists": p.is_file()}
        if not p.is_file():
            report["failures"].append(f"{spec.name}: missing")
            report["kits"][spec.name] = r
            continue
        data = p.read_bytes()
        js_len = struct.unpack_from("<I", data, 12)[0]
        doc = json.loads(data[20:20 + js_len])
        root = doc["nodes"][doc["scenes"][doc["scene"]]["nodes"][0]]
        lod_ids = root.get("extensions", {}).get("MSFT_lod", {}).get("ids", [])
        tri_counts = []
        for ni in [doc["scenes"][0]["nodes"][0]] + lod_ids:
            mesh = doc["meshes"][doc["nodes"][ni]["mesh"]]
            tri_counts.append(sum(doc["accessors"][pr["indices"]]["count"] // 3 for pr in mesh["primitives"]))
        r["lods"] = len(tri_counts)
        r["tris"] = tri_counts
        r["budget"] = spec.budget
        r["budget_ok"] = tri_counts[0] <= spec.budget and all(t <= spec.budget for t in tri_counts)
        r["lod_monotonic"] = all(a >= b for a, b in zip(tri_counts, tri_counts[1:]))
        kitmod._CACHE.pop(spec.name, None)
        old_dir = kitmod.KIT_DIR
        kitmod.KIT_DIR = out_dir
        try:
            k = kitmod.load_kit(spec.name)
        finally:
            kitmod.KIT_DIR = old_dir
        if k is None:
            r["kit_py"] = "unreadable"
            report["failures"].append(f"{spec.name}: kit.py could not load it")
        else:
            lo, hi = k.bounds
            dims = [round(float(v), 3) for v in (hi - lo)]
            r["kit_py"] = {"prims": len(k.prims), "tris": int(sum(len(q.indices) for q in k.prims) // 3), "dims_m": dims,
                           "materials": sorted({q.material for q in k.prims})}
            r["dims_check"] = dims_check(spec, dims)
            if r["kit_py"]["tris"] != tri_counts[0]:
                report["failures"].append(f"{spec.name}: kit.py loaded {r['kit_py']['tris']} tris, LOD0 has {tri_counts[0]} (LODs leaked into the scene?)")
            for key, c in r["dims_check"].items():
                if not c["ok"]:
                    report["failures"].append(f"{spec.name}: {key} {c['got_m']} m vs documented {c['doc_m']} m ({c['err_pct']} %)")
            nb = sum(1 for q in k.prims if not np.isfinite(q.positions).all())
            if nb:
                report["failures"].append(f"{spec.name}: non-finite positions")
            nl = [float(np.abs(np.linalg.norm(q.normals, axis=1) - 1.0).max()) for q in k.prims]
            r["normal_len_err_max"] = round(max(nl), 6)
            if max(nl) > 1e-3:
                report["failures"].append(f"{spec.name}: normals not unit length (max err {max(nl):.4f})")
            # The venue writer computes tangents for normal-mapped materials (miami_glb.tangents); it must stay finite.
            try:
                tangents = importlib.import_module("miami_glb").tangents
                for q in k.prims:
                    tg = tangents(q.positions, q.normals, q.uv, q.indices)
                    if not np.isfinite(tg).all():
                        report["failures"].append(f"{spec.name}: non-finite tangents on {q.material}")
                        break
                r["tangents_finite"] = True
            except ImportError:
                r["tangents_finite"] = None
        if r["lods"] != 3:
            report["failures"].append(f"{spec.name}: {r['lods']} LODs")
        if not r["budget_ok"]:
            report["failures"].append(f"{spec.name}: LOD0 {tri_counts[0]} tris > budget {spec.budget}")
        if not r["lod_monotonic"]:
            report["failures"].append(f"{spec.name}: LOD triangle counts not decreasing {tri_counts}")
        report["kits"][spec.name] = r
    report["ok"] = not report["failures"]
    print(json.dumps({"ok": report["ok"], "failures": report["failures"]}, indent=1))
    return 0 if report["ok"] else 1


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--only", nargs="*", default=[], help="kit names to bake (default: all)")
    ap.add_argument("--out", default=str(KIT_DIR), help="output folder (default unreal/Assets/_shared/kit)")
    ap.add_argument("--check", action="store_true", help="verify the folder instead of baking")
    ap.add_argument("--list", action="store_true", help="print the kit table")
    a = ap.parse_args()
    out = Path(a.out).resolve()
    if a.list:
        for k in KITS:
            print(f"{k.name:22s} {k.category:14s} kind={k.kind or '-':18s} front={k.front}  {k.doc_dims}  budget {k.budget}")
        return 0
    if a.check:
        return check(out)
    unknown = [n for n in a.only if n not in KIT_BY_NAME]
    if unknown:
        print(f"unknown kit(s): {unknown}; known: {sorted(KIT_BY_NAME)}", file=sys.stderr)
        return 2
    out.mkdir(parents=True, exist_ok=True)
    index = bake(a.only, out)
    write_index(out, index, partial=bool(a.only))
    print(f"[bake-kit] wrote {len(index)} kit(s) + index.json to {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
