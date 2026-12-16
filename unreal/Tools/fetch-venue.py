"""Download the CC0 source models, PBR textures and HDR sky for the Miami bake."""
import hashlib
import json
from pathlib import Path
import subprocess

CACHE = Path(__file__).resolve().parents[2] / "build/miami/sources"
MODELS = ("concrete_road_barrier", "street_lamp_01", "modular_chainlink_fence", "island_tree_02", "shrub_01")
GROUND = ("grass_ground", "sparse_grass", "gravel_floor_02")
WOODS = ("fir_tree_01", "tree_small_02")
TEXTURES = ("asphalt_track", "clean_asphalt", "precast_concrete_wall")
SKY = "qwantani_afternoon_puresky"
CLOUDS = "kloofendal_48d_partly_cloudy_puresky"


def fetch(url, path, md5=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file() and (not md5 or hashlib.md5(path.read_bytes()).hexdigest() == md5):
        return
    print(path.name, flush=True)
    temp = path.with_suffix(path.suffix + ".part")
    subprocess.run(["curl", "-fsSL", "--retry", "3", "--max-time", "180",
                    "--user-agent", "StintMiami/1.0 (offline Miami venue)", url, "-o", str(temp)], check=True)
    if md5 and hashlib.md5(temp.read_bytes()).hexdigest() != md5:
        raise ValueError(f"Bad checksum for {path.name}")
    temp.replace(path)


def download(asset):
    folder = CACHE / asset
    meta = folder / "files.json"
    fetch(f"https://api.polyhaven.com/files/{asset}", meta)
    files = json.loads(meta.read_text())
    if asset in MODELS + WOODS:
        model = files["gltf"]["1k"]["gltf"]
        items = {f"{asset}.gltf": model, **model["include"]}
    elif asset in GROUND:
        items = {f"{channel}.jpg": files[channel]["2k"]["jpg"] for channel in ("Diffuse", "nor_dx")}
    elif asset in (SKY, CLOUDS):
        items = {"CloudField.hdr" if asset == CLOUDS else "sky.hdr": files["hdri"]["2k"]["hdr"]}
    else:
        size = "1k" if asset == "precast_concrete_wall" else "2k"
        items = {f"{channel}.jpg": files[channel][size]["jpg"] for channel in ("Diffuse", "nor_gl", "arm")}
    for name, source in items.items():
        if not source["url"].startswith("https://dl.polyhaven.org/file/ph-assets/") or not (folder / name).resolve().is_relative_to(folder):
            raise ValueError("Unexpected source location")
        fetch(source["url"], folder / name, source["md5"])


if __name__ == "__main__":
    for key in (*MODELS, *TEXTURES, *GROUND, *WOODS, SKY, CLOUDS):
        download(key)
