# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = [
#   "numpy>=2.0",
#   "pillow>=11",
#   "pyproj>=3.6",
#   "rasterio>=1.4",
# ]
# ///
"""Fetch open national bare-earth DTMs and orthophotos for a 2026 circuit.

Usage:
    uv run unreal/Tools/circuit_builder/fetch_dtm.py --list
    uv run unreal/Tools/circuit_builder/fetch_dtm.py <cid> [--ortho] [--no-dtm] [--out DIR]
                                                     [--res M] [--ortho-res M] [--force] [--dry-run]

--list prints, per circuit, the open national source, licence and endpoint (DTM and ortho).
A fetch downloads the tracks.csv bbox_wsen + 550 m (the builder's venue box, plus a 50 m margin)
into <out>/<cid>/ (default telemetry/reports/season-2026/data/<cid>/, the builder's data dir):
    dtm.tif   (+ dtm.json sidecar)    float32, NaN no-data, source CRS and native resolution
    ortho.tif (+ ortho.json sidecar)  RGB uint8, JPEG/YCbCr tiled GeoTIFF
If --out already ends in /<cid> the files go straight into it. The sidecar records circuit, kind,
source, licence, attribution, endpoint, retrieved (UTC), resolution_m, crs, bbox_wsen, status
(ok | manual | unavailable | failed) and the error, so a source that needs a manual order or that
was unreachable is still documented. raster.py picks the files up automatically:
data/<cid>/dtm*.tif joins the elevation chain (or point circuits/<cid>.json elevation.dtm at it) and
data/<cid>/ortho*.tif becomes the top orthophoto layer (or ortho.path).

Fetchers: OGC WCS 2.0.1 (PDOK AHN, EA LiDAR, IGN PNOA MDT05), WCS 1.1.1 (NRCan HRDEM), ArcGIS
ImageServer exportImage (USGS 3DEP, NAIP), ArcGIS MapServer export (SPW ortho), WMS 1.3.0 (PDOK
luchtfoto, PNOA ortho) and XYZ tiles (GSI DEM PNG / seamless photo, basemap.at). Requests are tiled
under each server's size limit, retried with back-off (HTTP 429/5xx) and cached under
<out>/<cid>/.fetch_cache/ so an interrupted fetch resumes.

FABDEM is deliberately NOT used anywhere (CC BY-NC-SA 4.0). Circuits without an open 1 m DTM
(CN, HU, AZ, MY, SG, MX, BR, QA, AE) use raster.py's masked_dsm + OpenF1 relative z.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parents[3]
SEASON_DIR = ROOT / "telemetry/reports/season-2026"
DATA_DIR = SEASON_DIR / "data"
PAD_M = 550.0        # the builder's venue padding (build_circuit.py)
EXTRA_M = 50.0       # margin so reprojection never clips the venue box
USER_AGENT = "stint-circuit-builder/1.0 (fetch_dtm.py)"
NO_OPEN_DTM = ("No reliable open 1 m DTM: use raster.py masked_dsm (Copernicus GLO-30 with buildings/canopy/decks "
               "removed) + OpenF1 relative z. Do NOT default to FABDEM (CC BY-NC-SA 4.0 licence risk).")

# ---------------------------------------------------------------------------------------------
# Source registry
# ---------------------------------------------------------------------------------------------
SOURCES: dict[str, dict[str, Any]] = {
    # ---- DTMs ---------------------------------------------------------------------------------
    "ahn4": dict(
        kind="dtm", fetch="wcs20", name="AHN4 DTM 0.5 m (Actueel Hoogtebestand Nederland)",
        licence="CC0 1.0 (AHN, Rijkswaterstaat / Het Waterschapshuis via PDOK)", attribution="AHN / PDOK",
        endpoint="https://service.pdok.nl/rws/ahn/wcs/v1_0", coverage="dtm_05m", crs="EPSG:28992",
        axes=("x", "y"), res=0.5, max_px=3800, fmt="image/tiff", nodata_above=1e30),
    "gsi_dem5a": dict(
        kind="dtm", fetch="gsi_dem", name="GSI DEM5A laser DTM (5 m) with DEM5B/5C/DEM10B gap fill",
        licence="GSI Japan tile terms of use (attribution 'Geospatial Information Authority of Japan', CC BY 4.0 compatible)",
        attribution="出典: 国土地理院 (GSI Japan)",
        endpoint="https://cyberjapandata.gsi.go.jp/xyz/dem5a_png/{z}/{x}/{y}.png", z=15,
        fallbacks=("https://cyberjapandata.gsi.go.jp/xyz/dem5b_png/{z}/{x}/{y}.png",
                   "https://cyberjapandata.gsi.go.jp/xyz/dem5c_png/{z}/{x}/{y}.png"),
        coarse="https://cyberjapandata.gsi.go.jp/xyz/dem_png/{z}/{x}/{y}.png"),
    "pnoa_mdt05": dict(
        kind="dtm", fetch="wcs20", name="IGN PNOA MDT05 (5 m LiDAR DTM)",
        licence="CC BY 4.0 (scne.es, Instituto Geográfico Nacional)", attribution="MDT05 CC BY 4.0 scne.es",
        endpoint="https://servicios.idee.es/wcs-inspire/mdt", coverage="Elevacion25830_5", crs="EPSG:25830",
        # image/tiff from this WCS is INT16 whole metres (1 m terraces); ArcGrid carries the float values.
        axes=("x", "y"), res=5.0, max_px=1000, fmt="ArcGrid",
        note="MDT02 (2 m) is only in the CNIG download centre (centrodedescargas.cnig.es, manual): save it as dtm02.tif. "
             "Barcelona (Catalonia, UTM 31) is served resampled to EPSG:25830 and ~1/3 of its cells are whole metres; "
             "prefer CNIG MDT02 or ICGC MET 2 m (icgc.cat, CC BY 4.0) there."),
    "ea_lidar_dtm1m": dict(
        kind="dtm", fetch="wcs20", name="Environment Agency LiDAR Composite DTM 1 m",
        licence="Open Government Licence v3.0 (Environment Agency)", attribution="Environment Agency copyright and database right",
        endpoint="https://environment.data.gov.uk/spatialdata/lidar-composite-digital-terrain-model-dtm-1m/wcs",
        coverage="13787b9a-26a4-4775-8523-806d13af58fc__Lidar_Composite_Elevation_DTM_1m", crs="EPSG:27700",
        axes=("E", "N"), res=1.0, max_px=2000, fmt="image/tiff", pause_s=2.0,
        note="On 2026-12-14 GetCoverage answered HTTP 429 (rate limit) even for 500x500 px while GetCapabilities "
             "worked; retry later, or download the 1 m DTM tiles manually from https://environment.data.gov.uk/survey "
             "(same OGL licence) and save the mosaic as data/<cid>/dtm.tif."),
    "spw_mnt_2021": dict(
        kind="dtm", fetch="manual", name="SPW MNT LiDAR 2021-2022 (0.5 m, Wallonia)",
        licence="SPW open data conditions (free reuse with attribution 'SPW - Géoportail de la Wallonie')",
        attribution="SPW",
        endpoint="https://geoportail.wallonie.be/catalogue/a004e570-99d6-4fe5-b83d-49b774409278.html "
                 "(tiles); point values: https://geoservices.wallonie.be/arcgis/rest/services/RELIEF/WALLONIE_MNT_2021_2022/MapServer/identify",
        note="No WCS/ImageServer: download the MNT 2021-2022 tiles covering the bbox from the Géoportail and save a "
             "mosaic (gdalbuildvrt) as data/<cid>/dtm.vrt or dtm.tif. Film/relief.py already samples it point-wise."),
    "at_als_dgm1m": dict(
        kind="dtm", fetch="manual", name="ALS DGM 1 m (Land Steiermark / BEV ALS DTM)",
        licence="CC BY 4.0 (data.gv.at, Land Steiermark)", attribution="Land Steiermark / data.gv.at",
        endpoint="https://www.data.gv.at (search 'Digitales Geländemodell Steiermark 1m'); https://gis.stmk.gv.at",
        note="Tile download only: fetch the 1 m DGM tiles around Spielberg (Murtal) and mosaic to data/<cid>/dtm.tif."),
    "lombardia_dtm5": dict(
        kind="dtm", fetch="manual", name="Regione Lombardia DTM 5x5 m",
        licence="CC BY 4.0 (Regione Lombardia)", attribution="Regione Lombardia - Geoportale",
        endpoint="https://www.geoportale.regione.lombardia.it (DTM 5x5 download); view-only WMS: "
                 "https://www.cartografia.servizirl.it/arcgis/rest/services/wms/DTM5_RL_wms/MapServer",
        note="The WMS is rendered, not elevation values: download the DTM 5x5 sheets and save as data/<cid>/dtm.tif."),
    "hrdem": dict(
        kind="dtm", fetch="wcs111", name="NRCan HRDEM mosaic DTM 1 m (CanElevation)",
        licence="Open Government Licence - Canada (Natural Resources Canada)", attribution="Contains information licensed under the Open Government Licence - Canada",
        endpoint="https://datacube.services.geo.ca/wrapper/ogc/elevation-hrdem-mosaic", coverage="dtm", crs="EPSG:3979",
        res=1.0, max_px=2000, fmt="image/geotiff", nodata=-32767.0),
    "vicmap_elvis": dict(
        kind="dtm", fetch="manual", name="Vicmap Elevation / ELVIS 1 m LiDAR DEM (Melbourne)",
        licence="CC BY 4.0 (State of Victoria / Geoscience Australia ELVIS)", attribution="State of Victoria (DEECA)",
        endpoint="https://elevation.fsdf.org.au (ELVIS order form, emailed download link)",
        note="Order the 1 m DEM tiles for Albert Park through ELVIS (manual, free) and save as data/<cid>/dtm.tif."),
    "usgs_3dep": dict(
        kind="dtm", fetch="arcgis_image", name="USGS 3DEP 1 m DEM (ImageServer)",
        licence="Public Domain (USGS 3DEP)", attribution="USGS 3D Elevation Program",
        endpoint="https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage",
        crs="utm", res=1.0, max_px=2000, pixel_type="F32", nodata=-3.4028234663852886e38),  # 3000 px -> HTTP 500
    "ign_lidar_hd": dict(
        kind="dtm", fetch="existing", name="IGN LiDAR HD point cloud (already in data/monaco/lidar)",
        licence="Licence Ouverte 2.0 (IGN France)", attribution="IGN",
        endpoint="https://geoservices.ign.fr/lidarhd", note="Processed by lidar.py; nothing to fetch."),
    "usgs_lpc_miami": dict(
        kind="dtm", fetch="existing", name="USGS FL_MiamiDade_D23 LiDAR point cloud (already in data/miami/lidar)",
        licence="Public Domain (USGS 3DEP)", attribution="USGS",
        endpoint="https://apps.nationalmap.gov/downloader", note="Processed by lidar.py; nothing to fetch."),
    "none": dict(
        kind="dtm", fetch="none", name="none (raster.py masked_dsm + OpenF1 relative z)",
        licence="no open national DTM; fallback inputs: Copernicus DEM GLO-30 (free licence, (c) DLR e.V./Airbus, ESA Copernicus), "
                "ESA WorldCover (CC BY 4.0), Overture Maps (ODbL / CDLA-Permissive-2.0), OpenF1 API (unofficial, relative z only)",
        attribution="Copernicus DEM / ESA WorldCover / Overture Maps Foundation", endpoint="- (already in data/<cid>/)",
        note=NO_OPEN_DTM),
    # ---- Orthophotos ------------------------------------------------------------------------
    "pdok_luchtfoto": dict(
        kind="ortho", fetch="wms", name="PDOK Luchtfoto RGB (Beeldmateriaal Nederland, 8 cm HR)",
        licence="CC BY 4.0 (Beeldmateriaal Nederland / PDOK)", attribution="Beeldmateriaal.nl / PDOK",
        endpoint="https://service.pdok.nl/hwh/luchtfotorgb/wms/v1_0", layer="Actueel_orthoHR", crs="EPSG:28992",
        max_px=2500, fmt="image/jpeg"),  # PDOK WMS rejects > 2500 px a side ("image size too large")
    "gsi_seamlessphoto": dict(
        kind="ortho", fetch="xyz", name="GSI seamless aerial photo (z18)",
        licence="GSI Japan tile terms of use (attribution 'Geospatial Information Authority of Japan')",
        attribution="出典: 国土地理院 (GSI Japan)",
        endpoint="https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg", z=18),
    "pnoa_ortho": dict(
        kind="ortho", fetch="wms", name="IGN PNOA máxima actualidad orthophoto (15-25 cm)",
        licence="CC BY 4.0 (scne.es, Instituto Geográfico Nacional)", attribution="PNOA cedido por © Instituto Geográfico Nacional",
        endpoint="https://www.ign.es/wms-inspire/pnoa-ma", layer="OI.OrthoimageCoverage", crs="utm_etrs89",
        max_px=3584, fmt="image/jpeg"),
    "spw_ortho": dict(
        kind="ortho", fetch="arcgis_export", name="SPW orthophoto (latest, Wallonia)",
        licence="SPW open data conditions (free reuse with attribution 'SPW - Géoportail de la Wallonie')", attribution="SPW",
        endpoint="https://geoservices.wallonie.be/arcgis/rest/services/IMAGERIE/ORTHO_LAST/MapServer/export",
        crs="EPSG:31370", max_px=3584),
    "basemap_at_ortho": dict(
        kind="ortho", fetch="xyz", name="basemap.at Orthofoto (bmaporthofoto30cm, z18)",
        licence="CC BY 4.0 (basemap.at)", attribution="Datenquelle: basemap.at",
        endpoint="https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{z}/{y}/{x}.jpeg", z=18),
    "naip": dict(
        kind="ortho", fetch="arcgis_image", name="USDA NAIP (USGS ImageServer)",
        licence="Public Domain (USDA FSA NAIP)", attribution="USDA Farm Service Agency",
        endpoint="https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage",
        crs="utm", max_px=2048, pixel_type="U8", bands=3),  # 4000 px -> HTTP 500
    "lombardia_ortho": dict(
        kind="ortho", fetch="manual", name="AGEA / Regione Lombardia orthophoto",
        licence="CC BY 4.0 (Regione Lombardia)", attribution="Regione Lombardia",
        endpoint="https://www.geoportale.regione.lombardia.it (Ortofoto AGEA)", note="Manual download."),
    "ign_ortho_thr": dict(
        kind="ortho", fetch="existing", name="IGN ORTHO THR 5 cm (already in data/monaco/survey)",
        licence="Licence Ouverte 2.0 (IGN France)", attribution="IGN", endpoint="https://geoservices.ign.fr",
        note="Already used by raster.py."),
    "ortho_none": dict(
        kind="ortho", fetch="none", name="none (Sentinel-2 10 m + Overture crisping)",
        licence="no open national ortho service; fallback: Copernicus Sentinel-2 (free, full and open), Overture Maps (ODbL / CDLA-Permissive-2.0)",
        attribution="Copernicus Sentinel-2 / Overture Maps Foundation", endpoint="- (already in data/<cid>/)",
        note="No open national sub-metre orthophoto service with a raster endpoint."),
}

COUNTRY: dict[str, tuple[str, str, str]] = {
    # code: (country, dtm source, ortho source)
    "NL": ("Netherlands", "ahn4", "pdok_luchtfoto"),
    "JP": ("Japan", "gsi_dem5a", "gsi_seamlessphoto"),
    "ES": ("Spain", "pnoa_mdt05", "pnoa_ortho"),
    "UK": ("United Kingdom", "ea_lidar_dtm1m", "ortho_none"),
    "BE": ("Belgium (Wallonia)", "spw_mnt_2021", "spw_ortho"),
    "AT": ("Austria", "at_als_dgm1m", "basemap_at_ortho"),
    "IT": ("Italy (Lombardy)", "lombardia_dtm5", "lombardia_ortho"),
    "CA": ("Canada", "hrdem", "ortho_none"),
    "AU": ("Australia", "vicmap_elvis", "ortho_none"),
    "US": ("United States", "usgs_3dep", "naip"),
    "MC": ("Monaco", "ign_lidar_hd", "ign_ortho_thr"),
    "CN": ("China", "none", "ortho_none"),
    "HU": ("Hungary", "none", "ortho_none"),
    "AZ": ("Azerbaijan", "none", "ortho_none"),
    "MY": ("Malaysia", "none", "ortho_none"),
    "SG": ("Singapore", "none", "ortho_none"),
    "MX": ("Mexico", "none", "ortho_none"),
    "BR": ("Brazil", "none", "ortho_none"),
    "QA": ("Qatar", "none", "ortho_none"),
    "AE": ("United Arab Emirates", "none", "ortho_none"),
}

CIRCUIT_COUNTRY: dict[str, str] = {
    "melbourne": "AU", "shanghai": "CN", "suzuka": "JP", "miami": "US", "montreal": "CA", "monaco": "MC",
    "barcelona": "ES", "spielberg": "AT", "silverstone": "UK", "spafrancorchamps": "BE", "budapest": "HU",
    "zandvoort": "NL", "monza": "IT", "madrid": "ES", "baku": "AZ", "sepang": "MY", "singapore": "SG",
    "austin": "US", "mexicocity": "MX", "interlagos": "BR", "lasvegas": "US", "lusail": "QA", "yasmarina": "AE",
}
# Per-circuit source overrides (where the country default does not apply)
CIRCUIT_DTM: dict[str, str] = {"miami": "usgs_lpc_miami"}


# ---------------------------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------------------------
def load_tracks() -> dict[str, dict[str, str]]:
    with (SEASON_DIR / "tracks.csv").open(encoding="utf-8", newline="") as f:
        return {r["id"].strip(): r for r in csv.DictReader(f)}


def venue_bbox(row: dict[str, str], pad_m: float = PAD_M + EXTRA_M) -> tuple[float, float, float, float]:
    """tracks.csv bbox_wsen padded by pad_m metres (WGS-84 degree lengths at the bbox centre)."""
    w, s, e, n = json.loads(row["bbox_wsen"])
    lat = math.radians(0.5 * (s + n))
    lat_m = 111132.92 - 559.82 * math.cos(2 * lat) + 1.175 * math.cos(4 * lat)
    lon_m = 111412.84 * math.cos(lat) - 93.5 * math.cos(3 * lat)
    return (w - pad_m / lon_m, s - pad_m / lat_m, e + pad_m / lon_m, n + pad_m / lat_m)


def utm_epsg(row: dict[str, str]) -> int:
    return int(row["utm"])


def utm_etrs89(row: dict[str, str]) -> str:
    zone = utm_epsg(row) % 100
    return f"EPSG:{25800 + zone}"


def http_get(url: str, cache: Path | None = None, retries: int = 6, timeout: float = 120.0, pause_s: float = 0.0) -> bytes:
    """GET with on-disk cache and exponential back-off on 429 / 5xx / network errors."""
    if cache is not None and cache.is_file() and cache.stat().st_size > 0:
        return cache.read_bytes()
    delay = 2.0
    last: Exception | None = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read()
            if cache is not None:
                cache.parent.mkdir(parents=True, exist_ok=True)
                tmp = cache.with_suffix(cache.suffix + ".part")
                tmp.write_bytes(data)
                tmp.replace(cache)
            if pause_s:
                time.sleep(pause_s)
            return data
        except urllib.error.HTTPError as e:
            last = e
            if e.code == 404:
                raise
            if e.code == 429:  # honour Retry-After (seconds) when the server sends one
                try:
                    delay = max(delay, min(300.0, float(e.headers.get("Retry-After", "0"))))
                except (TypeError, ValueError):
                    pass
            if e.code not in (429, 500, 502, 503, 504):
                body = e.read()[:300].decode("utf-8", "replace") if hasattr(e, "read") else ""
                raise RuntimeError(f"HTTP {e.code} for {url}: {body}") from e
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            last = e
        time.sleep(delay)
        delay = min(60.0, delay * 2)
    raise RuntimeError(f"giving up on {url}: {last}")


def _is_xml_error(data: bytes) -> bool:
    head = data[:200].lstrip().lower()
    return head.startswith(b"<?xml") or head.startswith(b"<html") or head.startswith(b"<!doctype") or b"exception" in head


def tile_grid(x0: float, y0: float, x1: float, y1: float, res: float, max_px: int) -> list[tuple[float, float, float, float]]:
    """Split a projected bbox (snapped to res) into request tiles of at most max_px pixels a side."""
    step = res * max_px
    tiles = []
    y = y0
    while y < y1 - 1e-6:
        x = x0
        ty1 = min(y + step, y1)
        while x < x1 - 1e-6:
            tx1 = min(x + step, x1)
            tiles.append((x, y, tx1, ty1))
            x = tx1
        y = ty1
    return tiles


def projected_bbox(bbox_wsen: tuple[float, float, float, float], crs: str, res: float) -> tuple[float, float, float, float]:
    from pyproj import Transformer

    t = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    w, s, e, n = bbox_wsen
    xs, ys = [], []
    for i in range(21):
        for lon, lat in ((w + (e - w) * i / 20, s), (w + (e - w) * i / 20, n), (w, s + (n - s) * i / 20), (e, s + (n - s) * i / 20)):
            x, y = t.transform(lon, lat)
            xs.append(x)
            ys.append(y)
    x0 = math.floor(min(xs) / res) * res
    y0 = math.floor(min(ys) / res) * res
    x1 = math.ceil(max(xs) / res) * res
    y1 = math.ceil(max(ys) / res) * res
    return x0, y0, x1, y1


class Mosaic:
    """Write request tiles into one georeferenced GeoTIFF window by window (no full mosaic in memory)."""

    def __init__(self, path: Path, crs: str, x0: float, y0: float, x1: float, y1: float, res: float, bands: int, dtype: str):
        import rasterio
        from rasterio.transform import from_origin

        self.res = res
        self.x0, self.y1 = x0, y1
        self.width = int(round((x1 - x0) / res))
        self.height = int(round((y1 - y0) / res))
        self.transform = from_origin(x0, y1, res, res)
        profile = dict(driver="GTiff", width=self.width, height=self.height, count=bands, dtype=dtype, crs=crs,
                       transform=self.transform, tiled=True, blockxsize=512, blockysize=512, BIGTIFF="IF_SAFER")
        if dtype == "float32":
            profile.update(compress="deflate", predictor=3, nodata=float("nan"))
        else:
            profile.update(compress="jpeg", photometric="ycbcr", jpeg_quality=90)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.ds = rasterio.open(path, "w", **profile)
        if dtype == "float32":
            import numpy as np

            empty = np.full((512, 512), np.nan, dtype=np.float32)
            from rasterio.windows import Window

            for r in range(0, self.height, 512):
                for c in range(0, self.width, 512):
                    w = Window(c, r, min(512, self.width - c), min(512, self.height - r))
                    self.ds.write(empty[: int(w.height), : int(w.width)], 1, window=w)

    def put(self, arr, tx0: float, ty1: float) -> None:
        """arr: (bands, h, w) or (h, w) with its top-left corner at (tx0, ty1) in the mosaic CRS, same res."""
        import numpy as np
        from rasterio.windows import Window

        a = arr if arr.ndim == 3 else arr[None]
        col = int(round((tx0 - self.x0) / self.res))
        row = int(round((self.y1 - ty1) / self.res))
        h, w = a.shape[1], a.shape[2]
        c0, r0 = max(0, col), max(0, row)
        c1, r1 = min(self.width, col + w), min(self.height, row + h)
        if c1 <= c0 or r1 <= r0:
            return
        sub = a[:, r0 - row : r1 - row, c0 - col : c1 - col]
        self.ds.write(np.ascontiguousarray(sub), window=Window(c0, r0, c1 - c0, r1 - r0))

    def close(self) -> None:
        self.ds.close()


def _read_asc_bytes(data: bytes):
    """ESRI ASCII grid, optionally wrapped in a WCS multipart/related response -> (arr[1,h,w], transform, None, nodata)."""
    import numpy as np
    from rasterio.transform import from_origin

    i = data.find(b"ncols")
    if i < 0:
        raise RuntimeError("no ASCII grid in the response: " + data[:300].decode("utf-8", "replace"))
    body = data[i:]
    j = body.find(b"\n--")
    if j >= 0:
        body = body[:j]
    tokens = body.split()
    hdr: dict[str, float] = {}
    k = 0
    while k + 1 < len(tokens) and tokens[k][:1].isalpha():
        hdr[tokens[k].decode().lower()] = float(tokens[k + 1])
        k += 2
    nc, nr, cs = int(hdr["ncols"]), int(hdr["nrows"]), hdr["cellsize"]
    vals = np.array(tokens[k : k + nc * nr], dtype=np.float32)
    if vals.size != nc * nr:
        raise RuntimeError(f"ASCII grid truncated: {vals.size} of {nc * nr} values")
    x0 = hdr["xllcorner"] if "xllcorner" in hdr else hdr["xllcenter"] - 0.5 * cs
    y0 = hdr["yllcorner"] if "yllcorner" in hdr else hdr["yllcenter"] - 0.5 * cs
    nodata = hdr.get("nodata_value")
    return vals.reshape(1, nr, nc), from_origin(x0, y0 + nr * cs, cs, cs), None, nodata


def _read_tiff_bytes(data: bytes):
    import numpy as np
    from rasterio.io import MemoryFile

    with MemoryFile(data) as mf, mf.open() as src:
        arr = src.read().astype(np.float32 if src.dtypes[0].startswith("float") or src.count == 1 else np.uint8)
        nodata = src.nodata
        return arr, src.transform, src.crs, nodata


# ---------------------------------------------------------------------------------------------
# DTM fetchers
# ---------------------------------------------------------------------------------------------
def fetch_wcs20(src: dict, bbox: tuple, row: dict, out: Path, cache: Path, res: float | None) -> dict:
    import numpy as np

    r = float(res or src["res"])
    crs = src["crs"]
    x0, y0, x1, y1 = projected_bbox(bbox, crs, r)
    tiles = tile_grid(x0, y0, x1, y1, r, src["max_px"])
    mos = Mosaic(out, crs, x0, y0, x1, y1, r, 1, "float32")
    ax, ay = src["axes"]
    try:
        for i, (tx0, ty0, tx1, ty1) in enumerate(tiles):
            q = {"service": "WCS", "version": "2.0.1", "request": "GetCoverage", "coverageId": src["coverage"],
                 "format": src["fmt"]}
            url = src["endpoint"] + "?" + urllib.parse.urlencode(q) + \
                f"&subset={ax}({tx0:.3f},{tx1:.3f})&subset={ay}({ty0:.3f},{ty1:.3f})"
            if res and abs(r - src["res"]) > 1e-9:
                url += f"&scalefactor={src['res'] / r:.6f}"
            asc = src["fmt"] in ("ArcGrid", "application/asc")
            cfile = cache / f"wcs_{i:04d}_{tx0:.0f}_{ty0:.0f}.{'asc' if asc else 'tif'}"
            data = http_get(url, cfile, pause_s=src.get("pause_s", 0.0))
            if _is_xml_error(data):
                cfile.unlink(missing_ok=True)
                raise RuntimeError(f"WCS error for tile {i}: {data[:400].decode('utf-8', 'replace')}")
            arr, t, _, nodata = _read_asc_bytes(data) if asc else _read_tiff_bytes(data)
            a = arr[0].astype(np.float32)
            if nodata is not None and np.isfinite(nodata):
                a[a == nodata] = np.nan
            a[(a > src.get("nodata_above", 1e30)) | (a < -1000)] = np.nan
            if abs(abs(t.a) - r) > 1e-6:
                raise RuntimeError(f"tile {i} came back at {t.a} m/px, expected {r}")
            mos.put(a, t.c, t.f)
            print(f"  tile {i + 1}/{len(tiles)} ok", flush=True)
    finally:
        mos.close()
    return dict(resolution_m=r, crs=crs, tiles=len(tiles), size=[mos.width, mos.height])


def fetch_wcs111(src: dict, bbox: tuple, row: dict, out: Path, cache: Path, res: float | None) -> dict:
    import numpy as np

    r = float(res or src["res"])
    crs = src["crs"]
    x0, y0, x1, y1 = projected_bbox(bbox, crs, r)
    tiles = tile_grid(x0, y0, x1, y1, r, src["max_px"])
    mos = Mosaic(out, crs, x0, y0, x1, y1, r, 1, "float32")
    code = crs.split(":")[1]
    try:
        for i, (tx0, ty0, tx1, ty1) in enumerate(tiles):
            # WCS 1.1.1 BoundingBox is in pixel-centre ("grid point") coordinates.
            h = 0.5 * r
            q = {"service": "WCS", "version": "1.1.1", "request": "GetCoverage", "identifier": src["coverage"],
                 "format": src["fmt"],
                 "BoundingBox": f"{tx0 + h:.3f},{ty0 + h:.3f},{tx1 - h:.3f},{ty1 - h:.3f},urn:ogc:def:crs:EPSG::{code}",
                 "GridBaseCRS": f"urn:ogc:def:crs:EPSG::{code}", "GridOffsets": f"{r},{-r}"}
            url = src["endpoint"] + "?" + urllib.parse.urlencode(q, safe=":,")
            data = http_get(url, cache / f"wcs11_{i:04d}.tif")
            if _is_xml_error(data):
                (cache / f"wcs11_{i:04d}.tif").unlink(missing_ok=True)
                raise RuntimeError(f"WCS error for tile {i}: {data[:400].decode('utf-8', 'replace')}")
            arr, t, _, nodata = _read_tiff_bytes(data)
            a = arr[0].astype(np.float32)
            nd = src.get("nodata", nodata)
            if nd is not None:
                a[a == nd] = np.nan
            a[a < -1000] = np.nan
            mos.put(a, t.c, t.f)
            print(f"  tile {i + 1}/{len(tiles)} ok", flush=True)
    finally:
        mos.close()
    return dict(resolution_m=r, crs=crs, tiles=len(tiles), size=[mos.width, mos.height])


def fetch_arcgis_image(src: dict, bbox: tuple, row: dict, out: Path, cache: Path, res: float | None) -> dict:
    import numpy as np

    is_dtm = src["kind"] == "dtm"
    r = float(res or src.get("res") or 0.6)
    crs = f"EPSG:{utm_epsg(row)}" if src.get("crs") == "utm" else src["crs"]
    code = crs.split(":")[1]
    x0, y0, x1, y1 = projected_bbox(bbox, crs, r)
    tiles = tile_grid(x0, y0, x1, y1, r, src["max_px"])
    bands = 1 if is_dtm else 3
    mos = Mosaic(out, crs, x0, y0, x1, y1, r, bands, "float32" if is_dtm else "uint8")
    try:
        for i, (tx0, ty0, tx1, ty1) in enumerate(tiles):
            w = int(round((tx1 - tx0) / r))
            h = int(round((ty1 - ty0) / r))
            q = {"bbox": f"{tx0},{ty0},{tx1},{ty1}", "bboxSR": code, "imageSR": code, "size": f"{w},{h}",
                 "format": "tiff", "pixelType": src.get("pixel_type", "F32"), "f": "image",
                 "interpolation": "RSP_BilinearInterpolation"}
            if not is_dtm:
                q["bandIds"] = "0,1,2"
            data = http_get(src["endpoint"] + "?" + urllib.parse.urlencode(q), cache / f"img_{i:04d}.tif")
            if _is_xml_error(data) or data[:1] == b"{":
                (cache / f"img_{i:04d}.tif").unlink(missing_ok=True)
                raise RuntimeError(f"ImageServer error for tile {i}: {data[:400].decode('utf-8', 'replace')}")
            arr, t, _, nodata = _read_tiff_bytes(data)
            if is_dtm:
                a = arr[0].astype(np.float32)
                if nodata is not None:
                    a[a == nodata] = np.nan
                a[(a < -1000) | (a > 9000)] = np.nan
                mos.put(a, tx0, ty1)
            else:
                mos.put(arr[:3].astype(np.uint8), tx0, ty1)
            print(f"  tile {i + 1}/{len(tiles)} ok", flush=True)
    finally:
        mos.close()
    return dict(resolution_m=r, crs=crs, tiles=len(tiles), size=[mos.width, mos.height])


def _xyz_range(bbox: tuple, z: int) -> tuple[int, int, int, int]:
    w, s, e, n = bbox
    nn = 2 ** z

    def tx(lon: float) -> float:
        return (lon + 180.0) / 360.0 * nn

    def ty(lat: float) -> float:
        return (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * nn

    return int(math.floor(tx(w))), int(math.floor(ty(n))), int(math.floor(tx(e))), int(math.floor(ty(s)))


WEBM = 20037508.342789244


def _tile_origin(x: int, y: int, z: int) -> tuple[float, float, float]:
    size = 2 * WEBM / 2 ** z
    return -WEBM + x * size, WEBM - y * size, size / 256.0


def _decode_gsi_png(data: bytes):
    import numpy as np
    from PIL import Image

    a = np.asarray(Image.open(io.BytesIO(data)).convert("RGB")).astype(np.int64)
    v = a[..., 0] * 65536 + a[..., 1] * 256 + a[..., 2]
    h = np.where(v < 2**23, v * 0.01, (v - 2**24) * 0.01).astype(np.float32)
    h[v == 2**23] = np.nan
    return h


def fetch_gsi_dem(src: dict, bbox: tuple, row: dict, out: Path, cache: Path, res: float | None) -> dict:
    import numpy as np

    z = int(src["z"])
    X0, Y0, X1, Y1 = _xyz_range(bbox, z)
    ox, oy, px = _tile_origin(X0, Y0, z)
    nx, ny = (X1 - X0 + 1) * 256, (Y1 - Y0 + 1) * 256
    mos = Mosaic(out, "EPSG:3857", ox, oy - ny * px, ox + nx * px, oy, px, 1, "float32")
    stats = {"dem5a": 0, "fallback": 0, "coarse": 0, "missing": 0}
    try:
        for ty in range(Y0, Y1 + 1):
            for tx in range(X0, X1 + 1):
                h = np.full((256, 256), np.nan, dtype=np.float32)
                for j, tmpl in enumerate((src["endpoint"],) + tuple(src.get("fallbacks", ()))):
                    url = tmpl.format(z=z, x=tx, y=ty)
                    try:
                        data = http_get(url, cache / f"gsi{j}_{z}_{tx}_{ty}.png")
                    except urllib.error.HTTPError:
                        continue
                    t = _decode_gsi_png(data)
                    fill = ~np.isfinite(h) & np.isfinite(t)
                    if fill.any():
                        h[fill] = t[fill]
                        stats["dem5a" if j == 0 else "fallback"] += int(fill.sum())
                    if np.isfinite(h).all():
                        break
                if not np.isfinite(h).all() and src.get("coarse"):
                    zc = z - 1
                    url = src["coarse"].format(z=zc, x=tx // 2, y=ty // 2)
                    try:
                        t = _decode_gsi_png(http_get(url, cache / f"gsic_{zc}_{tx // 2}_{ty // 2}.png"))
                        q = t[(ty % 2) * 128 : (ty % 2) * 128 + 128, (tx % 2) * 128 : (tx % 2) * 128 + 128]
                        up = np.repeat(np.repeat(q, 2, axis=0), 2, axis=1)
                        fill = ~np.isfinite(h) & np.isfinite(up)
                        h[fill] = up[fill]
                        stats["coarse"] += int(fill.sum())
                    except urllib.error.HTTPError:
                        pass
                stats["missing"] += int((~np.isfinite(h)).sum())
                tox, toy, _ = _tile_origin(tx, ty, z)
                mos.put(h, tox, toy)
        print(f"  {(X1 - X0 + 1) * (Y1 - Y0 + 1)} tiles, pixels: {stats}", flush=True)
    finally:
        mos.close()
    lat = math.radians(0.5 * (bbox[1] + bbox[3]))
    return dict(resolution_m=round(px * math.cos(lat), 3), crs="EPSG:3857", projected_pixel_m=px, zoom=z,
                tiles=(X1 - X0 + 1) * (Y1 - Y0 + 1), pixel_sources=stats, size=[nx, ny])


# ---------------------------------------------------------------------------------------------
# Ortho fetchers
# ---------------------------------------------------------------------------------------------
def _decode_image(data: bytes):
    import numpy as np
    from PIL import Image

    im = Image.open(io.BytesIO(data)).convert("RGB")
    return np.transpose(np.asarray(im), (2, 0, 1)).copy()


def fetch_wms(src: dict, bbox: tuple, row: dict, out: Path, cache: Path, res: float | None) -> dict:
    r = float(res or 0.4)
    crs = utm_etrs89(row) if src["crs"] == "utm_etrs89" else src["crs"]
    x0, y0, x1, y1 = projected_bbox(bbox, crs, r)
    tiles = tile_grid(x0, y0, x1, y1, r, src["max_px"])
    mos = Mosaic(out, crs, x0, y0, x1, y1, r, 3, "uint8")
    try:
        for i, (tx0, ty0, tx1, ty1) in enumerate(tiles):
            w = int(round((tx1 - tx0) / r))
            h = int(round((ty1 - ty0) / r))
            q = {"SERVICE": "WMS", "VERSION": "1.3.0", "REQUEST": "GetMap", "LAYERS": src["layer"], "STYLES": "",
                 "CRS": crs, "BBOX": f"{tx0},{ty0},{tx1},{ty1}", "WIDTH": w, "HEIGHT": h, "FORMAT": src["fmt"]}
            data = http_get(src["endpoint"] + "?" + urllib.parse.urlencode(q), cache / f"wms_{i:04d}.jpg")
            if _is_xml_error(data):
                (cache / f"wms_{i:04d}.jpg").unlink(missing_ok=True)
                raise RuntimeError(f"WMS error for tile {i}: {data[:400].decode('utf-8', 'replace')}")
            mos.put(_decode_image(data), tx0, ty1)
            print(f"  tile {i + 1}/{len(tiles)} ok", flush=True)
    finally:
        mos.close()
    return dict(resolution_m=r, crs=crs, tiles=len(tiles), size=[mos.width, mos.height])


def fetch_arcgis_export(src: dict, bbox: tuple, row: dict, out: Path, cache: Path, res: float | None) -> dict:
    r = float(res or 0.4)
    crs = src["crs"]
    code = crs.split(":")[1]
    x0, y0, x1, y1 = projected_bbox(bbox, crs, r)
    tiles = tile_grid(x0, y0, x1, y1, r, src["max_px"])
    mos = Mosaic(out, crs, x0, y0, x1, y1, r, 3, "uint8")
    try:
        for i, (tx0, ty0, tx1, ty1) in enumerate(tiles):
            w = int(round((tx1 - tx0) / r))
            h = int(round((ty1 - ty0) / r))
            q = {"bbox": f"{tx0},{ty0},{tx1},{ty1}", "bboxSR": code, "imageSR": code, "size": f"{w},{h}",
                 "format": "jpg", "f": "image"}
            data = http_get(src["endpoint"] + "?" + urllib.parse.urlencode(q), cache / f"exp_{i:04d}.jpg")
            if _is_xml_error(data) or data[:1] == b"{":
                (cache / f"exp_{i:04d}.jpg").unlink(missing_ok=True)
                raise RuntimeError(f"export error for tile {i}: {data[:400].decode('utf-8', 'replace')}")
            mos.put(_decode_image(data), tx0, ty1)
            print(f"  tile {i + 1}/{len(tiles)} ok", flush=True)
    finally:
        mos.close()
    return dict(resolution_m=r, crs=crs, tiles=len(tiles), size=[mos.width, mos.height])


def fetch_xyz(src: dict, bbox: tuple, row: dict, out: Path, cache: Path, res: float | None) -> dict:
    z = int(src["z"])
    X0, Y0, X1, Y1 = _xyz_range(bbox, z)
    ox, oy, px = _tile_origin(X0, Y0, z)
    nx, ny = (X1 - X0 + 1) * 256, (Y1 - Y0 + 1) * 256
    mos = Mosaic(out, "EPSG:3857", ox, oy - ny * px, ox + nx * px, oy, px, 3, "uint8")
    missing = 0
    try:
        n = 0
        for ty in range(Y0, Y1 + 1):
            for tx in range(X0, X1 + 1):
                url = src["endpoint"].format(z=z, x=tx, y=ty)
                try:
                    data = http_get(url, cache / f"xyz_{z}_{tx}_{ty}.img")
                except urllib.error.HTTPError:
                    missing += 1
                    continue
                tox, toy, _ = _tile_origin(tx, ty, z)
                mos.put(_decode_image(data), tox, toy)
                n += 1
                if n % 200 == 0:
                    print(f"  {n} tiles", flush=True)
    finally:
        mos.close()
    lat = math.radians(0.5 * (bbox[1] + bbox[3]))
    return dict(resolution_m=round(px * math.cos(lat), 3), crs="EPSG:3857", projected_pixel_m=px, zoom=z,
                tiles=(X1 - X0 + 1) * (Y1 - Y0 + 1), missing_tiles=missing, size=[nx, ny])


FETCHERS: dict[str, Callable] = {
    "wcs20": fetch_wcs20, "wcs111": fetch_wcs111, "arcgis_image": fetch_arcgis_image, "gsi_dem": fetch_gsi_dem,
    "wms": fetch_wms, "arcgis_export": fetch_arcgis_export, "xyz": fetch_xyz,
}


# ---------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------
def sources_for(cid: str) -> tuple[str, dict, dict]:
    code = CIRCUIT_COUNTRY[cid]
    country, dtm_key, ortho_key = COUNTRY[code]
    dtm_key = CIRCUIT_DTM.get(cid, dtm_key)
    return country, SOURCES[dtm_key] | {"key": dtm_key}, SOURCES[ortho_key] | {"key": ortho_key}


def print_list() -> None:
    tracks = load_tracks()
    for cid in tracks:
        if cid not in CIRCUIT_COUNTRY:
            print(f"{cid}: no registry entry")
            continue
        country, d, o = sources_for(cid)
        print(f"{cid} ({CIRCUIT_COUNTRY[cid]} {country})")
        for lab, s in (("dtm", d), ("ortho", o)):
            mode = {"manual": "MANUAL", "none": "NONE", "existing": "EXISTING"}.get(s["fetch"], "auto:" + s["fetch"])
            print(f"  {lab:5s} [{mode}] {s['name']}")
            print(f"        licence : {s['licence']}")
            print(f"        endpoint: {s['endpoint']}")
            if s.get("note"):
                print(f"        note    : {s['note']}")


def out_dir_for(cid: str, out: str | None) -> Path:
    if out is None:
        return DATA_DIR / cid
    p = Path(out)
    if not p.is_absolute():
        p = (Path.cwd() / p).resolve()
    return p if p.name == cid else p / cid


def run_one(cid: str, kind: str, src: dict, row: dict, odir: Path, res: float | None, force: bool, dry: bool) -> dict:
    bbox = venue_bbox(row)
    name = "dtm" if kind == "dtm" else "ortho"
    tif = odir / f"{name}.tif"
    side = odir / f"{name}.json"
    meta: dict[str, Any] = dict(
        circuit=cid, kind=kind, source=src["name"], source_key=src["key"], licence=src["licence"],
        attribution=src.get("attribution", ""), endpoint=src["endpoint"],
        retrieved=dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        bbox_wsen=[round(v, 7) for v in bbox], bbox_padding_m=PAD_M + EXTRA_M, file=tif.name,
        tool="unreal/Tools/circuit_builder/fetch_dtm.py",
    )
    if src.get("note"):
        meta["note"] = src["note"]
    if src["fetch"] in ("manual", "none", "existing"):
        meta["status"] = {"manual": "manual", "none": "unavailable", "existing": "existing"}[src["fetch"]]
        meta["file"] = None
        print(f"[{cid}] {name}: {meta['status']} - {src['name']}. {src.get('note', '')}")
        if not dry:
            odir.mkdir(parents=True, exist_ok=True)
            side.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        return meta
    if tif.is_file() and not force:
        print(f"[{cid}] {name}: {tif} exists (use --force to refetch)")
        meta["status"] = "exists"
        return meta
    print(f"[{cid}] {name}: {src['name']} -> {tif}")
    if dry:
        meta["status"] = "dry-run"
        print(json.dumps(meta, indent=2, ensure_ascii=False))
        return meta
    odir.mkdir(parents=True, exist_ok=True)
    cache = odir / ".fetch_cache" / src["key"]
    tmp = tif.with_name(tif.stem + ".part.tif")
    try:
        info = FETCHERS[src["fetch"]](src, bbox, row, tmp, cache, res)
        tmp.replace(tif)
        meta.update(info)
        meta["status"] = "ok"
        meta["bytes"] = tif.stat().st_size
        try:
            import numpy as np
            import rasterio

            with rasterio.open(tif) as ds:
                meta["native_res"] = [abs(ds.res[0]), abs(ds.res[1])]
                if ds.count == 1:
                    a = ds.read(1, out_shape=(min(ds.height, 2048), min(ds.width, 2048)))
                    meta["valid_pct"] = round(100.0 * float(np.isfinite(a).mean()), 1)
                    if np.isfinite(a).any():
                        meta["range_m"] = [round(float(np.nanmin(a)), 2), round(float(np.nanmax(a)), 2)]
        except Exception as e:  # pragma: no cover - informational only
            meta["inspect_error"] = str(e)
    except Exception as e:
        meta["status"] = "failed"
        meta["error"] = f"{type(e).__name__}: {e}"
        meta["file"] = None
        tmp.unlink(missing_ok=True)
        print(f"[{cid}] {name}: FAILED {meta['error']}", file=sys.stderr)
    side.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return meta


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Fetch open national DTM / orthophoto rasters for a 2026 circuit.")
    ap.add_argument("circuit", nargs="?", help="circuit id (tracks.csv), or 'all'")
    ap.add_argument("--list", action="store_true", help="print the per-circuit sources, licences and endpoints")
    ap.add_argument("--ortho", action="store_true", help="also fetch the national orthophoto")
    ap.add_argument("--no-dtm", action="store_true", help="skip the DTM (use with --ortho)")
    ap.add_argument("--out", help="output root (default telemetry/reports/season-2026/data/<cid>/)")
    ap.add_argument("--res", type=float, help="DTM resolution in metres (default: native)")
    ap.add_argument("--ortho-res", type=float, default=0.4, help="ortho resolution in metres for WMS/export sources (default 0.4)")
    ap.add_argument("--force", action="store_true", help="refetch even if the output exists")
    ap.add_argument("--dry-run", action="store_true", help="print what would be fetched")
    a = ap.parse_args(argv)
    if a.list:
        print_list()
        return 0
    if not a.circuit:
        ap.error("give a circuit id or --list")
    tracks = load_tracks()
    cids = list(tracks) if a.circuit == "all" else [a.circuit]
    rc = 0
    for cid in cids:
        if cid not in tracks or cid not in CIRCUIT_COUNTRY:
            print(f"unknown circuit {cid!r}", file=sys.stderr)
            return 2
        country, dsrc, osrc = sources_for(cid)
        odir = out_dir_for(cid, a.out)
        results = []
        if not a.no_dtm:
            results.append(run_one(cid, "dtm", dsrc, tracks[cid], odir, a.res, a.force, a.dry_run))
        if a.ortho:
            results.append(run_one(cid, "ortho", osrc, tracks[cid], odir, a.ortho_res, a.force, a.dry_run))
        if any(r.get("status") == "failed" for r in results):
            rc = 1
    return rc


if __name__ == "__main__":
    sys.exit(main())
