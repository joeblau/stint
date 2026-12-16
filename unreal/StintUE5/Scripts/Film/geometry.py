"""Shared glTF readers and terrain clearance checks for the live and offline sets."""
import struct
import json
import numpy as np

def conform(grid, tri, samples):
    # Re-check triangular faces between the ~10 m terrain posts, including
    # both road edges, pit exit and runoffs. Don't leave terrain over the road.
    n = int(len(grid) ** 0.5)
    uv = (samples[:, ::2] - grid[0, ::2]) * (n - 1) / (grid[-1, ::2] - grid[0, ::2])
    ij = np.clip(uv.astype(int), 0, n - 2)
    u, v = (uv - ij).T
    k = ij[:, 1] * n + ij[:, 0]
    valid = np.isin(k, tri.min(axis=1))
    a = np.stack([k, k + np.where(u > v, 1, n), k + n + 1], axis=1)[valid]
    b = np.stack([1 - np.maximum(u, v), abs(u - v), np.minimum(u, v)], axis=1)[valid]
    gap = (grid[a, 1] * b).sum(1) - samples[valid, 1]
    lower = np.zeros(len(grid))
    np.maximum.at(lower, a, b * ((gap + 0.104) / (b * b).sum(1))[:, None])
    grid[:, 1] -= lower
    assert ((grid[a, 1] * b).sum(1) - samples[valid, 1]).max() < -0.1


def read_glb(path, stem):
    with path.open("rb") as f:
        n = struct.unpack_from("<I", f.read(20), 12)[0]
        doc = json.loads(f.read(n))
        buf = f.read()[8:]

    def data(i):
        a = doc["accessors"][i]
        b = doc["bufferViews"][a["bufferView"]]
        offset = a.get("byteOffset", 0) + b.get("byteOffset", 0)
        dt = {5126: "<f4", 5125: "<u4", 5123: "<u2"}[a["componentType"]]
        return (
            np.frombuffer(buf, dt, b["byteLength"] // np.dtype(dt).itemsize, offset)
            .reshape(a["count"], -1)
            .copy()
        )

    for m in doc["meshes"]:
        name = m["name"]
        if name in ["Permanent_Track_Aprons", "Permanent_Terrain_Ground", "Temporary_Spectators"]:
            continue
        if not (name.startswith(("Permanent_", "Temporary_")) or name.endswith("_" + stem)):
            continue
        yield (
            name,
            [
                (data(a["indices"]).reshape(-1, 3), {k: data(i) for k, i in a["attributes"].items()})
                for a in m["primitives"]
            ],
        )
