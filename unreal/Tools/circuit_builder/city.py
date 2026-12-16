"""Resolve mapped building volumes in the same metre frame as the road and survey."""
from __future__ import annotations

from collections import defaultdict

import numpy as np
import pyarrow.parquet as pq
from rasterio.features import rasterize, shapes
from rasterio.transform import Affine
from scipy import ndimage
import shapely as sh
from shapely.geometry import shape


def local_polygon(frame, polygon):
    """Project all rings, including open-air courtyards and covered station voids."""
    def project(coords):
        return np.column_stack(frame.lonlat_to_xz(*coords.T))

    local = sh.transform(polygon, project)
    return local if local.is_valid else local.buffer(0)


def measured_roof(lidar, polygon, percentile=78.0):
    """Require coverage inside this footprint. An adjacent tower or bridge is not evidence."""
    if lidar is None or lidar.classified_roof is None:
        return None
    x0, z0, x1, z1 = polygon.bounds
    m = lidar.cell_m
    i = np.arange(max(0, int((x0-lidar.x_min)/m)), min(lidar.nx, int((x1-lidar.x_min)/m)+1))
    j = np.arange(max(0, int((z0-lidar.z_min)/m)), min(lidar.nz, int((z1-lidar.z_min)/m)+1))
    if not i.size or not j.size:
        return None
    inside = sh.contains_xy(polygon, lidar.x_min + (i+.5)*m, lidar.z_min + (j[:, None]+.5)*m)
    roof = lidar.classified_roof[np.ix_(j, i)][inside]
    values = roof[np.isfinite(roof)]
    if len(values) < max(10, polygon.area * .32 / m**2):
        return None
    return float(np.percentile(values, percentile))


def missing_roofs(lidar, footprints, corridor):
    """Conservative infill from contiguous building returns outside mapped lots.

    Mask the filled shells so a canopy over a courtyard never seals the void.
    Do not infer a structure from unclassified high points, bridge decks or trees.
    """
    if lidar is None or lidar.classified_roof is None or not footprints:
        return
    h = lidar.classified_roof - lidar.dtm
    if not np.isfinite(h).any():
        return
    transform = Affine(lidar.cell_m, 0, lidar.x_min, 0, lidar.cell_m, lidar.z_min)
    occupied = [sh.Polygon(p.exterior) for p in footprints]
    if corridor is not None:
        occupied.append(corridor.buffer(6))
    blocked = rasterize(occupied, out_shape=h.shape, transform=transform, all_touched=True)
    blocked = ndimage.binary_dilation(blocked, iterations=2)
    mask = (h > 6) & ~blocked
    mask = ndimage.binary_opening(ndimage.binary_closing(mask), iterations=2) & ~blocked
    for blob, _ in shapes(mask.astype(np.uint8), mask=mask, transform=transform):
        p = shape(blob)
        if not 85 <= p.area <= 6000 or p.area < .52 * p.minimum_rotated_rectangle.area:
            continue
        p = p.simplify(1.6)
        if p.is_valid and measured_roof(lidar, p) is not None:
            yield p


def on_dry_land(lidar, polygon, water):
    if water is not None and polygon.distance(water) < 5:
        return False
    # Monaco survey is IGN69. Low quays can be wider than the water buffer.
    outline = np.asarray(polygon.exterior.coords)
    y, _ = lidar.sample_dtm(outline[:, 0], outline[:, 1])
    return float(np.percentile(y, 25)) > 4.0


def clearance(row):
    return max(0., float(row.get('min_height') or 3.2 * (row.get('min_floor') or 0)))


def mapped_parts(directory, frame):
    """Part heights are measured from the parent datum, even above a podium."""
    parts = defaultdict(list)
    path = directory / 'building_part.parquet'
    if path.is_file():
        for row in pq.read_table(path).to_pylist():
            h = float(row.get('height') or 3.2 * (row.get('num_floors') or 0))
            bottom = clearance(row)
            if row.get('is_underground') or not bottom + 1.5 <= h <= 600:
                continue
            p = local_polygon(frame, sh.from_wkb(row['geometry']))
            if not p.is_empty:
                parts[row['building_id']].append((p, bottom, h))
    return parts


def volumes(shell, parts, bottom, height):
    """Partition a clipped shell into stepped parts, preserving open lower floors.

    Where the mapping is partial, the remaining portion gets the parent height.
    Remove overlapping volume between a low podium and taller wings.
    """
    regions = []
    for p, lo, hi in sorted(parts, key=lambda item: item[2], reverse=True):
        cut = shell.intersection(p)
        if cut.area < 6:
            continue
        for other, a, b in regions:
            if a <= lo and b >= hi:
                cut = cut.difference(other)
        if cut.area >= 6:
            regions.append((cut, lo, hi))
    if regions:
        shell = shell.difference(sh.union_all([p for p, _, _ in regions]))
        # Survey seams between touching parts must not grow into thin towers.
        if shell.area < 10 or shell.buffer(-.65).is_empty:
            return regions
    return regions + [(shell, bottom, height)]


def usable_fragment(piece, original_area):
    return (piece.area >= 18 and (piece.area >= .12 * original_area or piece.area >= 120)
            and not piece.buffer(-.95).is_empty)
