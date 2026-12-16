"""Multi-source elevation (national DTM / LiDAR / USGS 1 m / masked Copernicus DSM) and seamless orthophoto fusion.

ELEVATION (build_elevation_model -> ElevationModel)
    ElevationModel.kind names the PRIMARY bare-ground source:
        lidar       data/<cid>/lidar/*.laz through lidar.py (Monaco, Miami). Beyond the LiDAR the raw
                    Copernicus DSM is used exactly as before (legacy behaviour, only the pixel-centre fix).
        dtm         elevation.dtm override (any GeoTIFF/VRT in any CRS, relative paths against the repo
                    root), or data/<cid>/dtm*.tif|vrt (fetch_dtm.py output).
        usgs        data/<cid>/USGS_*.tif (USGS 3DEP 1 m; Austin, Las Vegas).
        masked_dsm  Copernicus GLO-30 DSM with Overture building footprints (+3 m), ESA WorldCover tree
                    cover and Overture bridge decks removed per DSM pixel, a grey opening (minimum then
                    maximum filter) on the remaining open ground and a Laplacian (harmonic) fill of the
                    removed pixels. Water pixels keep the DSM water surface.
        dsm         raw Copernicus GLO-30 DSM (the legacy model; only by explicit elevation.mode='dsm').
    Chain (elevation.mode = 'auto'): elevation.dtm > LiDAR > USGS 1 m > data/<cid>/dtm*.tif > masked DSM.
    elevation.mode = dtm | lidar | masked_dsm | dsm forces the primary source. Every source below the
    primary only fills where the sources above it have no data: DTM/DEM grids are resampled to the local
    frame (<= 1 m, or native when coarser), internal no-data holes (buildings, ponds) are filled
    harmonically, a 40 m feather blends their outer edge into the next source, and lower sources are
    shifted by the median datum offset measured over the overlap. The masked DSM is the horizon fill
    for every kind except lidar (legacy raw DSM there).

    Pixel mapping uses pixel CENTRES: for a north-up raster with affine T, the fractional index of a
    point is (col, row) = T^-1 (lon, lat) - 0.5, bilinear between the four nearest centres, clamped at
    the borders (the previous code mapped the raster edges onto the outermost centres, a shift of up
    to half a pixel, ~15 m on the 30 m DSM).

ORTHO (build_seamless_ortho -> OrthoProduct)
    Sentinel-2 horizon < existing survey imagery (IGN THR, NAIP, PNOA) < national orthophoto
    (ortho.path override, else data/<cid>/ortho*.tif from fetch_dtm.py --ortho), each painted over the
    previous with a soft feather. Overture vector crisping outside the aerial footprint uses
    overlay_alpha (argument, else $STINT_ORTHO_OVERLAY_ALPHA, else 0.65 with aerial / 0.85 without).
    ortho_size_cap(cid) is 8192 when a <= 0.5 m/px source exists, 4096 when <= 1 m/px, else 2048;
    choose_ortho_size(cid, requested) = min(requested, cap).
"""
from __future__ import annotations

import json
import os
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow.parquet as pq
import rasterio
from PIL import Image, ImageDraw
from rasterio.enums import Resampling
from rasterio.transform import Affine
from rasterio.warp import reproject
from scipy.ndimage import distance_transform_edt, gaussian_filter, label, maximum_filter, minimum_filter
import shapely
import shapely.wkb as wkb

from .coords import CACHE_DIR, DATA_DIR, ROOT, LocalFrame, ProvenanceLog
from .lidar import LidarProduct

ELEVATION_KINDS = ("lidar", "dtm", "usgs", "masked_dsm", "dsm")
COPERNICUS_NAME = "Copernicus GLO-30 DSM"
COPERNICUS_LICENCE = "Copernicus DEM License (ESA / Airbus)"
# ESA WorldCover v200 classes
WORLDCOVER_TREES = (10, 95)          # tree cover, mangroves
WORLDCOVER_WATER = 80                # permanent water bodies

# masked_dsm parameters (see build_masked_dsm)
MASK_OBJECT_FRACTION = 0.10          # DSM pixel is removed when > 10 % of it is building/tree/bridge
MASK_BUILDING_BUFFER_M = 3.0
MASK_SUPERSAMPLE = 6                 # sub-cells per DSM pixel side for the coverage fractions
MASK_OPENING_PX = 3                  # grey-opening window (DSM pixels) on the remaining open ground
MASK_BUILDING_WINDOW_PX = 7         # wide opening (DSM pixels) that removes buildings but keeps hills
DTM_FEATHER_M = 40.0                 # blend width at the outer edge of a DTM/DEM layer
DTM_MAX_CELLS = 40_000_000
BRIDGE_HALF_WIDTH_M = {
    "motorway": 13.0, "trunk": 11.0, "primary": 9.0, "secondary": 8.0, "tertiary": 7.0,
    "residential": 5.5, "unclassified": 5.5, "living_street": 5.0, "service": 4.5, "track": 4.0,
    "footway": 2.5, "path": 2.5, "cycleway": 2.5, "steps": 2.5, "pedestrian": 4.0,
    "standard_gauge": 5.0, "monorail": 3.0, "light_rail": 4.0, "subway": 4.0, "tram": 4.0,
}


# ---------------------------------------------------------------------------------------------
# Height grids
# ---------------------------------------------------------------------------------------------
class HeightGrid:
    """A north-up height raster sampled in local (x, z) metres with pixel-CENTRE bilinear interpolation.

    col = ax * x + bx and row = az * z + bz are the fractional indices of pixel centres (LocalFrame is
    linear in lon/lat, so any north-up EPSG:4326 raster maps to an axis-aligned affine in x, z).
    NaN cells are no-data. feather (optional, same shape, 0..1) weights the layer against the next one.
    """

    def __init__(
        self,
        arr: np.ndarray,
        ax: float,
        bx: float,
        az: float,
        bz: float,
        name: str = "",
        kind: str = "",
        res_m: float = 0.0,
        feather: np.ndarray | None = None,
        known: np.ndarray | None = None,
    ) -> None:
        self.arr = np.asarray(arr, dtype=np.float32)
        self.ax, self.bx, self.az, self.bz = float(ax), float(bx), float(az), float(bz)
        self.name = name
        self.kind = kind
        self.res_m = float(res_m)
        self.feather = None if feather is None else np.asarray(feather, dtype=np.float32)
        self.known = known  # bool grid: measured (not inpainted) cells, for datum alignment
        self.offset = 0.0   # datum shift added to every sample (aligns the layer with the primary)
        self.provenance: dict[str, Any] = {}

    @classmethod
    def from_lonlat(cls, arr: np.ndarray, transform: Affine, frame: LocalFrame, **kw: Any) -> "HeightGrid":
        """Wrap a north-up EPSG:4326 raster (rasterio Affine) as a local-frame grid."""
        if abs(transform.b) > 1e-12 or abs(transform.d) > 1e-12:
            raise ValueError("rotated rasters are not supported; reproject to a north-up grid first")
        # lon = lon0 + x / lon_m ; col = (lon - c) / a - 0.5
        ax = 1.0 / (transform.a * frame.lon_m_per_deg)
        bx = (frame.lon0 - transform.c) / transform.a - 0.5
        # lat = lat0 - z / lat_m ; row = (lat - f) / e - 0.5
        az = -1.0 / (transform.e * frame.lat_m_per_deg)
        bz = (frame.lat0 - transform.f) / transform.e - 0.5
        return cls(arr, ax, bx, az, bz, **kw)

    @property
    def shape(self) -> tuple[int, int]:
        return self.arr.shape  # type: ignore[return-value]

    def cell_centres_xz(self, step: int = 1) -> tuple[np.ndarray, np.ndarray]:
        nz, nx = self.arr.shape
        cols = np.arange(0, nx, step, dtype=np.float64)
        rows = np.arange(0, nz, step, dtype=np.float64)
        return (cols - self.bx) / self.ax, (rows - self.bz) / self.az

    def _index(self, x: np.ndarray, z: np.ndarray):
        nz, nx = self.arr.shape
        fx = self.ax * x + self.bx
        fz = self.az * z + self.bz
        inside = (fx >= -0.5) & (fx <= nx - 0.5) & (fz >= -0.5) & (fz <= nz - 0.5)
        # Clamp at the borders: beyond the outermost centres the edge value is held.
        fx = np.clip(fx, 0.0, nx - 1.0)
        fz = np.clip(fz, 0.0, nz - 1.0)
        ix = np.minimum(np.floor(fx).astype(np.int64), max(0, nx - 2))
        iz = np.minimum(np.floor(fz).astype(np.int64), max(0, nz - 2))
        tx = fx - ix if nx > 1 else np.zeros_like(fx)
        tz = fz - iz if nz > 1 else np.zeros_like(fz)
        ix1 = np.minimum(ix + 1, nx - 1)
        iz1 = np.minimum(iz + 1, nz - 1)
        return inside, ix, iz, ix1, iz1, tx, tz

    @staticmethod
    def _bilerp(grid: np.ndarray, ix, iz, ix1, iz1, tx, tz) -> tuple[np.ndarray, np.ndarray]:
        v = (grid[iz, ix], grid[iz, ix1], grid[iz1, ix], grid[iz1, ix1])
        w = ((1 - tx) * (1 - tz), tx * (1 - tz), (1 - tx) * tz, tx * tz)
        num = np.zeros(ix.shape, dtype=np.float64)
        den = np.zeros(ix.shape, dtype=np.float64)
        for vi, wi in zip(v, w):
            ok = np.isfinite(vi)
            num += np.where(ok, vi, 0.0) * wi
            den += np.where(ok, wi, 0.0)
        with np.errstate(invalid="ignore", divide="ignore"):
            out = num / den
        return out, den

    def sample(self, x: np.ndarray, z: np.ndarray, hold_edges: bool = False) -> tuple[np.ndarray, np.ndarray]:
        """(values incl. offset, weight in [0, 1]); weight 0 where the grid has no data.

        Outside the raster footprint the weight is 0 (a higher layer must not claim ground it does not
        cover) unless hold_edges=True, which holds the edge value (the base / horizon grid, legacy clamp)."""
        x = np.asarray(x, dtype=np.float64)
        z = np.asarray(z, dtype=np.float64)
        inside, ix, iz, ix1, iz1, tx, tz = self._index(x, z)
        val, den = self._bilerp(self.arr, ix, iz, ix1, iz1, tx, tz)
        ok = (den > 1e-9) & np.isfinite(val)
        if not hold_edges:
            ok &= inside
        if self.feather is not None:
            fw, _ = self._bilerp(self.feather, ix, iz, ix1, iz1, tx, tz)
            wgt = np.where(ok, np.clip(np.nan_to_num(fw, nan=0.0), 0.0, 1.0), 0.0)
        else:
            wgt = ok.astype(np.float64)
        val = np.where(ok, val + self.offset, 0.0)
        return val, wgt

    def describe(self) -> dict[str, Any]:
        d = {"kind": self.kind, "name": self.name, "resolutionM": round(self.res_m, 3),
             "datumOffsetM": round(float(self.offset), 3)}
        d.update(self.provenance)
        return d


