# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy", "rasterio"]
# ///
"""Resample SPW Orthophotos 2024 into the existing Spa terrain UV domain."""

import json
from pathlib import Path
import subprocess
from urllib.parse import urlencode

import numpy as np
import rasterio
from rasterio.errors import NotGeoreferencedWarning
import warnings

root = Path(__file__).resolve().parents[2]
folder = root / "build/geospatial/spafrancorchamps"
manifest = root / "unreal/Assets/spafrancorchamps/spafrancorchamps-track-manifest.json"
origin = json.loads(manifest.read_text())["origin"]
bounds = json.loads((folder / "ortho_2048_v1.json").read_text())
url = "https://geoservices.wallonie.be/arcgis/rest/services/IMAGERIE/ORTHO_2024/MapServer/export"
# ArcGIS export preserves the request's aspect ratio in degrees. Match it
# to within half a source pixel before resampling to square local metres.
w = 4096
h = round(w * origin["lonMetersPerDeg"] / origin["latMetersPerDeg"])
x = np.linspace(bounds["x_min"], bounds["x_max"], 3) / origin["lonMetersPerDeg"] + origin["longitude"]
y = origin["latitude"] - np.linspace(bounds["z_min"], bounds["z_max"], 3) / origin["latMetersPerDeg"]
out = np.empty((3, w, w), dtype=np.uint8)
warnings.filterwarnings("ignore", category=NotGeoreferencedWarning)
for i in range(2):
    for j in range(2):
        bbox = ",".join(f"{v:.10f}" for v in (x[i], y[j + 1], x[i + 1], y[j]))
        params = dict(bbox=bbox, bboxSR=4326, imageSR=4326, size=f"{w},{h}", format="jpg", f="image")
        cache = folder / f"spw-2024-{bbox}.jpg"
        if not cache.exists():
            tmp = cache.with_suffix(".part")
            subprocess.run(
                [
                    "curl",
                    "-fsSL",
                    "--max-time",
                    "100",
                    "--retry",
                    "3",
                    url + "?" + urlencode(params, safe=","),
                    "-o",
                    str(tmp),
                ],
                check=True,
            )
            with rasterio.open(tmp) as tile:
                assert (tile.width, tile.height, tile.count) == (w, h, 3)
            tmp.replace(cache)
        print(cache.name, flush=True)
        n = w // 2
        with rasterio.open(cache) as tile:
            out[:, j * n : j * n + n, i * n : i * n + n] = tile.read(
                out_shape=(3, n, n), resampling=rasterio.enums.Resampling.average
            )
dest = root / "build/cinema/art"
dest.mkdir(exist_ok=True, parents=True)
with rasterio.open(
    dest / "SpaOrtho.jpg", "w", driver="JPEG", width=w, height=w, count=3, dtype="uint8", quality=96
) as f:
    f.write(out)
