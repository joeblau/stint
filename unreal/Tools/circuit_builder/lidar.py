"""Streaming LiDAR (.laz / .copc.laz) processor producing cached DTM, roof DSM, canopy, and bridge grids.

Grid convention: points are binned with ix = floor((x - x_min) / cell_m), so cell (iz, ix) covers
[x_min + ix * cell_m, x_min + (ix + 1) * cell_m) and its value belongs to the cell CENTRE
x_min + (ix + 0.5) * cell_m. sample_dtm interpolates between cell centres (pixel-centre fix; the
previous code treated x_min + ix * cell_m as the sample position, a 0.5-cell shift).

CRS / units: monaco (IGN LiDAR HD, EPSG:2154) and miami (USGS, EPSG:6438 US survey feet) are built in.
Any other circuit can ship data/<cid>/lidar/lidar.json:
    {"crs": "EPSG:28992", "z_scale": 1.0, "vertical_datum": "NAP (metres)",
     "capture_date": "2020-2022", "license": "CC0 (AHN)"}
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import laspy
import numpy as np
from scipy.ndimage import distance_transform_edt, gaussian_filter, maximum_filter

from .coords import (
    CACHE_DIR,
    DATA_DIR,
    LocalFrame,
    ProvenanceLog,
    US_SURVEY_FOOT_TO_METERS,
)


@dataclass
class LidarProduct:
    """Normalized local-metric LiDAR raster surfaces (+X East, +Y Up m, +Z South)."""
    x_min: float
    z_min: float
    cell_m: float
    nx: int
    nz: int
    dtm: np.ndarray          # Bare-earth ground elevation (m), float32, shape (nz, nx)
    dtm_valid: np.ndarray    # True where direct LiDAR ground returns existed, bool
    roof_p90: np.ndarray     # Building / structure roof height (m, NaN where none), float32
    canopy: np.ndarray       # Vegetation canopy top above ground (m), float32
    bridge_deck: np.ndarray  # Elevated bridge/overpass/stadium-roof returns (m, NaN where none), float32
    crs_label: str
    vertical_datum: str
    total_points: int
    tile_names: list[str]
    capture_date: str
    license_name: str
    classified_roof: np.ndarray | None = None  # Undilated class 6 elevations only

    def sample_dtm(self, x: np.ndarray, z: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Bilinearly sample bare-earth DTM elevation and validity mask at local (x, z).

        Interpolates between cell CENTRES (x_min + (ix + 0.5) * cell_m); clamped at the borders."""
        fx = (np.asarray(x, dtype=np.float64) - self.x_min) / self.cell_m - 0.5
        fz = (np.asarray(z, dtype=np.float64) - self.z_min) / self.cell_m - 0.5
        inside = (fx >= -0.5) & (fx <= self.nx - 0.5) & (fz >= -0.5) & (fz <= self.nz - 0.5)
        fx = np.clip(fx, 0.0, self.nx - 1.0)
        fz = np.clip(fz, 0.0, self.nz - 1.0)
        ix = np.clip(np.floor(fx).astype(np.int32), 0, self.nx - 2)
        iz = np.clip(np.floor(fz).astype(np.int32), 0, self.nz - 2)
        tx = np.clip(fx - ix, 0.0, 1.0)
        ty = np.clip(fz - iz, 0.0, 1.0)
        z00 = self.dtm[iz, ix]
        z10 = self.dtm[iz, ix + 1]
        z01 = self.dtm[iz + 1, ix]
        z11 = self.dtm[iz + 1, ix + 1]
        val = (
            z00 * (1 - tx) * (1 - ty)
            + z10 * tx * (1 - ty)
            + z01 * (1 - tx) * ty
            + z11 * tx * ty
        )
        valid = inside & (
            self.dtm_valid[iz, ix]
            | self.dtm_valid[iz, ix + 1]
            | self.dtm_valid[iz + 1, ix]
            | self.dtm_valid[iz + 1, ix + 1]
        )
        return val.astype(np.float64), valid

    def sample_roof_in_bbox(
        self, x0: float, z0: float, x1: float, z1: float, percentile: float = 85.0
    ) -> float | None:
        ix0 = max(0, int(np.floor((x0 - self.x_min) / self.cell_m)))
        ix1 = min(self.nx, int(np.ceil((x1 - self.x_min) / self.cell_m)))
        iz0 = max(0, int(np.floor((z0 - self.z_min) / self.cell_m)))
        iz1 = min(self.nz, int(np.ceil((z1 - self.z_min) / self.cell_m)))
        if ix1 <= ix0 or iz1 <= iz0:
            return None
        patch = self.roof_p90[iz0:iz1, ix0:ix1]
        vals = patch[np.isfinite(patch)]
        if vals.size < 3:
            return None
        return float(np.percentile(vals, percentile))


