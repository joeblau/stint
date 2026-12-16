"""Reusable landmark/prop kit loader (unreal/Assets/_shared/kit/<name>.glb).

Wave 3 (W3-KIT) bakes generic, logo-free kit meshes; landmarks.py places them when a landmark
entry names ``kit`` and the file exists, and falls back to its procedural form otherwise.

KIT FILE CONVENTION
    Binary glTF 2.0, Y-up metres, origin at the BASE CENTRE on the ground, +Z = the landmark's
    forward direction (rotated by the landmark yaw exactly like MeshBuf.add_box: local +Z maps to
    (sin yaw, 0, cos yaw)). Node TRS/matrix transforms are applied. Every primitive needs
    POSITION and indices (or is drawn as a triangle list); NORMAL and TEXCOORD_0 are optional.
    Material names select the venue material: 'Steel', 'Concrete', 'GlassDark', 'FloodlightLED',
    'StadiumRoof', ... (with or without the 'M_' prefix) reuse the venue material of that name;
    any other material is registered as 'Kit_<name>' using its baseColorFactor (textures are not
    imported in wave 1).

API
    kit_path(name) -> Path                Path of <name>.glb (may not exist).
    load_kit(name) -> Kit | None          Parsed kit (cached by mtime), None if absent/unreadable.
    place(kit, origin, yaw, scale=1.0) -> list[KitPrim]
                                          World-space copies of the primitives.
    Kit.bounds -> (min_xyz, max_xyz); Kit.height -> float.
"""
from __future__ import annotations

import json
import math
import os
import struct
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

# STINT_KIT_DIR points tests / CI at another kit folder
KIT_DIR = Path(os.environ.get("STINT_KIT_DIR") or (Path(__file__).resolve().parents[2] / "Assets" / "_shared" / "kit"))

__all__ = ["KIT_DIR", "Kit", "KitPrim", "kit_path", "load_kit", "place"]


@dataclass
class KitPrim:
    mesh: str
    material: str
    color: tuple[float, float, float, float]
    positions: np.ndarray   # (N, 3) float32
    normals: np.ndarray     # (N, 3) float32
    uv: np.ndarray          # (N, 2) float32
    indices: np.ndarray     # (M,) uint32, triangle list
    emissive: tuple[float, float, float] | None = None   # glTF emissiveFactor (None: not emissive)


@dataclass
class Kit:
    name: str
    path: Path
    prims: list[KitPrim] = field(default_factory=list)

    @property
    def bounds(self) -> tuple[np.ndarray, np.ndarray]:
        if not self.prims:
            z = np.zeros(3, dtype=np.float32)
            return z, z
        p = np.vstack([q.positions for q in self.prims])
        return p.min(axis=0), p.max(axis=0)

    @property
    def height(self) -> float:
        lo, hi = self.bounds
        return float(hi[1] - lo[1])


_CACHE: dict[str, tuple[int, Kit | None]] = {}

_COMP = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
_NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def kit_path(name: str) -> Path:
    return KIT_DIR / f"{name}.glb"


def _read_glb(path: Path) -> tuple[dict[str, Any], bytes]:
    data = path.read_bytes()
    magic, _version, _length = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF":
        raise ValueError(f"{path.name}: not a binary glTF")
    off = 12
    doc: dict[str, Any] | None = None
    blob = b""
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from("<I4s", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == b"JSON":
            doc = json.loads(chunk.decode("utf-8"))
        elif ctype == b"BIN\x00":
            blob = chunk
        off += 8 + clen
    if doc is None:
        raise ValueError(f"{path.name}: no JSON chunk")
    return doc, blob


def _accessor(doc: dict[str, Any], blob: bytes, idx: int) -> np.ndarray:
    a = doc["accessors"][idx]
    n = _NCOMP[a["type"]]
    dt = np.dtype(_COMP[a["componentType"]]).newbyteorder("<")
    count = int(a["count"])
    if "bufferView" not in a:
        return np.zeros((count, n), dtype=np.float32)
    v = doc["bufferViews"][a["bufferView"]]
    base = int(v.get("byteOffset", 0)) + int(a.get("byteOffset", 0))
    stride = int(v.get("byteStride", 0))
    item = dt.itemsize * n
    if stride and stride != item:
        rows = [np.frombuffer(blob, dt, n, base + k * stride) for k in range(count)]
        arr = np.vstack(rows) if rows else np.zeros((0, n), dt)
    else:
        arr = np.frombuffer(blob, dt, count * n, base).reshape(count, n)
    arr = arr.astype(np.float32 if a["componentType"] == 5126 or a.get("normalized") else np.int64)
    if a.get("normalized") and a["componentType"] != 5126:
        arr = arr / float(np.iinfo(_COMP[a["componentType"]]).max)
    return arr


def _node_matrix(node: dict[str, Any]) -> np.ndarray:
    if "matrix" in node:
        return np.asarray(node["matrix"], dtype=np.float64).reshape(4, 4).T
    m = np.eye(4)
    s = np.asarray(node.get("scale", [1, 1, 1]), dtype=np.float64)
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    r = np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ])
    m[:3, :3] = r * s[None, :]
    m[:3, 3] = node.get("translation", [0, 0, 0])
    return m