class _LidarLayer:
    """Adapter giving LidarProduct the HeightGrid.sample interface (hard validity mask, no feather)."""

    def __init__(self, lidar: LidarProduct) -> None:
        self.lidar = lidar
        self.kind = "lidar"
        self.name = f"LiDAR {lidar.cell_m:.0f}m DTM ({lidar.crs_label} / {lidar.vertical_datum})"
        self.res_m = float(lidar.cell_m)
        self.offset = 0.0
        self.known = None

    def sample(self, x: np.ndarray, z: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        v, m = self.lidar.sample_dtm(x, z)
        return np.where(m, v + self.offset, 0.0), m.astype(np.float64)

    def describe(self) -> dict[str, Any]:
        return {"kind": "lidar", "name": self.name, "resolutionM": self.res_m, "datumOffsetM": 0.0,
                "tiles": len(self.lidar.tile_names), "license": self.lidar.license_name}


# ---------------------------------------------------------------------------------------------
# Elevation model
# ---------------------------------------------------------------------------------------------
@dataclass
class ElevationModel:
    """Unified bare-ground sampler: ordered source layers over a horizon base grid."""
    frame: LocalFrame
    lidar: LidarProduct | None
    dem_grids: list[tuple[np.ndarray, float, float, float, float, Any]]  # legacy: USGS grids (arr, x0, z0, x1, z1, name)
    dsm_arr: np.ndarray | None
    dsm_bounds_lonlat: tuple[float, float, float, float] | None  # (w, s, e, n)
    base_offset_m: float = 0.0
    kind: str = "dsm"
    name: str = COPERNICUS_NAME
    source_file: str | None = None
    resolution_m: float = 30.0
    layers: list[Any] = field(default_factory=list)       # priority order (LiDAR adapter / HeightGrid)
    base: HeightGrid | None = None                         # horizon fill (masked or raw DSM)
    surface: HeightGrid | None = None                      # raw DSM (surface incl. canopy / roofs)
    notes: list[str] = field(default_factory=list)

    @property
    def layer_names(self) -> list[str]:
        return [l.name for l in self.layers] + ([self.base.name] if self.base is not None else [])

    def _compose(self, x: np.ndarray, z: np.ndarray, want_src: bool = False):
        xa = np.asarray(x, dtype=np.float64)
        za = np.asarray(z, dtype=np.float64)
        shape = np.broadcast(xa, za).shape
        xa = np.broadcast_to(xa, shape).ravel()
        za = np.broadcast_to(za, shape).ravel()
        out = np.zeros(xa.shape, dtype=np.float64)
        rem = np.ones(xa.shape, dtype=np.float64)
        src = np.full(xa.shape, -1, dtype=np.int32) if want_src else None
        for i, layer in enumerate(self.layers):
            if not (rem > 0).any():
                break
            todo = rem > 0
            v, w = layer.sample(xa[todo], za[todo])
            c = rem[todo] * w
            out[todo] += c * v
            rem[todo] -= c
            if src is not None:
                idx = np.flatnonzero(todo)
                src[idx[(w >= 0.5) & (src[idx] < 0)]] = i
        if self.base is not None and (rem > 1e-12).any():
            todo = rem > 1e-12
            # The base never has holes after inpainting; beyond its footprint the edge value is held
            # (the raw DSM file only covers the unpadded venue box, like the legacy clamp).
            v, w = self.base.sample(xa[todo], za[todo], hold_edges=True)
            out[todo] += rem[todo] * v
            if src is not None:
                idx = np.flatnonzero(todo)
                src[idx[src[idx] < 0]] = len(self.layers)
        if src is not None:
            return out.reshape(shape), src.reshape(shape)
        return out.reshape(shape)

    def sample(self, x: np.ndarray, z: np.ndarray) -> np.ndarray:
        out = self._compose(x, z)
        out = np.where(np.isfinite(out), out, 0.0)
        return out - self.base_offset_m

    def sample_ground_abs(self, x: np.ndarray, z: np.ndarray) -> np.ndarray:
        """Ground height in the primary source's vertical datum (no base_offset_m)."""
        out = self._compose(x, z)
        return np.where(np.isfinite(out), out, 0.0)

    def sample_surface(self, x: np.ndarray, z: np.ndarray) -> np.ndarray:
        """Raw Copernicus DSM (surface incl. canopy, roofs, decks), datum-aligned, minus base_offset_m."""
        if self.surface is None:
            return self.sample(x, z)
        v, w = self.surface.sample(np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64))
        g = self.sample(x, z)
        return np.where(w > 0, v - self.base_offset_m, g)

    def sample_layer(self, x: np.ndarray, z: np.ndarray) -> np.ndarray:
        """Index into layer_names of the source that supplied (most of) each sample."""
        return self._compose(x, z, want_src=True)[1]

    def manifest_entry(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "name": self.name,
            "file": self.source_file,
            "resolutionM": round(float(self.resolution_m), 3),
            "layers": [l.describe() for l in self.layers],
            "fallback": None if self.base is None else self.base.describe(),
            "notes": list(self.notes),
        }


# ---------------------------------------------------------------------------------------------
# Generic raster helpers
# ---------------------------------------------------------------------------------------------
def _raster_res_m(src: Any) -> float:
    """Native pixel size in metres (geographic CRS converted at the raster centre)."""
    rx, ry = abs(src.res[0]), abs(src.res[1])
    try:
        geographic = bool(src.crs and src.crs.is_geographic)
    except Exception:
        geographic = False
    if geographic:
        b = src.bounds
        lat = np.radians(0.5 * (b.top + b.bottom))
        return float(min(rx * 111320.0 * np.cos(lat), ry * 110950.0))
    try:
        unit = float(src.crs.linear_units_factor[1]) if src.crs is not None else 1.0
    except Exception:
        unit = 1.0
    return float(min(rx, ry) * unit)


def raster_resolution_m(path: str | Path) -> float:
    with rasterio.open(path) as src:
        return _raster_res_m(src)