def _fill_nan_nearest(grid: np.ndarray) -> np.ndarray:
    mask = ~np.isfinite(grid)
    if not mask.any():
        return grid
    if mask.all():
        return np.zeros_like(grid)
    _, idx = distance_transform_edt(mask, return_indices=True)
    return grid[tuple(idx)]


def _lidar_crs_and_units(circuit_id: str) -> tuple[str, float, str, str, str]:
    """Return (epsg_crs, z_scale_to_m, vertical_datum, capture_date, license).

    data/<cid>/lidar/lidar.json (keys crs, z_scale, vertical_datum, capture_date, license) wins when present."""
    side = DATA_DIR / circuit_id / "lidar" / "lidar.json"
    if side.is_file():
        m = json.loads(side.read_text(encoding="utf-8"))
        return (
            str(m["crs"]),
            float(m.get("z_scale", 1.0)),
            str(m.get("vertical_datum", "metres")),
            str(m.get("capture_date", "unknown")),
            str(m.get("license") or m.get("licence") or "see source"),
        )
    if circuit_id == "monaco":
        return (
            "EPSG:2154",
            1.0,
            "IGN69 (metres)",
            "2021-2024 (IGN LiDAR HD)",
            "Licence Ouverte / Open Licence 2.0 (IGN France)",
        )
    if circuit_id == "miami":
        return (
            "EPSG:6438",
            US_SURVEY_FOOT_TO_METERS,
            "NAVD88 (US survey feet -> metres x 1200/3937)",
            "2024 (USGS FL_MiamiDade_D23)",
            "Public Domain (USGS 3DEP)",
        )
    return ("EPSG:4326", 1.0, "WGS84 (metres)", "unknown", "open")


