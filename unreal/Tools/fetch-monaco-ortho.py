# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["pillow>=11"]
# ///
"""Build a complete, seamless rectangular z18 aerial ortho mosaic for Circuit de Monaco.

Reuses all cached tiles in telemetry/geometry/imagery/monaco/tiles/ and fetches only
missing rectangular fill tiles at bake time so runtime stays 100% offline with zero API keys.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import math
from pathlib import Path
import urllib.request

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
MANIFEST_PATH = ROOT / "unreal/Assets/monaco/monaco-track-manifest.json"
IMG_DIR = ROOT / "telemetry/geometry/imagery/monaco"
TILES_DIR = IMG_DIR / "tiles"
OUT_JPG = IMG_DIR / "ortho_full.jpg"
OUT_JSON = IMG_DIR / "ortho_full.json"
BUILD_JPG = ROOT / "build/monaco/monaco_ortho.jpg"

TILE_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
ZOOM = 18


def main() -> None:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    orig = manifest["origin"]
    lat = float(orig["latitude"])
    lon = float(orig["longitude"])
    bounds = manifest["boundsMeters"]

    world_px = 256 * (2 ** ZOOM)
    ox = (lon + 180.0) / 360.0 * world_px
    oy = (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * world_px
    mpp = 156543.03392 * math.cos(math.radians(lat)) / (2 ** ZOOM)

    min_x = ox + float(bounds["min"][0]) / mpp
    max_x = ox + float(bounds["max"][0]) / mpp
    min_y = oy + float(bounds["min"][2]) / mpp
    max_y = oy + float(bounds["max"][2]) / mpp

    tx0 = int(math.floor(min_x / 256.0))
    tx1 = int(math.floor(max_x / 256.0))
    ty0 = int(math.floor(min_y / 256.0))
    ty1 = int(math.floor(max_y / 256.0))

    cols = tx1 - tx0 + 1
    rows = ty1 - ty0 + 1
    TILES_DIR.mkdir(parents=True, exist_ok=True)
    BUILD_JPG.parent.mkdir(parents=True, exist_ok=True)

    coords = [(tx, ty) for ty in range(ty0, ty1 + 1) for tx in range(tx0, tx1 + 1)]
    missing = [(tx, ty) for (tx, ty) in coords if not (TILES_DIR / f"{ZOOM}_{tx}_{ty}.jpg").is_file()]

    print(
        f"[Monaco Ortho] Grid {cols}x{rows} = {len(coords)} z{ZOOM} tiles "
        f"({cols*256}x{rows*256} px, {mpp:.4f} m/px). Cached: {len(coords)-len(missing)}, fetching: {len(missing)}."
    )

    def fetch_tile(tx: int, ty: int) -> bool:
        dest = TILES_DIR / f"{ZOOM}_{tx}_{ty}.jpg"
        url = TILE_URL.format(z=ZOOM, x=tx, y=ty)
        req = urllib.request.Request(url, headers={"User-Agent": "StintOfflineTrackBaker/1.0"})
        for _ in range(3):
            try:
                with urllib.request.urlopen(req, timeout=15) as resp:
                    data = resp.read()
                if len(data) > 512:
                    dest.write_bytes(data)
                    return True
            except Exception:
                continue
        return False

    if missing:
        ok = 0
        with ThreadPoolExecutor(max_workers=16) as pool:
            futs = [pool.submit(fetch_tile, tx, ty) for tx, ty in missing]
            for f in as_completed(futs):
                if f.result():
                    ok += 1
        print(f"[Monaco Ortho] Downloaded {ok}/{len(missing)} fill tiles.")

    mosaic = Image.new("RGB", (cols * 256, rows * 256), (18, 42, 62))
    pasted = 0
    for tx, ty in coords:
        p = TILES_DIR / f"{ZOOM}_{tx}_{ty}.jpg"
        if not p.is_file():
            continue
        try:
            with Image.open(p) as tile:
                mosaic.paste(tile.convert("RGB"), ((tx - tx0) * 256, (ty - ty0) * 256))
                pasted += 1
        except Exception:
            continue

    mosaic.save(OUT_JPG, quality=88, optimize=True)
    # Keep UE5 texture <= 4096 max edge for crisp 1:1 Metal mipmaps without forced engine downscaling
    ue_img = mosaic
    max_edge = max(ue_img.size)
    if max_edge > 4096:
        scale = 4096.0 / max_edge
        ue_img = ue_img.resize((round(ue_img.width * scale), round(ue_img.height * scale)), Image.Resampling.LANCZOS)
    ue_img.save(BUILD_JPG, quality=88, optimize=True)

    meta = {
        "z": ZOOM,
        "originPx": [tx0 * 256, ty0 * 256],
        "size": [cols * 256, rows * 256],
        "ueTextureSize": [ue_img.width, ue_img.height],
        "nativeMetersPerPixel": mpp,
        "tileRange": {"tx": [tx0, tx1], "ty": [ty0, ty1]},
        "tileCount": pasted,
        "attribution": "Esri, Maxar, Earthstar Geographics, and the GIS User Community",
    }
    OUT_JSON.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    print(
        f"[Monaco Ortho] Stitched {pasted}/{len(coords)} tiles -> "
        f"{OUT_JPG.name} ({OUT_JPG.stat().st_size/1e6:.2f} MB) & {BUILD_JPG.name} ({ue_img.size[0]}x{ue_img.size[1]})."
    )


if __name__ == "__main__":
    main()