def _local_lonlat_transform(frame: LocalFrame, x0: float, z0: float, cell: float) -> Affine:
    """EPSG:4326 affine of a local grid whose top-left CORNER is (x0, z0) and pixel size `cell` metres."""
    lon_w, lat_n = frame.xz_to_lonlat(x0, z0)
    return Affine(cell / frame.lon_m_per_deg, 0.0, float(lon_w), 0.0, -cell / frame.lat_m_per_deg, float(lat_n))


def _block_mean(sub: np.ndarray, k: int) -> np.ndarray:
    h, w = sub.shape[0] // k, sub.shape[1] // k
    return sub[: h * k, : w * k].reshape(h, k, w, k).mean(axis=(1, 3))


def _laplace_direct(z: np.ndarray, unknown: np.ndarray, eps: float = 1e-6) -> np.ndarray:
    """Solve Laplace's equation for the unknown cells (Dirichlet at known cells, Neumann at the grid edge).

    A tiny screening term (eps) pulls components with no known neighbour toward the known median, so the
    system is never singular."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.linalg import spsolve

    out = z.astype(np.float64).copy()
    known = ~unknown
    if not unknown.any():
        return out
    if not known.any():
        out[:] = 0.0
        return out
    target = float(np.median(out[known]))
    h, w = z.shape
    idx = np.full(z.shape, -1, dtype=np.int64)
    uk = np.flatnonzero(unknown.ravel())
    idx.ravel()[uk] = np.arange(len(uk))
    rows, cols, vals = [], [], []
    rhs = np.full(len(uk), eps * target, dtype=np.float64)
    diag = np.full(len(uk), eps, dtype=np.float64)
    r_u, c_u = np.divmod(uk, w)
    zf = np.where(known, out, 0.0)
    for dr, dc in ((-1, 0), (1, 0), (0, -1), (0, 1)):
        rr, cc = r_u + dr, c_u + dc
        ing = (rr >= 0) & (rr < h) & (cc >= 0) & (cc < w)
        diag[ing] += 1.0
        rr_i, cc_i = rr[ing], cc[ing]
        nb = idx[rr_i, cc_i]
        me = np.flatnonzero(ing)
        is_u = nb >= 0
        rows.append(me[is_u])
        cols.append(nb[is_u])
        vals.append(np.full(int(is_u.sum()), -1.0))
        rhs[me[~is_u]] += zf[rr_i[~is_u], cc_i[~is_u]]
    rows.append(np.arange(len(uk)))
    cols.append(np.arange(len(uk)))
    vals.append(diag)
    a = coo_matrix((np.concatenate(vals), (np.concatenate(rows), np.concatenate(cols))), shape=(len(uk), len(uk))).tocsr()
    sol = spsolve(a, rhs)
    out.ravel()[uk] = sol
    return out


def harmonic_fill(z: np.ndarray, unknown: np.ndarray, direct_max: int = 200_000, sweeps: int = 60) -> np.ndarray:
    """Laplacian inpainting of `unknown` cells from the known ones (coarse-to-fine for large grids)."""
    z = np.asarray(z, dtype=np.float64)
    unknown = np.asarray(unknown, dtype=bool) | ~np.isfinite(z)
    if not unknown.any():
        return z.copy()
    if (~unknown).sum() == 0:
        return np.zeros_like(z)
    if int(unknown.sum()) <= direct_max or min(z.shape) < 8:
        return _laplace_direct(z, unknown)
    h, w = z.shape
    hp, wp = h + (h % 2), w + (w % 2)
    zk = np.zeros((hp, wp))
    kk = np.zeros((hp, wp))
    zk[:h, :w] = np.where(unknown, 0.0, z)
    kk[:h, :w] = (~unknown).astype(np.float64)
    s = zk.reshape(hp // 2, 2, wp // 2, 2).sum(axis=(1, 3))
    c = kk.reshape(hp // 2, 2, wp // 2, 2).sum(axis=(1, 3))
    with np.errstate(invalid="ignore", divide="ignore"):
        zc = np.where(c > 0, s / np.maximum(c, 1e-9), np.nan)
    zc = harmonic_fill(zc, c <= 0, direct_max, sweeps)
    from scipy.ndimage import map_coordinates

    rr = (np.arange(h) + 0.5) / 2.0 - 0.5
    cc = (np.arange(w) + 0.5) / 2.0 - 0.5
    R, C = np.meshgrid(rr, cc, indexing="ij")
    init = map_coordinates(zc, [R.ravel(), C.ravel()], order=1, mode="nearest").reshape(h, w)
    out = np.where(unknown, init, z)
    # Jacobi relaxation restricted to the unknown cells (Neumann edges via edge padding).
    for _ in range(sweeps):
        p = np.pad(out, 1, mode="edge")
        avg = 0.25 * (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:])
        out = np.where(unknown, avg, out)
    return out


def _nan_opening(values: np.ndarray, valid: np.ndarray, size: int) -> np.ndarray:
    """Grey opening (minimum then maximum filter) over the valid cells only; invalid cells stay NaN."""
    if size <= 1:
        return np.where(valid, values, np.nan)
    v = np.where(valid, values, np.inf)
    ero = minimum_filter(v, size=size, mode="nearest")
    ero = np.where(valid, ero, -np.inf)
    opn = maximum_filter(ero, size=size, mode="nearest")
    return np.where(valid, np.minimum(opn, values), np.nan)


def _to_local(geoms: np.ndarray, frame: LocalFrame) -> np.ndarray:
    def fn(c: np.ndarray) -> np.ndarray:
        x, z = frame.lonlat_to_xz(c[:, 0], c[:, 1])
        return np.column_stack([x, z])

    return shapely.transform(geoms, fn)


def _overture_object_shapes(cdir: Path, frame: LocalFrame, clip_xz: tuple[float, float, float, float]) -> dict[str, list]:
    """Local-frame (x, z) shapes to remove from the DSM: buffered buildings and bridge decks."""
    out: dict[str, list] = {"buildings": [], "bridges": []}
    box = shapely.box(*clip_xz)
    bpath = cdir / "building.parquet"
    if bpath.is_file():
        t = pq.read_table(bpath, columns=["geometry"])
        g = shapely.from_wkb(np.asarray(t.column("geometry").to_pylist(), dtype=object))
        g = _to_local(g, frame)
        g = g[shapely.intersects(g, box)]
        if len(g):
            out["buildings"] = list(shapely.buffer(g, MASK_BUILDING_BUFFER_M, quad_segs=2))
    spath = cdir / "segment.parquet"
    if spath.is_file():
        cols = [c for c in ("class", "road_flags", "rail_flags", "geometry") if c in pq.read_schema(spath).names]
        for row in pq.read_table(spath, columns=cols).to_pylist():
            spans = []
            for key in ("road_flags", "rail_flags"):
                for f in row.get(key) or []:
                    if "is_bridge" in (f.get("values") or []):
                        spans.append(f.get("between") or [0.0, 1.0])
            if not spans:
                continue
            line = _to_local(np.asarray([wkb.loads(row["geometry"])], dtype=object), frame)[0]
            if line.is_empty or not line.intersects(box):
                continue
            hw = BRIDGE_HALF_WIDTH_M.get(str(row.get("class") or ""), 5.0) + MASK_BUILDING_BUFFER_M
            for a, b in spans:
                a, b = float(a), float(b)
                try:
                    from shapely.ops import substring

                    part = substring(line, min(a, b), max(a, b), normalized=True)
                except Exception:
                    part = line
                if not part.is_empty:
                    out["bridges"].append(part.buffer(hw, quad_segs=2))
    ipath = cdir / "infrastructure.parquet"
    if ipath.is_file():
        for row in pq.read_table(ipath, columns=["subtype", "class", "geometry"]).to_pylist():
            if str(row.get("subtype")) != "bridge" or str(row.get("class")) not in ("bridge", "covered"):
                continue
            g = _to_local(np.asarray([wkb.loads(row["geometry"])], dtype=object), frame)[0]
            if g.is_empty or not g.intersects(box):
                continue
            pad = MASK_BUILDING_BUFFER_M if g.geom_type in ("Polygon", "MultiPolygon") else 6.0
            out["bridges"].append(g.buffer(pad, quad_segs=2))
    return out


def _rasterize_local(shapes: list, transform_xz: Affine, shape: tuple[int, int]) -> np.ndarray:
    if not shapes:
        return np.zeros(shape, dtype=bool)
    from rasterio.features import rasterize

    valid = [s for s in shapes if s is not None and not s.is_empty]
    if not valid:
        return np.zeros(shape, dtype=bool)
    return rasterize(((s, 1) for s in valid), out_shape=shape, transform=transform_xz, fill=0,
                     all_touched=True, dtype="uint8").astype(bool)


# ---------------------------------------------------------------------------------------------
# Copernicus DSM: raw and masked
# ---------------------------------------------------------------------------------------------
def _read_dsm(dsm_path: Path) -> tuple[np.ndarray, Affine, str]:
    with rasterio.open(dsm_path) as src:
        arr = src.read(1).astype(np.float64)
        if src.nodata is not None:
            arr[arr == src.nodata] = np.nan
        arr[(arr < -500) | (arr > 9000)] = np.nan
        return arr, src.transform, str(src.crs)


def raw_dsm_grid(frame: LocalFrame, dsm_path: Path) -> tuple[HeightGrid, np.ndarray, Affine]:
    """Legacy DSM: NaN -> median, gaussian sigma 0.7 px (de-terracing), pixel-centre sampling."""
    arr, t, _ = _read_dsm(dsm_path)
    if np.isnan(arr).any():
        med = float(np.nanmedian(arr)) if np.isfinite(arr).any() else 0.0
        arr = np.where(np.isfinite(arr), arr, med)
    sm = gaussian_filter(arr, sigma=0.7)
    g = HeightGrid.from_lonlat(sm, t, frame, name=COPERNICUS_NAME, kind="dsm", res_m=30.0)
    return g, sm, t


def build_masked_dsm(
    frame: LocalFrame,
    bbox_xz: tuple[float, float, float, float],
    cdir: Path | None = None,
    object_fraction: float = MASK_OBJECT_FRACTION,
    opening_px: int = MASK_OPENING_PX,
    supersample: int = MASK_SUPERSAMPLE,
    building_window_px: int = MASK_BUILDING_WINDOW_PX,
) -> tuple[HeightGrid, dict[str, Any]]:
    """Copernicus DSM with buildings, tree canopy and bridge decks removed (bare-ground estimate).

    1. Extend the DSM pixel lattice to cover bbox_xz (cells outside the file become unknown).
    2. Per DSM pixel, the covered fraction of: WorldCover tree classes (10, 95), Overture building
       footprints buffered 3 m, Overture is_bridge segment spans / bridge polygons buffered by their
       half width + 3 m. Pixels above `object_fraction` are removed; pixels >= 50 % WorldCover water
       keep the DSM water surface but are not used as ground boundary values.
    3. Grey opening (minimum then maximum filter, opening_px pixels) on the remaining open ground to
       knock out objects the masks miss, without biasing planar slopes.
    4. Pixels removed for buildings only take a wide grey opening of the DSM (building_window_px,
       ~200 m): it removes structures narrower than the window but keeps hills, so built-up slopes
       (Interlagos, Yas, Montreal) are not flattened the way a pure fill would flatten them.
    5. Laplacian fill of the remaining removed / unknown pixels (canopy, decks, outside the file)
       from the known ground (Neumann at the grid edge).
    6. Ground never above the surface; gaussian sigma 0.7 px as for the legacy DSM.

    Measured on the 2026 data against GSI DEM5A (Suzuka), SPW MNT (Spa) and OpenF1 lap z (others):
    centreline profile RMS (sigma 7.5 stations, median offset removed) 1.46 m mean over 18 circuits vs
    2.13 m for the raw DSM; worst remaining: Madrid 3.5, Interlagos 2.6, Spa 2.2 (see W1-RASTER notes).
    """
    cid = frame.circuit_id
    cdir = cdir or (DATA_DIR / cid)
    dsm, t, crs = _read_dsm(cdir / "dsm.tif")
    x0, z0, x1, z1 = bbox_xz
    lon_w, lat_n = frame.xz_to_lonlat(x0, z0)
    lon_e, lat_s = frame.xz_to_lonlat(x1, z1)
    c0 = int(np.floor((float(lon_w) - t.c) / t.a)) - 1
    c1 = int(np.ceil((float(lon_e) - t.c) / t.a)) + 1
    r0 = int(np.floor((float(lat_n) - t.f) / t.e)) - 1
    r1 = int(np.ceil((float(lat_s) - t.f) / t.e)) + 1
    c0, r0 = min(c0, 0), min(r0, 0)
    c1, r1 = max(c1, dsm.shape[1]), max(r1, dsm.shape[0])
    H, W = r1 - r0, c1 - c0
    D = np.full((H, W), np.nan)
    D[-r0 : -r0 + dsm.shape[0], -c0 : -c0 + dsm.shape[1]] = dsm
    tx = t * Affine.translation(c0, r0)
    k = int(max(1, supersample))
    # Sub-cell centres in lon/lat
    sub_t = tx * Affine.scale(1.0 / k, 1.0 / k)
    sc = np.arange(W * k) + 0.5
    sr = np.arange(H * k) + 0.5
    sub_lon = sub_t.c + sub_t.a * sc
    sub_lat = sub_t.f + sub_t.e * sr

    tree_sub = np.zeros((H * k, W * k), dtype=bool)
    water_sub = np.zeros((H * k, W * k), dtype=bool)
    lc_path = cdir / "landcover.tif"
    has_lc = lc_path.is_file()
    if has_lc:
        with rasterio.open(lc_path) as lc:
            cls = lc.read(1)
            lt = lc.transform
        lc_col = np.floor((sub_lon - lt.c) / lt.a).astype(np.int64)
        lc_row = np.floor((sub_lat - lt.f) / lt.e).astype(np.int64)
        okc = (lc_col >= 0) & (lc_col < cls.shape[1])
        okr = (lc_row >= 0) & (lc_row < cls.shape[0])
        sub_cls = np.zeros((H * k, W * k), dtype=cls.dtype)
        sub_cls[np.ix_(okr, okc)] = cls[np.ix_(lc_row[okr], lc_col[okc])]
        tree_sub = np.isin(sub_cls, WORLDCOVER_TREES)
        water_sub = sub_cls == WORLDCOVER_WATER

    # Sub-cell grid in local x, z: x = (lon - lon0) * lon_m, z = (lat0 - lat) * lat_m
    sub_xz = Affine(
        sub_t.a * frame.lon_m_per_deg, 0.0, (sub_t.c - frame.lon0) * frame.lon_m_per_deg,
        0.0, -sub_t.e * frame.lat_m_per_deg, (frame.lat0 - sub_t.f) * frame.lat_m_per_deg,
    )
    gx0, gz0 = sub_xz.c, sub_xz.f
    gx1, gz1 = gx0 + sub_xz.a * W * k, gz0 + sub_xz.e * H * k
    shapes = _overture_object_shapes(cdir, frame, (min(gx0, gx1), min(gz0, gz1), max(gx0, gx1), max(gz0, gz1)))
    bld_sub = _rasterize_local(shapes["buildings"], sub_xz, (H * k, W * k))
    brg_sub = _rasterize_local(shapes["bridges"], sub_xz, (H * k, W * k))

    obj_frac = _block_mean((tree_sub | bld_sub | brg_sub).astype(np.float32), k)
    tb_frac = _block_mean((tree_sub | brg_sub).astype(np.float32), k)
    water_frac = _block_mean(water_sub.astype(np.float32), k)
    finite = np.isfinite(D)
    removed = finite & (obj_frac > object_fraction)
    water = finite & (water_frac >= 0.5) & ~removed
    open_ground = finite & ~removed & ~water
    opened = _nan_opening(D, open_ground, opening_px)
    known = open_ground.copy()
    vals = np.where(open_ground, opened, np.nan)
    if building_window_px > 1:
        # Buildings only (no trees / decks): a wide grey opening of the whole DSM removes structures
        # narrower than the window but keeps hills, so built-up slopes are not flattened.
        land = finite & ~water
        wide = _nan_opening(D, land, building_window_px)
        bonly = removed & (tb_frac <= object_fraction)
        vals = np.where(bonly, np.minimum(wide, D), vals)
        known |= bonly
    G = harmonic_fill(vals, ~known)
    G = np.where(water, D, G)
    G = np.where(finite, np.minimum(G, D), G)
    G = gaussian_filter(G, sigma=0.7)
    grid = HeightGrid.from_lonlat(G, tx, frame, name=f"{COPERNICUS_NAME}, masked", kind="masked_dsm", res_m=30.0,
                                  known=open_ground)
    n_fin = max(1, int(finite.sum()))
    stats = {
        "pixels": int(H * W),
        "outsideFilePct": round(100.0 * (1 - finite.mean()), 1),
        "removedPct": round(100.0 * removed.sum() / n_fin, 1),
        "treePct": round(100.0 * float((_block_mean(tree_sub.astype(np.float32), k) > object_fraction)[finite].mean()), 1),
        "buildingPct": round(100.0 * float((_block_mean(bld_sub.astype(np.float32), k) > object_fraction)[finite].mean()), 1),
        "bridgePct": round(100.0 * float((_block_mean(brg_sub.astype(np.float32), k) > object_fraction)[finite].mean()), 1),
        "waterPct": round(100.0 * water.sum() / n_fin, 1),
        "buildings": len(shapes["buildings"]),
        "bridgeShapes": len(shapes["bridges"]),
        "landcover": has_lc,
        "maxRemovalM": round(float(np.nanmax(np.where(finite, D - G, np.nan))) if finite.any() else 0.0, 2),
    }
    return grid, stats


# ---------------------------------------------------------------------------------------------
# DTM / DEM layers (any GeoTIFF / VRT, any CRS)
# ---------------------------------------------------------------------------------------------
def _read_sidecar(path: Path) -> dict[str, Any]:
    for cand in (path.with_suffix(".json"), path.with_name(path.name + ".json")):
        if cand.is_file():
            try:
                return json.loads(cand.read_text(encoding="utf-8"))
            except Exception:
                return {}
    return {}


def load_dtm_grid(
    paths: list[Path],
    frame: LocalFrame,
    bbox_xz: tuple[float, float, float, float],
    kind: str = "dtm",
    cell_m: float | None = None,
    feather_m: float = DTM_FEATHER_M,
    name: str | None = None,
) -> HeightGrid | None:
    """Mosaic one or more DTM rasters onto a local-frame grid (<= 1 m, or native when coarser).

    Internal no-data holes (buildings, ponds, gaps between tiles) are filled harmonically; no-data
    connected to the grid border (outside the survey, open sea) stays empty so the next source shows.
    """
    from rasterio.vrt import WarpedVRT
    from rasterio.warp import transform_bounds

    paths = [Path(p) for p in paths]
    if not paths:
        return None
    x0, z0, x1, z1 = bbox_xz
    natives = []
    foot = None
    crs_names = []
    for p in paths:
        with rasterio.open(p) as src:
            natives.append(_raster_res_m(src))
            crs_names.append(str(src.crs))
            w, s, e, n = transform_bounds(src.crs, "EPSG:4326", *src.bounds, densify_pts=21)
            fx0, fz0 = frame.lonlat_to_xz(w, n)
            fx1, fz1 = frame.lonlat_to_xz(e, s)
            fb = (float(fx0), float(fz0), float(fx1), float(fz1))
            foot = fb if foot is None else (min(foot[0], fb[0]), min(foot[1], fb[1]), max(foot[2], fb[2]), max(foot[3], fb[3]))
    native = float(min(natives))
    cell = float(cell_m) if cell_m else (native if native >= 1.0 else 1.0)
    gx0, gz0 = max(x0, foot[0]), max(z0, foot[1])
    gx1, gz1 = min(x1, foot[2]), min(z1, foot[3])
    if gx1 - gx0 < 4 * cell or gz1 - gz0 < 4 * cell:
        return None
    while ((gx1 - gx0) / cell) * ((gz1 - gz0) / cell) > DTM_MAX_CELLS:
        cell *= 1.25
    # Align the lattice to whole cells from the bbox corner so results are reproducible.
    gx0 = x0 + np.floor((gx0 - x0) / cell) * cell
    gz0 = z0 + np.floor((gz0 - z0) / cell) * cell
    nx = int(np.ceil((gx1 - gx0) / cell))
    nz = int(np.ceil((gz1 - gz0) / cell))
    dst_t = _local_lonlat_transform(frame, gx0, gz0, cell)
    acc = np.full((nz, nx), np.nan, dtype=np.float32)
    for p in paths:
        with rasterio.open(p) as src:
            res_m = _raster_res_m(src)
            rs = Resampling.average if res_m < 0.75 * cell else Resampling.bilinear
            with WarpedVRT(src, crs="EPSG:4326", transform=dst_t, width=nx, height=nz, resampling=rs,
                           src_nodata=src.nodata, nodata=np.nan, dtype="float32") as vrt:
                a = vrt.read(1).astype(np.float32)
        a[(a < -500) | (a > 9000)] = np.nan
        fill = ~np.isfinite(acc) & np.isfinite(a)
        acc[fill] = a[fill]
    valid = np.isfinite(acc)
    if valid.mean() < 0.002:
        return None
    # Holes not connected to the border are inside the survey: fill them.
    lab, nlab = label(~valid)
    border = np.unique(np.concatenate([lab[0, :], lab[-1, :], lab[:, 0], lab[:, -1]]))
    inner = (~valid) & ~np.isin(lab, border[border > 0])
    if inner.any():
        filled = harmonic_fill(np.where(valid, acc, np.nan).astype(np.float64), ~valid & inner | ~valid)
        acc = np.where(inner, filled, acc).astype(np.float32)
    have = np.isfinite(acc)
    feather = None
    if feather_m > 0:
        # Distance to the nearest no-data cell. Grid edges that coincide with the requested venue box
        # are not data edges (padded True); edges where the survey footprint ends inside it are (False).
        hp = np.pad(have, 1, mode="constant", constant_values=False)
        if gx0 <= x0 + 0.5 * cell:
            hp[:, 0] = hp[:, 1]
        if gz0 <= z0 + 0.5 * cell:
            hp[0, :] = hp[1, :]
        if gx0 + nx * cell >= x1 - 0.5 * cell:
            hp[:, -1] = hp[:, -2]
        if gz0 + nz * cell >= z1 - 0.5 * cell:
            hp[-1, :] = hp[-2, :]
        d = distance_transform_edt(hp)[1:-1, 1:-1] * cell
        feather = np.clip(d / feather_m, 0.0, 1.0).astype(np.float32)
        feather[~have] = 0.0
    label_name = name or (f"DTM {paths[0].name}" if len(paths) == 1 else f"DTM {paths[0].name} (+{len(paths) - 1} tiles)")
    full = f"{label_name} ({crs_names[0]}, {native:.2f} m)"
    # pixel centres of the local grid: x = gx0 + (c + 0.5) * cell -> col = (x - gx0) / cell - 0.5
    grid = HeightGrid(acc, 1.0 / cell, -gx0 / cell - 0.5, 1.0 / cell, -gz0 / cell - 0.5, name=full, kind=kind,
                      res_m=native, feather=feather, known=valid)
    side = _read_sidecar(paths[0])
    grid.provenance = {
        "file": paths[0].name if len(paths) == 1 else [p.name for p in paths],
        "crs": crs_names[0],
        "gridCellM": round(cell, 3),
        "coveragePct": round(100.0 * float(have.mean()), 1),
        "license": side.get("licence") or side.get("license"),
        "source": side.get("source"),
        "retrieved": side.get("retrieved"),
    }
    return grid


# ---------------------------------------------------------------------------------------------
# Override lookup
# ---------------------------------------------------------------------------------------------
def elevation_config(cid: str) -> dict[str, Any]:
    """elevation.mode / elevation.dtm from circuits/<cid>.json (defaults when the file is missing)."""
    try:
        from . import overrides

        doc = overrides.load(cid)
        el = dict(doc.get("elevation") or {})
        orth = dict(doc.get("ortho") or {})
        res = overrides.resolve_path
    except FileNotFoundError:
        el, orth, res = {}, {}, (lambda p: Path(p) if Path(p).is_absolute() else ROOT / p)
    mode = str(el.get("mode") or "auto")
    dtm = el.get("dtm")
    return {
        "mode": mode,
        "dtm": None if not dtm else Path(res(dtm)),
        "ortho_path": None if not orth.get("path") else Path(res(orth["path"])),
        "ortho_source": orth.get("source"),
    }


def local_dtm_files(cid: str) -> list[Path]:
    cdir = DATA_DIR / cid
    return sorted(list(cdir.glob("dtm*.tif")) + list(cdir.glob("dtm*.vrt")))


def usgs_dem_files(cid: str) -> list[Path]:
    return sorted((DATA_DIR / cid).glob("USGS_*.tif"))


def _align_offset(model_layers: list[Any], layer: Any, sample_grid: HeightGrid | None = None) -> float:
    """Median (higher-priority composite - layer) over points where both have full weight."""
    ref = layer if isinstance(layer, HeightGrid) else None
    if ref is None:
        return 0.0
    nz, nx = ref.shape
    step = max(1, int(np.sqrt(nz * nx / 40000.0)))
    xs, zs = ref.cell_centres_xz(step)
    X, Z = np.meshgrid(xs, zs)
    X, Z = X.ravel(), Z.ravel()
    if ref.known is not None:
        kn = ref.known[::step, ::step].ravel()
        X, Z = X[kn], Z[kn]
    if len(X) < 50:
        return 0.0
    v, w = ref.sample(X, Z)
    v = v - ref.offset
    hi = np.zeros(len(X))
    rem = np.ones(len(X))
    for l in model_layers:
        lv, lw = l.sample(X, Z)
        c = rem * lw
        hi += c * lv
        rem -= c
    both = (rem < 1e-6) & (w > 0.999)
    if both.sum() < 50:
        return 0.0
    return float(np.median(hi[both] - v[both]))


# ---------------------------------------------------------------------------------------------
# Elevation model builder
# ---------------------------------------------------------------------------------------------
def build_elevation_model(
    frame: LocalFrame,
    lidar: LidarProduct | None,
    bbox_xz: tuple[float, float, float, float],
    provenance: ProvenanceLog,
    config: dict[str, Any] | None = None,
) -> ElevationModel:
    cid = frame.circuit_id
    cdir = DATA_DIR / cid
    cfg = config if config is not None else elevation_config(cid)
    mode = cfg.get("mode", "auto")
    if mode not in ("auto",) + ELEVATION_KINDS:
        raise ValueError(f"{cid}: unknown elevation.mode {mode!r}")
    dtm_override: Path | None = cfg.get("dtm")
    if dtm_override is not None and not Path(dtm_override).exists():
        raise FileNotFoundError(f"{cid}: elevation.dtm {dtm_override} does not exist")
    local_dtms = local_dtm_files(cid)
    usgs = usgs_dem_files(cid)

    # ---- order of candidate sources -------------------------------------------------------------
    chain: list[tuple[str, Any]] = []
    if mode == "auto":
        if dtm_override is not None:
            chain.append(("dtm", [dtm_override]))
        if lidar is not None:
            chain.append(("lidar", lidar))
        if usgs:
            chain.append(("usgs", usgs))
        if local_dtms and dtm_override is None:
            chain.append(("dtm", local_dtms))
    elif mode == "dtm":
        files = [dtm_override] if dtm_override is not None else local_dtms
        if not files:
            raise FileNotFoundError(f"{cid}: elevation.mode='dtm' but no elevation.dtm and no data/{cid}/dtm*.tif")
        chain.append(("dtm", files))
        if lidar is not None:
            chain.append(("lidar", lidar))
        if usgs:
            chain.append(("usgs", usgs))
    elif mode == "lidar":
        if lidar is None:
            raise FileNotFoundError(f"{cid}: elevation.mode='lidar' but data/{cid}/lidar has no tiles")
        chain.append(("lidar", lidar))
    elif mode == "usgs":
        if not usgs:
            raise FileNotFoundError(f"{cid}: elevation.mode='usgs' but no data/{cid}/USGS_*.tif")
        chain.append(("usgs", usgs))

    layers: list[Any] = []
    dem_grids: list[tuple[np.ndarray, float, float, float, float, Any]] = []
    for kind, src in chain:
        if kind == "lidar":
            layers.append(_LidarLayer(src))
            continue
        g = load_dtm_grid(list(src), frame, bbox_xz, kind=kind,
                          name=("USGS 3DEP 1m DEM" if kind == "usgs" else None))
        if g is None:
            print(f"[Elev:{cid}] {kind} source {[Path(p).name for p in src]} does not cover the venue; skipped")
            continue
        layers.append(g)
        if kind == "usgs":
            nz, nx = g.shape
            xs, zs = g.cell_centres_xz()
            dem_grids.append((g.arr, float(xs[0]), float(zs[0]), float(xs[-1]), float(zs[-1]), g.name))

    # ---- base (horizon) grid ------------------------------------------------------------------
    dsm_path = cdir / "dsm.tif"
    dsm_arr = None
    dsm_bounds = None
    surface = None
    base: HeightGrid | None = None
    mask_stats: dict[str, Any] = {}
    primary = layers[0].kind if layers else ("dsm" if mode == "dsm" else "masked_dsm")
    if dsm_path.is_file():
        surface, dsm_arr, dsm_t = raw_dsm_grid(frame, dsm_path)
        with rasterio.open(dsm_path) as src:
            b = src.bounds
            dsm_bounds = (float(b.left), float(b.bottom), float(b.right), float(b.top))
        if mode == "dsm" or primary == "lidar":
            base = surface  # legacy horizon (Monaco / Miami keep their previous fallback exactly)
        else:
            base, mask_stats = build_masked_dsm(frame, bbox_xz, cdir)
    elif not layers:
        raise FileNotFoundError(f"{cid}: no elevation source (no dsm.tif, DTM, LiDAR or USGS DEM)")

    model = ElevationModel(
        frame=frame,
        lidar=lidar,
        dem_grids=dem_grids,
        dsm_arr=dsm_arr,
        dsm_bounds_lonlat=dsm_bounds,
        layers=layers,
        base=base,
        surface=surface,
    )

    # ---- datum alignment: every lower source is shifted onto the primary's vertical datum ------
    if layers:
        for i in range(1, len(layers)):
            if isinstance(layers[i], HeightGrid):
                layers[i].offset = _align_offset(layers[:i], layers[i])
        if base is not None and base.kind == "masked_dsm":
            base.offset = _align_offset(layers, base)
            if surface is not None:
                surface.offset = base.offset
    # ---- naming ------------------------------------------------------------------------------
    if layers:
        top = layers[0]
        model.kind = top.kind
        model.resolution_m = float(top.res_m)
        if top.kind == "lidar":
            model.name = f"LiDAR 1m DTM ({lidar.crs_label} / {lidar.vertical_datum})"
        elif top.kind == "usgs":
            model.name = "USGS 1m DEM + Copernicus 30m DSM"
            model.source_file = usgs[0].name
        else:
            model.name = top.name
            f = top.provenance.get("file")
            model.source_file = f if isinstance(f, str) else (f[0] if f else None)
    else:
        model.kind = "dsm" if mode == "dsm" else "masked_dsm"
        model.resolution_m = 30.0
        model.name = COPERNICUS_NAME if model.kind == "dsm" else (
            f"{COPERNICUS_NAME}, masked (Overture buildings +3 m, WorldCover trees, bridge decks; opening + Laplacian fill)")
        if base is not None:
            base.name = model.name
    if base is not None and base.kind == "masked_dsm" and layers:
        base.name = f"{COPERNICUS_NAME}, masked (horizon fill)"
    if mask_stats:
        model.notes.append("masked_dsm: " + json.dumps(mask_stats, sort_keys=True))
    for l in layers:
        if abs(getattr(l, "offset", 0.0)) > 0:
            model.notes.append(f"{l.name}: datum offset {l.offset:+.2f} m")
    if base is not None and abs(base.offset) > 0:
        model.notes.append(f"{base.name}: datum offset {base.offset:+.2f} m")

    # ---- provenance --------------------------------------------------------------------------
    for l in layers:
        if l.kind == "lidar":
            continue  # lidar.py logs its own entry
        p = l.provenance
        provenance.add(
            layer="usgs_1m_dem" if l.kind == "usgs" else "dtm",
            category="permanent",
            source=l.name,
            capture_date=str(p.get("retrieved") or ("USGS 3DEP" if l.kind == "usgs" else "see sidecar")),
            crs=str(p.get("crs")),
            resolution=f"{l.res_m:.2f} m (local grid {p.get('gridCellM')} m)",
            license=str(p.get("license") or ("Public Domain (USGS 3DEP)" if l.kind == "usgs" else "see source")),
            confidence=0.95,
            notes=f"kind={l.kind}; file={p.get('file')}; coverage {p.get('coveragePct')}% of venue box; "
                  f"datum offset {l.offset:+.2f} m",
        )
    if base is not None:
        provenance.add(
            layer="copernicus_dsm",
            category="permanent",
            source="dsm.tif (Copernicus GLO-30)" + (", masked" if base.kind == "masked_dsm" else ""),
            capture_date="2021-2024",
            crs="EPSG:4326",
            resolution="30 m",
            license=COPERNICUS_LICENCE,
            confidence=(0.90 if layers else (0.84 if base.kind == "masked_dsm" else 0.78)),
            notes=("Primary elevation" if not layers else "Horizon fill beyond the primary source")
                  + ("; buildings/trees/bridge decks removed + Laplacian fill " + json.dumps(mask_stats, sort_keys=True)
                     if base.kind == "masked_dsm" else "; raw surface model (includes canopy and roofs)"),
        )
    provenance.add(
        layer="elevation_model",
        category="permanent",
        source=model.name,
        capture_date="-",
        crs="local LocalFrame metres",
        resolution=f"{model.resolution_m:.2f} m",
        license="see layer entries",
        confidence=1.0,
        notes=f"kind={model.kind}; file={model.source_file}; mode={mode}; layers={model.layer_names}",
    )
    print(f"[Elev:{cid}] kind={model.kind} ({model.name}); layers={model.layer_names}")
    return model


# ---------------------------------------------------------------------------------------------
# Orthophoto
# ---------------------------------------------------------------------------------------------
@dataclass
class OrthoProduct:
    """Seamless high-resolution local-metric orthophoto + UV mapping."""
    image_path: Path
    x_min: float
    z_min: float
    x_max: float
    z_max: float
    width: int
    height: int
    source_desc: str

    def project_uv(self, pts_xyz: np.ndarray) -> np.ndarray:
        u = (pts_xyz[:, 0] - self.x_min) / max(1e-6, self.x_max - self.x_min)
        v = (pts_xyz[:, 2] - self.z_min) / max(1e-6, self.z_max - self.z_min)
        # Keep inside padded border so there is NEVER an edge-clamped streak
        return np.clip(np.column_stack([u, v]), 0.002, 0.998).astype(np.float32)


def _reproject_rgb_tif(
    tif_path: Path,
    frame: LocalFrame,
    x0: float,
    z0: float,
    x1: float,
    z1: float,
    out_w: int,
    out_h: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Reproject RGB bands of a GeoTIFF into local (x0..x1, z0..z1) canvas, returning (rgb uint8, valid bool)."""
    dst_lon0, dst_lat_n = frame.xz_to_lonlat(x0, z0)
    dst_lon1, dst_lat_s = frame.xz_to_lonlat(x1, z1)
    dst_transform = rasterio.transform.from_bounds(
        float(dst_lon0), float(dst_lat_s), float(dst_lon1), float(dst_lat_n), out_w, out_h
    )
    with rasterio.open(tif_path) as src:
        nb = min(3, src.count)
        dst = np.zeros((3, out_h, out_w), dtype=np.uint8)
        for b in range(nb):
            reproject(
                source=rasterio.band(src, b + 1),
                destination=dst[b],
                src_transform=src.transform,
                src_crs=src.crs,
                dst_transform=dst_transform,
                dst_crs="EPSG:4326",
                resampling=Resampling.bilinear,
            )
        if nb == 1:
            dst[1] = dst[0]
            dst[2] = dst[0]
        rgb = np.transpose(dst, (1, 2, 0))
        valid = (rgb.sum(axis=2) > 6)
        return rgb, valid