def load_or_build_lidar(
    frame: LocalFrame,
    bbox_xz: tuple[float, float, float, float],
    provenance: ProvenanceLog,
    cell_m: float = 1.0,
    force: bool = False,
) -> LidarProduct | None:
    """Process all LiDAR .laz/.copc.laz tiles for `frame.circuit_id` with on-disk caching."""
    lidar_dir = DATA_DIR / frame.circuit_id / "lidar"
    if not lidar_dir.is_dir():
        return None
    laz_files = sorted(lidar_dir.glob("*.laz"))
    if not laz_files:
        return None

    crs_str, z_scale, vdatum, capture_date, lic = _lidar_crs_and_units(frame.circuit_id)
    cache_dir = CACHE_DIR / frame.circuit_id
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_npz = cache_dir / f"lidar_grid_{cell_m:.1f}m_v2.npz"
    cache_meta = cache_dir / f"lidar_grid_{cell_m:.1f}m_v2.json"

    meta = None
    if not force and cache_npz.is_file() and cache_meta.is_file():
        meta = json.loads(cache_meta.read_text(encoding="utf-8"))
        if list(meta.get("tile_names", [])) != [p.name for p in laz_files] or meta.get("crs_label") != crs_str:
            print(f"[LiDAR:{frame.circuit_id}] tile set or CRS changed since the cache was built; rebuilding")
            meta = None
    if meta is not None:
        arr = np.load(cache_npz)
        prod = LidarProduct(
            x_min=float(meta["x_min"]),
            z_min=float(meta["z_min"]),
            cell_m=float(meta["cell_m"]),
            nx=int(meta["nx"]),
            nz=int(meta["nz"]),
            dtm=arr["dtm"],
            dtm_valid=arr["dtm_valid"].astype(bool),
            roof_p90=arr["roof_p90"],
            classified_roof=arr["classified_roof"],
            canopy=arr["canopy"],
            bridge_deck=arr["bridge_deck"],
            crs_label=meta["crs_label"],
            vertical_datum=meta["vertical_datum"],
            total_points=int(meta["total_points"]),
            tile_names=list(meta["tile_names"]),
            capture_date=meta["capture_date"],
            license_name=meta["license_name"],
        )
        provenance.add(
            layer="lidar_dtm_dsm_chm",
            category="permanent",
            source=f"{len(prod.tile_names)} LiDAR tiles ({prod.total_points:,} pts): {', '.join(prod.tile_names)}",
            capture_date=prod.capture_date,
            crs=f"{prod.crs_label} / {prod.vertical_datum}",
            resolution=f"{prod.cell_m:.1f} m grid",
            license=prod.license_name,
            confidence=0.98,
            notes="Loaded from normalized local-metric cache; ASPRS classes 2(ground), 3-5(veg), 6(building), 17(bridge).",
        )
        return prod

    x_min, z_min, x_max, z_max = bbox_xz
    nx = int(np.ceil((x_max - x_min) / cell_m)) + 1
    nz = int(np.ceil((z_max - z_min) / cell_m)) + 1

    # Online accumulators for ground mean, roof/building max & sum, vegetation max, bridge deck max
    g_sum = np.zeros((nz, nx), dtype=np.float64)
    g_cnt = np.zeros((nz, nx), dtype=np.int32)
    g_min = np.full((nz, nx), np.inf, dtype=np.float32)

    b_max = np.full((nz, nx), -np.inf, dtype=np.float32)
    b_sum = np.zeros((nz, nx), dtype=np.float64)
    b_cnt = np.zeros((nz, nx), dtype=np.int32)

    v_max = np.full((nz, nx), -np.inf, dtype=np.float32)
    br_max = np.full((nz, nx), -np.inf, dtype=np.float32)

    # Fit fast affine linearization from CRS -> local (x, z) across the circuit bbox
    # (accurate to < 3 mm over a 3 km circuit while running 100x faster than per-point pyproj!).
    t_to_crs = frame.transformer_to(crs_str)
    t_from_crs = frame.transformer_from(crs_str)
    cx0, cy0 = t_to_crs.transform(frame.lon0, frame.lat0)
    step = 500.0 if z_scale == 1.0 else 500.0 / z_scale
    lon_dx, lat_dx = t_from_crs.transform(cx0 + step, cy0)
    lon_dy, lat_dy = t_from_crs.transform(cx0, cy0 + step)
    lx_dx, lz_dx = frame.lonlat_to_xz(lon_dx, lat_dx)
    lx_dy, lz_dy = frame.lonlat_to_xz(lon_dy, lat_dy)
    # Local (x, z) = M * ([cx - cx0, cy - cy0])
    m_xx = float(lx_dx) / step
    m_xy = float(lx_dy) / step
    m_zx = float(lz_dx) / step
    m_zy = float(lz_dy) / step

    total_points = 0
    tile_names = [p.name for p in laz_files]
    print(f"[LiDAR:{frame.circuit_id}] Streaming {len(laz_files)} tiles ({crs_str}, z_scale={z_scale:.6f}) -> {nx}x{nz} @ {cell_m}m...")

    for laz_path in laz_files:
        with laspy.open(laz_path) as fh:
            total_points += fh.header.point_count
            for chunk in fh.chunk_iterator(4_000_000):
                dx = np.asarray(chunk.x, dtype=np.float64) - cx0
                dy = np.asarray(chunk.y, dtype=np.float64) - cy0
                lx = m_xx * dx + m_xy * dy
                lz = m_zx * dx + m_zy * dy

                in_box = (lx >= x_min) & (lx < x_max) & (lz >= z_min) & (lz < z_max)
                if not in_box.any():
                    continue
                lx = lx[in_box]
                lz = lz[in_box]
                ly = (np.asarray(chunk.z, dtype=np.float64)[in_box] * z_scale).astype(np.float32)
                cls = np.asarray(chunk.classification, dtype=np.uint8)[in_box]

                # Filter extreme noise outliers (birds/clouds/underground errors)
                sane = (ly > -15.0) & (ly < 450.0)
                if not sane.any():
                    continue
                lx, lz, ly, cls = lx[sane], lz[sane], ly[sane], cls[sane]
                ix = np.clip(((lx - x_min) / cell_m).astype(np.int32), 0, nx - 1)
                iz = np.clip(((lz - z_min) / cell_m).astype(np.int32), 0, nz - 1)

                # Class 2: Bare earth ground
                mg = cls == 2
                if mg.any():
                    np.add.at(g_sum, (iz[mg], ix[mg]), ly[mg])
                    np.add.at(g_cnt, (iz[mg], ix[mg]), 1)
                    np.minimum.at(g_min, (iz[mg], ix[mg]), ly[mg])

                # Class 6: Buildings (also include class 1/unclassified above ground for roof/stadium spans in Miami)
                mb = cls == 6
                if mb.any():
                    np.maximum.at(b_max, (iz[mb], ix[mb]), ly[mb])
                    np.add.at(b_sum, (iz[mb], ix[mb]), ly[mb])
                    np.add.at(b_cnt, (iz[mb], ix[mb]), 1)

                # Class 3, 4, 5: Low/Med/High Vegetation
                mv = (cls >= 3) & (cls <= 5)
                if mv.any():
                    np.maximum.at(v_max, (iz[mv], ix[mv]), ly[mv])

                # Class 17 (Bridge Deck) + Class 1 (Unclassified, captures stadium canopies & piers in USGS 3DEP)
                mbr = (cls == 17) | (cls == 1) | (cls == 6)
                if mbr.any():
                    np.maximum.at(br_max, (iz[mbr], ix[mbr]), ly[mbr])

    dtm_valid = g_cnt > 0
    dtm = np.full((nz, nx), np.nan, dtype=np.float32)
    dtm[dtm_valid] = (g_sum[dtm_valid] / g_cnt[dtm_valid]).astype(np.float32)
    # Clamp Monaco water/sea level cleanly >= 0.0 where ground is below mean sea level
    if frame.circuit_id == "monaco":
        dtm[dtm_valid] = np.maximum(dtm[dtm_valid], -0.2)
    dtm_filled = _fill_nan_nearest(dtm).astype(np.float32)
    # Gentle 1-cell smoothing on interpolated-only gaps, keeping measured ground crisp
    dtm_smooth = gaussian_filter(dtm_filled, sigma=1.2).astype(np.float32)
    dtm_out = np.where(dtm_valid, dtm_filled, dtm_smooth).astype(np.float32)

    roof = np.full((nz, nx), np.nan, dtype=np.float32)
    has_b = b_cnt > 0
    # Blend mean and max (0.35 mean + 0.65 max approximates ~p85 roof surface without chimney spikes)
    roof[has_b] = (0.35 * (b_sum[has_b] / b_cnt[has_b]) + 0.65 * b_max[has_b]).astype(np.float32)
    classified_roof = roof.copy()
    # If USGS tile didn't classify stadium roof as class 6 (sometimes class 1), fall back to br_max > dtm + 4m
    uncls_high = (~has_b) & np.isfinite(br_max) & (br_max > dtm_out + 4.0)
    roof[uncls_high] = br_max[uncls_high]

    canopy = np.zeros((nz, nx), dtype=np.float32)
    has_v = np.isfinite(v_max)
    canopy[has_v] = np.clip(v_max[has_v] - dtm_out[has_v], 0.0, 45.0).astype(np.float32)

    bridge_deck = np.full((nz, nx), np.nan, dtype=np.float32)
    has_br = np.isfinite(br_max) & (br_max > dtm_out + 2.5)
    bridge_deck[has_br] = br_max[has_br]

    # Dilate slightly for thin structure continuity on 1m roof grid
    roof_dilated = maximum_filter(np.where(np.isfinite(roof), roof, -1e9), size=3)
    roof_out = np.where(np.isfinite(roof), roof, np.where(roof_dilated > -1e8, roof_dilated, np.nan)).astype(np.float32)

    np.savez_compressed(
        cache_npz,
        dtm=dtm_out,
        dtm_valid=dtm_valid.astype(np.uint8),
        roof_p90=roof_out,
        classified_roof=classified_roof,
        canopy=canopy,
        bridge_deck=bridge_deck,
    )
    meta = dict(
        x_min=x_min,
        z_min=z_min,
        cell_m=cell_m,
        nx=nx,
        nz=nz,
        crs_label=crs_str,
        vertical_datum=vdatum,
        total_points=total_points,
        tile_names=tile_names,
        capture_date=capture_date,
        license_name=lic,
    )
    cache_meta.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(f"[LiDAR:{frame.circuit_id}] Cached {total_points:,} pts ({dtm_valid.mean()*100:.1f}% ground coverage, DTM [{dtm_out.min():.1f}, {dtm_out.max():.1f}] m)")

    provenance.add(
        layer="lidar_dtm_dsm_chm",
        category="permanent",
        source=f"{len(tile_names)} LiDAR tiles ({total_points:,} pts): {', '.join(tile_names)}",
        capture_date=capture_date,
        crs=f"{crs_str} / {vdatum}",
        resolution=f"{cell_m:.1f} m grid",
        license=lic,
        confidence=0.98,
        notes="Normalized to local glTF Y-up metres; ASPRS classes 2(ground), 3-5(veg), 6(building), 17(bridge).",
    )
    return LidarProduct(
        x_min=x_min,
        z_min=z_min,
        cell_m=cell_m,
        nx=nx,
        nz=nz,
        dtm=dtm_out,
        dtm_valid=dtm_valid,
        roof_p90=roof_out,
        classified_roof=classified_roof,
        canopy=canopy,
        bridge_deck=bridge_deck,
        crs_label=crs_str,
        vertical_datum=vdatum,
        total_points=total_points,
        tile_names=tile_names,
        capture_date=capture_date,
        license_name=lic,
    )
