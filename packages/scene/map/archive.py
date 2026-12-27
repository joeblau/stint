# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "requests", "rasterio", "mercantile", "mapbox-vector-tile", "shapely", "pillow"]
# ///
"""Bake the archive atlas from OpenStreetMap (via OpenFreeMap) and public Copernicus COGs.
Run explicitly with uv after exporting the track catalog. Normal builds stay offline.
"""
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
import math
from pathlib import Path
import sys

import mapbox_vector_tile
import mercantile
import numpy as np
from PIL import Image
import rasterio
from rasterio.warp import reproject, Resampling
import requests
from requests.adapters import HTTPAdapter, Retry
from shapely import geometry, transform, clip_by_rect

from export import ROOT, ATLAS, archive_survey, dumps

CACHE = ROOT / "build/archive-surveys"
CACHE.mkdir(parents=True, exist_ok=True)
HTTP = requests.Session()
HTTP.mount("https://", HTTPAdapter(max_retries=Retry(total=3, backoff_factor=.8, status_forcelist=[429, 502, 503])))
HTTP.headers["User-Agent"] = "Stint archive exporter (github.com/joeblau/stint)"


def get(url):
    path = CACHE / hashlib.sha256(url.encode()).hexdigest()
    if not path.exists():
        result = HTTP.get(url, timeout=40)
        result.raise_for_status()
        path.write_bytes(result.content)
    return path.read_bytes()


def bounds(survey):
    o = survey["origin"]
    center = np.array([o["longitude"], o["latitude"]])
    scale = np.array([o["lonMetersPerDeg"], -o["latMetersPerDeg"]])
    x0, _, z0 = survey["boundsMeters"]["min"]
    x1, _, z1 = survey["boundsMeters"]["max"]
    box = (x0-1300, z0-1300, x1+1300, z1+1300)
    ll = [*(center + [box[0], box[3]] / scale), *(center + [box[2], box[1]] / scale)]
    return center, scale, box, ll


def pack(coords):
    pts = np.rint(np.asarray(coords)[:, :2] * 10).astype(np.int32)
    pts[1:] = np.diff(pts, axis=0)
    return pts.ravel().tolist()


def components(shape):
    if shape.geom_type in ("Polygon", "LineString"):
        yield shape
    elif hasattr(shape, "geoms"):
        for child in shape.geoms:
            yield from components(child)


def vectors(cid, survey):
    center, scale, box, ll = bounds(survey)
    template = json.loads(get("https://tiles.openfreemap.org/planet"))["tiles"][0]
    layers = dict(parks=[], blocks=[], trees=[], water=[], rivers=[], paths=[], streets=[], avenues=[], rail=[], buildings=[])
    for t in mercantile.tiles(*ll, zooms=14):
        data = get(template.format(x=t.x, y=t.y, z=t.z))
        if not data:
            continue
        tile = mapbox_vector_tile.decode(data)
        for key in ["building", "landcover", "landuse", "park", "water", "waterway", "transportation"]:
            if key not in tile:
                continue
            extent = tile[key]["extent"]
            def project(p):
                x, y = p[:, 0]/extent + t.x, 1 - p[:, 1]/extent + t.y
                lat = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2*y / (2**t.z)))))
                return (np.column_stack((x * (360 / (2**t.z)) - 180, lat)) - center) * scale
            for feature in tile[key]["features"]:
                props = feature["properties"]
                kind = props.get("class")
                g = clip_by_rect(geometry.shape(feature["geometry"]), 0, 0, extent, extent)
                if g.is_empty:
                    continue
                g = clip_by_rect(transform(g, project), *box)
                if not g.is_valid:
                    g = g.buffer(0)
                for part in components(g.simplify(.65 if key in {"building", "transportation"} else 1.5)):
                    if part.geom_type == "LineString" and part.length > 5:
                        if key == "waterway":
                            bucket = "rivers"
                        elif key != "transportation":
                            continue
                        elif kind in {"primary", "secondary", "tertiary", "trunk", "motorway"}:
                            bucket = "avenues"
                        elif kind in {"rail", "transit"}:
                            bucket = "rail"
                        elif kind in {"path", "track", "pedestrian"}:
                            bucket = "paths"
                        else:
                            bucket = "streets"
                        layers[bucket].append(pack(part.coords))
                    elif part.area >= (25 if key == "building" else 160):
                        rings = [pack(part.exterior.coords)] + [pack(r.coords) for r in part.interiors if geometry.Polygon(r).area > 60]
                        if key == "building":
                            height = props.get("render_height") or props.get("height") or 6
                            layers["buildings"].append([round(max(2, min(110, float(height)))), *rings])
                        elif key == "water":
                            layers["water"].append(rings)
                        elif kind in {"wood", "forest", "scrub"}:
                            layers["trees"].append(rings)
                        elif key == "park" or kind in {"park", "grass", "grassland", "garden", "pitch", "meadow", "farmland", "recreation_ground"}:
                            layers["parks"].append(rings)
                        elif key == "landuse":
                            layers["blocks"].append(rings)
    if not layers["buildings"] or not layers["streets"]:
        raise ValueError(f"Missing buildings or roads at {cid}")
    sources = [["© OpenStreetMap contributors via OpenFreeMap", "ODbL 1.0"], ["OpenMapTiles", "CC BY 4.0"]]
    if cid == "jacarepagua":
        sources.append(["Historic pre-2012 layout over present-day Rio Olympic Park", "Historical layout"])
    result = dict(version=1, id=cid, origin=survey["origin"], sources=sources, **layers)
    (ATLAS / f"{cid}.json.gz").write_bytes(gzip.compress(dumps(result), compresslevel=9, mtime=0))
    print(cid, "buildings", len(layers["buildings"]), flush=True)