def _rasterize_overture_crisp_overlay(
    canvas: np.ndarray,
    frame: LocalFrame,
    x0: float,
    z0: float,
    x1: float,
    z1: float,
    alpha_strength: float,
) -> np.ndarray:
    """Blend crisp vector Overture water/roads/landuse onto Sentinel-2 base so low-res imagery stays sharp."""
    h, w, _ = canvas.shape
    overlay = Image.fromarray(canvas, mode="RGB")
    draw = ImageDraw.Draw(overlay, "RGBA")
    cdir = DATA_DIR / frame.circuit_id

    def to_px(coords) -> list[tuple[float, float]]:
        arr = np.asarray(coords, dtype=np.float64)
        lx, lz = frame.lonlat_to_xz(arr[:, 0], arr[:, 1])
        px = (lx - x0) / (x1 - x0) * w
        py = (lz - z0) / (z1 - z0) * h
        return list(zip(px.tolist(), py.tolist()))

    # Land-use tinting (parks, grass, parking, residential)
    lu_path = cdir / "land_use.parquet"
    if lu_path.is_file():
        a = int(round(alpha_strength * 125))
        for row in pq.read_table(lu_path, columns=["subtype", "class", "geometry"]).to_pylist():
            g = wkb.loads(row["geometry"])
            cls = (row.get("class") or row.get("subtype") or "").lower()
            if any(k in cls for k in ("park", "grass", "golf", "forest", "wood", "meadow", "recreation")):
                col = (54, 86, 44, a)
            elif any(k in cls for k in ("parking", "commercial", "industrial", "airport")):
                col = (84, 86, 88, a)
            elif any(k in cls for k in ("sand", "beach", "desert")):
                col = (168, 152, 120, a)
            else:
                continue
            polys = [g] if g.geom_type == "Polygon" else (list(g.geoms) if g.geom_type == "MultiPolygon" else [])
            for poly in polys:
                pts = to_px(poly.exterior.coords)
                if len(pts) >= 3:
                    draw.polygon(pts, fill=col)

    # Water polygons
    water_path = cdir / "water.parquet"
    if water_path.is_file():
        a = int(round(alpha_strength * 185))
        for row in pq.read_table(water_path, columns=["geometry"]).to_pylist():
            g = wkb.loads(row["geometry"])
            polys = [g] if g.geom_type == "Polygon" else (list(g.geoms) if g.geom_type == "MultiPolygon" else [])
            for poly in polys:
                pts = to_px(poly.exterior.coords)
                if len(pts) >= 3:
                    draw.polygon(pts, fill=(24, 58, 86, a))

    # Crisp secondary/service roads & paddock paths
    seg_path = cdir / "segment.parquet"
    if seg_path.is_file():
        a = int(round(alpha_strength * 155))
        for row in pq.read_table(seg_path, columns=["class", "geometry"]).to_pylist():
            cls = (row.get("class") or "").lower()
            if cls in ("footway", "steps", "path", "cycleway", ""):
                continue
            g = wkb.loads(row["geometry"])
            lines = [g] if g.geom_type == "LineString" else (list(g.geoms) if g.geom_type == "MultiLineString" else [])
            width_px = 5 if cls in ("motorway", "trunk", "primary") else (3 if cls in ("secondary", "tertiary") else 2)
            for ln in lines:
                pts = to_px(ln.coords)
                if len(pts) >= 2:
                    draw.line(pts, fill=(68, 70, 74, a), width=width_px)

    # Add fine organic micro-grain so terrain never looks plastic even up close (crc32 seed: deterministic)
    arr = np.asarray(overlay, dtype=np.int16)
    rng = np.random.default_rng(zlib.crc32(frame.circuit_id.encode("utf-8")) % (2**31))
    grain = rng.integers(-6, 7, size=(h, w, 1), dtype=np.int16)
    return np.clip(arr + grain, 0, 255).astype(np.uint8)


