"""Locate the circular start lenses on the grid-facing side of the final gantry."""
from pathlib import Path

import numpy as np

from geometry import read_glb


def lenses(points: np.ndarray, road: np.ndarray) -> np.ndarray:
    """Unreal world position (cm), unit face normal and radius (cm) per instance."""
    points = np.asarray(points, dtype=float)
    if points.ndim != 2 or points.shape[1] != 3 or not points.size or not np.isfinite(points).all():
        raise ValueError("Missing or invalid lamp geometry")
    if road.ndim != 2 or road.shape[1] < 4 or len(road) < 3 or not np.isfinite(road[:, :4]).all():
        raise ValueError("Invalid road edges for start lights")
    centre = (road[:, :2] + road[:, 2:4]) * .5
    delta = points[:, ::2].mean(axis=0) - centre
    k = np.argmin(np.sum(delta**2, axis=1))
    upstream = centre[(k - 1) % len(road)] - centre[(k + 1) % len(road)]
    if np.linalg.norm(upstream) < 1.e-6:
        raise ValueError("Cannot determine grid direction at gantry")
    upstream /= np.linalg.norm(upstream)
    if len(points) == 40 * 4:
        # Spa has one separate quad per lens on its custom gantry.
        faces = points.reshape(-1, 4, 3)
    elif len(points) in (5 * 20, 10 * 20):
        # add_box writes top, front, back, left and right quads in that order.
        # Some custom gantries use reversed local axes.
        boxes = points.reshape(-1, 5, 4, 3)
        sides = boxes[:, 1:3]
        front = (sides.mean(axis=2)[:, :, ::2] @ upstream).argmax(axis=1)
        faces = sides[np.arange(len(sides)), front]
    else:
        raise ValueError(f"Unknown start light layout with {len(points)} vertices")
    centres = faces.mean(axis=1)
    horizontal = faces[:, 1] - faces[:, 0]
    width = np.linalg.norm(horizontal, axis=1)
    height = np.ptp(faces[:, :, 1], axis=1)
    normal = np.column_stack((-horizontal[:, 2], np.zeros(len(faces)), horizontal[:, 0]))
    if np.any(np.linalg.norm(normal, axis=1) < 1.e-6):
        raise ValueError("Degenerate start light face")
    normal /= np.linalg.norm(normal, axis=1)[:, None]
    normal[(normal[:, ::2] @ upstream) < 0] *= -1
    if not np.all(normal[:, ::2] @ upstream > .94):
        raise ValueError("Start lenses are not facing the grid")
    # The standard pods contain two vertically stacked lamps. Miami, Las Vegas
    # and Mexico City already have separate housings for the two rows.
    rows = 2 if len(faces) == 5 else 1
    radius = .425 * np.minimum(width, height / rows)
    if not np.all((radius > .09) & (radius < .215)):
        raise ValueError(f"Invalid start lens radius {radius}")
    records = []
    for row in range(rows):
        centres_row = centres + normal * .01
        centres_row[:, 1] += height * ((row + .5) / rows - .5)
        records.append(np.column_stack((centres_row[:, [0, 2, 1]] * 100,
                                        normal[:, [0, 2, 1]], radius * 100)))
    return np.concatenate(records).astype("<f4")


def export_signals(source: Path, folder: Path, stem: str, road: np.ndarray, *, check=False):
    layers = [attrs["POSITION"] for name, groups in read_glb(source, stem)
              if name == "Temporary_Track_StartLights" for _, attrs in groups]
    if len(layers) != 1:
        raise ValueError(f"{source} requires one start signal mesh")
    output = folder / (stem + "Signals.bin")
    data = lenses(layers[0], road).tobytes()
    if check:
        if output.read_bytes() != data:
            raise ValueError(f"Stale start lenses for {stem}")
    else:
        temp = output.with_suffix(".bin.tmp")
        temp.write_bytes(data)
        temp.replace(output)