def _parse(name: str, path: Path) -> Kit:
    doc, blob = _read_glb(path)
    mats = doc.get("materials", [])
    kit = Kit(name=name, path=path)
    nodes = doc.get("nodes", [])
    scene = doc.get("scenes", [{}])[doc.get("scene", 0)] if doc.get("scenes") else {"nodes": list(range(len(nodes)))}

    def visit(ni: int, parent: np.ndarray) -> None:
        node = nodes[ni]
        m = parent @ _node_matrix(node)
        if "mesh" in node:
            mesh = doc["meshes"][node["mesh"]]
            nrm_m = np.linalg.inv(m[:3, :3]).T
            for prim in mesh.get("primitives", []):
                if prim.get("mode", 4) != 4 or "POSITION" not in prim.get("attributes", {}):
                    continue
                att = prim["attributes"]
                pos = _accessor(doc, blob, att["POSITION"])[:, :3].astype(np.float64)
                nrm = _accessor(doc, blob, att["NORMAL"])[:, :3].astype(np.float64) if "NORMAL" in att else None
                uv = _accessor(doc, blob, att["TEXCOORD_0"])[:, :2].astype(np.float32) if "TEXCOORD_0" in att else np.zeros((len(pos), 2), np.float32)
                if "indices" in prim:
                    idx = _accessor(doc, blob, prim["indices"]).reshape(-1).astype(np.uint32)
                else:
                    idx = np.arange(len(pos), dtype=np.uint32)
                pos = pos @ m[:3, :3].T + m[:3, 3]
                if nrm is None:
                    nrm = np.zeros_like(pos)
                    tri = idx.reshape(-1, 3)
                    fn = np.cross(pos[tri[:, 1]] - pos[tri[:, 0]], pos[tri[:, 2]] - pos[tri[:, 0]])
                    for c in range(3):
                        np.add.at(nrm, tri[:, c], fn)
                else:
                    nrm = nrm @ nrm_m.T
                nrm /= np.maximum(1e-9, np.linalg.norm(nrm, axis=1))[:, None]
                mi = prim.get("material")
                mname, col, emis = "Kit", (0.8, 0.8, 0.8, 1.0), None
                if mi is not None and mi < len(mats):
                    mname = str(mats[mi].get("name") or f"Kit{mi}")
                    col = tuple(float(c) for c in mats[mi].get("pbrMetallicRoughness", {}).get("baseColorFactor", [0.8, 0.8, 0.8, 1.0]))
                    # textured kits declare the average texture colour (linear) for untextured fallbacks
                    fb = (mats[mi].get("extras") or {}).get("fallbackColorLinear")
                    if isinstance(fb, (list, tuple)) and len(fb) >= 3:
                        col = (float(fb[0]), float(fb[1]), float(fb[2]), float(fb[3]) if len(fb) > 3 else 1.0)
                    ef = mats[mi].get("emissiveFactor")
                    if isinstance(ef, (list, tuple)) and len(ef) >= 3 and max(float(v) for v in ef[:3]) > 0.0:
                        emis = (float(ef[0]), float(ef[1]), float(ef[2]))
                if mname.startswith("M_"):
                    mname = mname[2:]
                kit.prims.append(KitPrim(mesh=str(mesh.get("name", name)), material=mname, color=col,  # type: ignore[arg-type]
                                         positions=pos.astype(np.float32), normals=nrm.astype(np.float32), uv=uv, indices=idx,
                                         emissive=emis))
        for ci in node.get("children", []):
            visit(ci, m)

    for ni in scene.get("nodes", []):
        visit(ni, np.eye(4))
    return kit


def load_kit(name: str | None) -> Kit | None:
    """Load unreal/Assets/_shared/kit/<name>.glb (None when the kit is absent or unreadable)."""
    if not name:
        return None
    path = kit_path(name)
    if not path.is_file():
        return None
    mt = path.stat().st_mtime_ns
    hit = _CACHE.get(name)
    if hit is not None and hit[0] == mt:
        return hit[1]
    try:
        kit: Kit | None = _parse(name, path)
        if kit is not None and not kit.prims:
            kit = None
    except Exception as e:  # noqa: BLE001 - a broken kit must never break a venue build
        print(f"[kit] {path.name}: unreadable ({e}); using the procedural fallback", file=sys.stderr)
        kit = None
    _CACHE[name] = (mt, kit)
    return kit


def place(kit: Kit, origin: Any, yaw: float, scale: float = 1.0) -> list[KitPrim]:
    """World-space copies of the kit primitives: scale, rotate by yaw (MeshBuf.add_box convention), translate."""
    o = np.asarray(origin, dtype=np.float64).reshape(3)
    cy, sy = math.cos(yaw), math.sin(yaw)
    rot = np.array([[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]])
    out = []
    for p in kit.prims:
        pos = (p.positions.astype(np.float64) * scale) @ rot.T + o
        nrm = p.normals.astype(np.float64) @ rot.T
        out.append(KitPrim(mesh=p.mesh, material=p.material, color=p.color, positions=pos.astype(np.float32),
                           normals=nrm.astype(np.float32), uv=p.uv, indices=p.indices, emissive=p.emissive))
    return out