# Existing survey imagery (legacy chain): (relative path or glob, description, capture date, licence, confidence)
_LEGACY_HIRES = (
    ("survey/ortho-thr-06-2024.tif", "IGN ORTHO THR 06 (5 cm, 2024)", "2024", "Licence Ouverte 2.0 (IGN France)", 0.99),
    ("survey/naip-20251117.tif", "USDA NAIP 2025-11-17 (30 cm)", "2025-11-17", "Public Domain (USDA NAIP)", 0.95),
    ("pnoa.tif", "IGN Spain PNOA (25 cm)", "2023-2025", "CC BY 4.0 (IGN Spain PNOA)", 0.96),
)


def _legacy_hires_sources(cid: str) -> list[tuple[Path, str, str, str, float]]:
    cdir = DATA_DIR / cid
    out = [(cdir / rel, desc, date, lic, conf) for rel, desc, date, lic, conf in _LEGACY_HIRES if (cdir / rel).is_file()]
    for naip in sorted(list(cdir.glob("tx_m_*.tif")) + list(cdir.glob("nv_m_*.tif"))):
        out.append((naip, f"USDA NAIP 60 cm ({naip.name})", "2024", "Public Domain (USDA NAIP)", 0.92))
    return out


def national_ortho_sources(cid: str, config: dict[str, Any] | None = None) -> list[tuple[Path, str, str, str, float]]:
    """ortho.path override, else data/<cid>/ortho*.tif (fetch_dtm.py --ortho), with sidecar metadata."""
    cfg = config if config is not None else elevation_config(cid)
    paths: list[Path] = []
    if cfg.get("ortho_path") is not None:
        p = Path(cfg["ortho_path"])
        if not p.exists():
            raise FileNotFoundError(f"{cid}: ortho.path {p} does not exist")
        paths = [p]
    else:
        paths = sorted(list((DATA_DIR / cid).glob("ortho*.tif")) + list((DATA_DIR / cid).glob("ortho*.vrt")))
    out = []
    for p in paths:
        side = _read_sidecar(p)
        res = side.get("resolution_m")
        try:
            res = float(res) if res is not None else raster_resolution_m(p)
        except Exception:
            res = None
        desc = cfg.get("ortho_source") or side.get("source") or p.name
        if res:
            desc = f"{desc} ({res:.2f} m, {p.name})"
        out.append((p, str(desc), str(side.get("captured") or side.get("retrieved") or "unknown"),
                     str(side.get("licence") or side.get("license") or "see source"), 0.97))
    return out


