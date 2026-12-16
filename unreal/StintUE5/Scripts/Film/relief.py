# /// script
# requires-python = ">=3.11"
# dependencies = ["pyproj", "numpy", "scipy"]
# ///
"""Sample open Walloon LiDAR bare-earth heights along the film corridor."""

import json
from pathlib import Path
import subprocess
import time
from urllib.parse import urlencode

import numpy as np
from pyproj import Transformer

root = Path(__file__).resolve().parents[4]
spa = root / "unreal/Assets/spafrancorchamps"
dst = root / "build/raidillon"
dst.mkdir(exist_ok=True, parents=True)
road = np.fromfile(spa / "SpafrancorchampsRoad.bin", "<f4").reshape(-1, 5).astype(float)
center = (road[:, :2] + road[:, 2:4]) * 0.5
origin = json.loads((spa / "spafrancorchamps-track-manifest.json").read_text())["origin"]
x, y = Transformer.from_crs(4326, 3812, always_xy=True).transform(
    origin["longitude"] + center[:, 0] / origin["lonMetersPerDeg"],
    origin["latitude"] - center[:, 1] / origin["latMetersPerDeg"],
)
url = "https://geoservices.wallonie.be/arcgis/rest/services/RELIEF/WALLONIE_MNT_2021_2022/MapServer/identify"
cache = dst / "elevations.json"
source = Path(__file__).with_name("spa-profile.json")
def _source_values() -> dict:
    """spa-profile.json is keyed by lon/lat points ({'points': [{station_ref, lon, lat, h}, ...]}); older copies
    were a station-keyed dict. Either way: {str(station): h}."""
    if not source.exists():
        return {}
    doc = json.loads(source.read_text())
    if isinstance(doc, dict) and isinstance(doc.get("points"), list):
        return {str(p["station_ref"]): p["h"] for p in doc["points"] if "station_ref" in p and "h" in p}
    return doc


values = json.loads(cache.read_text()) if cache.exists() else _source_values()

if __name__ == "__main__":
    for i in dict.fromkeys(
        [440, 480, 540, 580, 680, 700, 840, 1020] + list(range(100, 1241, 10)) + list(range(425, 586, 10))
    ):
        if str(i) in values:
            continue
        a, b = round(x[i], 2), round(y[i], 2)
        options = dict(
            geometry=f"{a},{b}",
            sr=3812,
            geometryType="esriGeometryPoint",
            imageDisplay="400,400,96",
            mapExtent=f"{a - 100},{b - 100},{a + 100},{b + 100}",
            tolerance=0,
            returnGeometry="false",
            layers="all:0",
            f="json",
        )
        response = subprocess.check_output(
            ["curl", "-fsSL", "--retry", "3", "--max-time", "15", url + "?" + urlencode(options)]
        )
        value = float(json.loads(response)["results"][0]["attributes"]["Stretch.Pixel Value"])
        assert 300 < value < 600
        values[str(i)] = round(value, 3)
        cache.write_text(json.dumps(dict(sorted(values.items(), key=lambda kv: int(kv[0]))), indent=2) + "\n")
        print(i, value, round(value - road[i, 4], 2), flush=True)
        time.sleep(0.23)