def aerial(cid, survey):
    center, scale, box, ll = bounds(survey)
    url = "https://earth-search.aws.element84.com/v1/search?collections=sentinel-2-l2a&bbox=" + ",".join(f"{n:.6f}" for n in ll)
    url += "&datetime=2025-01-01T00:00:00Z/2026-10-31T23:59:59Z&limit=100"
    candidates = sorted(json.loads(get(url))["features"], key=lambda row: row["properties"]["eo:cloud_cover"])
    width = math.ceil((box[2]-box[0])/10)
    height = math.ceil((box[3]-box[1])/10)
    for row in candidates[:100]:
        if not geometry.box(*row["bbox"]).covers(geometry.box(*ll)):
            continue
        image = np.zeros((3, height, width), dtype="uint8")
        with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_HTTP_MAX_RETRY=2):
            with rasterio.open(row["assets"]["visual"]["href"]) as src:
                for channel in range(3):
                    reproject(rasterio.band(src, channel+1), image[channel],
                              dst_crs="EPSG:4326", dst_transform=rasterio.transform.from_bounds(*ll, width, height),
                              resampling=Resampling.bilinear)
        if (image.min(axis=0)>245).mean() > .25 or (image.max(axis=0)==0).mean() > .02:
            continue
        dest = ATLAS / f"{cid}.jpg"
        Image.fromarray(image.transpose(1, 2, 0)).save(dest, quality=93)
        item = dict(x0=box[0], z0=box[1], x1=box[2], z1=box[3], source="Copernicus Sentinel-2 L2A · " + row["id"],
                    license="Contains modified Copernicus Sentinel data " + row["properties"]["datetime"][:4],
                    sha256=hashlib.sha256(dest.read_bytes()).hexdigest(), bytes=dest.stat().st_size)
        (ATLAS / f"{cid}.json").write_bytes(dumps(item))
        print(cid, row["id"], flush=True)
        return
    raise ValueError("No clear Sentinel scene for " + cid)


if __name__ == "__main__":
    ids = [c["id"] for c in json.loads((ROOT/"packages/replay-core/catalog.generated.json").read_text())["circuits"] if not c["round"]]
    def run(cid):
        survey = archive_survey(cid)
        for fn, suffix in [(vectors, ".json.gz"), (aerial, ".json")]:
            if (ATLAS / (cid+suffix)).exists() and "--force" not in sys.argv:
                continue
            try:
                fn(cid, survey)
            except Exception as e:
                print(cid, fn.__name__, repr(e), flush=True)
                yield cid
    with ThreadPoolExecutor(max_workers=3) as workers:
        failures = [cid for result in workers.map(lambda c: list(run(c)), ids) for cid in result]
        if failures:
            sys.exit("Failed to rebuild " + ", ".join(failures))