def ortho_size_cap(cid: str) -> int:
    """8192 px when a <= 0.5 m/px aerial source exists, 4096 when <= 1 m/px, else 2048 (Sentinel-2 only)."""
    best = None
    try:
        srcs = national_ortho_sources(cid) + _legacy_hires_sources(cid)
    except FileNotFoundError:
        srcs = _legacy_hires_sources(cid)
    for p, *_ in srcs:
        try:
            r = raster_resolution_m(p)
        except Exception:
            continue
        best = r if best is None else min(best, r)
    if best is None:
        return 2048
    if best <= 0.5:
        return 8192
    if best <= 1.0:
        return 4096
    return 2048


def choose_ortho_size(cid: str, requested: int = 4096) -> int:
    return int(min(int(requested), ortho_size_cap(cid)))


def _ortho_signature(sources: list[tuple[Path, str, str, str, float]], overlay_alpha: float | None) -> str:
    items = []
    for p, *_ in sources:
        try:
            st = Path(p).stat()
            items.append([str(Path(p).resolve()), st.st_size, int(st.st_mtime)])
        except OSError:
            items.append([str(p), 0, 0])
    return json.dumps({"v": 2, "national": items, "alpha": overlay_alpha}, sort_keys=True)


def build_seamless_ortho(
    frame: LocalFrame,
    bbox_xz: tuple[float, float, float, float],
    provenance: ProvenanceLog,
    size: int = 4096,
    force: bool = False,
    overlay_alpha: float | None = None,
) -> OrthoProduct:
    """Build a seamless local-metric orthophoto fusing national / survey aerial imagery + Sentinel-2 horizon."""
    cid = frame.circuit_id
    cdir = DATA_DIR / cid
    x0, z0, x1, z1 = bbox_xz
    # Make canvas square in world meters so texel aspect ratio is 1:1
    cx, cz = 0.5 * (x0 + x1), 0.5 * (z0 + z1)
    half = 0.5 * max(x1 - x0, z1 - z0)
    x0, x1 = cx - half, cx + half
    z0, z1 = cz - half, cz + half
    if overlay_alpha is None and os.environ.get("STINT_ORTHO_OVERLAY_ALPHA"):
        overlay_alpha = float(os.environ["STINT_ORTHO_OVERLAY_ALPHA"])
    national = national_ortho_sources(cid)
    sig = _ortho_signature(national, overlay_alpha)

    cache_dir = CACHE_DIR / cid
    cache_dir.mkdir(parents=True, exist_ok=True)
    # Name kept as ortho_<size>_v1.* (bake-ground.py globs it); content changes are tracked by 'signature'.
    out_jpg = cache_dir / f"ortho_{size}_v1.jpg"
    out_meta = cache_dir / f"ortho_{size}_v1.json"

    if not force and out_jpg.is_file() and out_meta.is_file():
        m = json.loads(out_meta.read_text(encoding="utf-8"))
        legacy_equivalent = "signature" not in m and not national and overlay_alpha is None
        if m.get("signature") == sig or legacy_equivalent:
            provenance.add(
                layer="orthophoto_mosaic",
                category="permanent",
                source=m["source_desc"],
                capture_date=m["capture_date"],
                crs=m["crs"],
                resolution=m["resolution"],
                license=m["license"],
                confidence=float(m["confidence"]),
                notes="Loaded from cached seamless local-metric ortho mosaic.",
            )
            return OrthoProduct(
                image_path=out_jpg,
                x_min=m["x_min"],
                z_min=m["z_min"],
                x_max=m["x_max"],
                z_max=m["z_max"],
                width=size,
                height=size,
                source_desc=m["source_desc"],
            )

    # Start with regional ambient ground fill (eliminates black borders & edge-clamping streaks!)
    canvas = np.full((size, size, 3), (78, 86, 72), dtype=np.uint8)
    valid_any = np.zeros((size, size), dtype=bool)

    # Layer 1 (base horizon): 10m 2026 race-week Sentinel-2 visual
    s2_path = cdir / "sentinel-visual.tif"
    s2_date = "2026 race week"
    s2_meta_path = cdir / "satellite.json"
    if s2_meta_path.is_file():
        s2_meta = json.loads(s2_meta_path.read_text(encoding="utf-8"))
        s2_date = str(s2_meta.get("datetime", s2_meta.get("date", s2_date)))
    if s2_path.is_file():
        s2_rgb, s2_val = _reproject_rgb_tif(s2_path, frame, x0, z0, x1, z1, size, size)
        if s2_val.any():
            # Fill outside Sentinel-2 bounds with median color of border pixels so edges blend seamlessly!
            med_col = np.median(s2_rgb[s2_val], axis=0).astype(np.uint8)
            canvas[:, :] = med_col
            canvas[s2_val] = s2_rgb[s2_val]
            valid_any |= s2_val

    # Layer 2 (high-res aerial surveys where present), painted in increasing priority:
    # 5cm IGN ORTHO THR, 30cm NAIP, 25cm PNOA, 60cm NAIP, then the national orthophoto on top.
    high_res_tifs = _legacy_hires_sources(cid) + national

    hi_mask = np.zeros((size, size), dtype=bool)
    source_names = []
    capture_date = s2_date
    lic = "Copernicus Sentinel-2 (ESA) + Overture Maps (CDLA/ODbL)"
    conf = 0.80
    crs_used = "EPSG:4326"

    if high_res_tifs:
        # Soft feather mask around aerial survey boundary into Sentinel-2 horizon -> ZERO hard seams or streaks!
        for tif_path, desc, cdate, tlic, tconf in high_res_tifs:
            with rasterio.open(tif_path) as s:
                crs_used = str(s.crs)
            rgb, val = _reproject_rgb_tif(tif_path, frame, x0, z0, x1, z1, size, size)
            if val.any():
                # Soft-feather 24 px edge into base canvas
                alpha = gaussian_filter(val.astype(np.float32), sigma=10.0)
                alpha = np.where(val, np.clip(alpha * 1.4, 0.0, 1.0), 0.0)[..., None]
                canvas = np.clip(rgb * alpha + canvas * (1.0 - alpha), 0, 255).astype(np.uint8)
                hi_mask |= val
                source_names.append(desc)
                capture_date = cdate
                lic = f"{tlic}; horizon: Copernicus Sentinel-2"
                conf = max(conf, tconf)
        # Subtle micro-grain only on low-res horizon areas outside high-res aerial footprint
        if (~hi_mask).mean() > 0.05:
            a_hi = 0.65 if overlay_alpha is None else float(overlay_alpha)
            crisp_bg = _rasterize_overture_crisp_overlay(canvas, frame, x0, z0, x1, z1, alpha_strength=a_hi)
            canvas = np.where(hi_mask[..., None], canvas, crisp_bg)
    if not hi_mask.any():
        # No sub-meter aerial ortho: enhance 2026 Sentinel-2 with crisp Overture vector roads/water/landuse
        a_lo = 0.85 if overlay_alpha is None else float(overlay_alpha)
        canvas = _rasterize_overture_crisp_overlay(canvas, frame, x0, z0, x1, z1, alpha_strength=a_lo)
        source_names.append(f"Sentinel-2 L2A ({s2_date}) + Overture vector crisping")

    Image.fromarray(canvas, mode="RGB").save(out_jpg, quality=92, optimize=True)
    source_desc = "; ".join(source_names)
    resolution = f"{(x1 - x0) / size:.2f} m/px baked ({size}x{size})"
    meta = dict(
        x_min=x0,
        z_min=z0,
        x_max=x1,
        z_max=z1,
        source_desc=source_desc,
        capture_date=capture_date,
        crs=crs_used,
        resolution=resolution,
        license=lic,
        confidence=conf,
        signature=sig,
    )
    out_meta.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    provenance.add(
        layer="orthophoto_mosaic",
        category="permanent",
        source=source_desc,
        capture_date=capture_date,
        crs=crs_used,
        resolution=resolution,
        license=lic,
        confidence=conf,
        notes="Seamless square local-metric mosaic with soft-feathered Sentinel-2 horizon (zero edge streaks).",
    )
    print(f"[Ortho:{cid}] Built {size}x{size} ({resolution}) from {source_desc}")
    return OrthoProduct(
        image_path=out_jpg,
        x_min=x0,
        z_min=z0,
        x_max=x1,
        z_max=z1,
        width=size,
        height=size,
        source_desc=source_desc,
    )
