"""Find the highest solid support below a verge, including a buried pit box."""
import numpy as np


def supported_height(edge, terrain, roof):
    """Project vertical rays onto the actual tunnel mesh, including sloped slabs."""
    if roof is None:
        return terrain
    vertices, indices = roof[:2]
    support = terrain.copy()
    xz = edge[:, [0, 2]]
    for a, b, c in vertices[indices.reshape(-1, 3)]:
        u, v = b - a, c - a
        det = u[0] * v[2] - u[2] * v[0]
        if abs(det) < 1e-7:
            continue
        dx, dz = (xz - a[[0, 2]]).T
        s = (dx * v[2] - dz * v[0]) / det
        t = (dz * u[0] - dx * u[2]) / det
        y = a[1] + s * u[1] + t * v[1]
        inside = (s >= -1e-5) & (t >= -1e-5) & (s + t <= 1.00001) & (y <= edge[:, 1])
        support[inside] = np.maximum(support[inside], y[inside])
    return support
