#!/usr/bin/env python3
"""Parallel fetcher for full track location audit sources:
1. OpenStreetMap circuit geometry (highway=raceway + circuit/motor relations) for all 40 bundled circuits.
2. Esri World Imagery z18 (and Clarity cloud-free fallback for Silverstone; z19 availability probe) tiles + mosaics
   for circuits missing local imagery caches (imola, sepang, + 14 historic tracks).
3. OpenF1 2025 & 2026 Race sessions + one clean racing lap location sample per circuit for telemetry verification.

All caches are written inside telemetry/geometry/imagery/ (gitignored).
"""
import argparse
import concurrent.futures
import hashlib
import io
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[3]
APPLE_RES = REPO_ROOT / "apple" / "Stint" / "Resources"
IMAGERY_ROOT = REPO_ROOT / "telemetry" / "geometry" / "imagery"
OSM_DIR = IMAGERY_ROOT / "_osm"
OPENF1_DIR = IMAGERY_ROOT / "_openf1"

# Map app circuit ID -> existing imagery cache folder name
CACHE_ALIAS = {
    "barcelona": "catalunya",
    "spafrancorchamps": "spa",
    "mexicocity": "mexico-city",
    "interlagos": "sao-paulo",
    "lasvegas": "las-vegas",
    "yasmarina": "yas-marina",
}

TIER1_IDS = [
    "melbourne", "shanghai", "suzuka", "sakhir", "jeddah", "miami", "imola",
    "monaco", "barcelona", "montreal", "spielberg", "silverstone",
    "spafrancorchamps", "budapest", "zandvoort", "monza", "madrid", "baku",
    "sepang", "singapore", "austin", "mexicocity", "interlagos", "lasvegas",
    "lusail", "yasmarina",
]

ESRI_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
CLARITY_URL = "https://clarity.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
UA = "StintTrackAudit/1.0 (+https://github.com/joeblau/stint)"


def all_circuit_ids():
    ids = []
    for p in sorted(APPLE_RES.glob("*.geojson")):
        if ".surface." in p.name:
            continue
        ids.append(p.stem)
    return ids


def load_geojson_coords(cid):
    doc = json.loads((APPLE_RES / f"{cid}.geojson").read_text())
    return doc["features"][0]["geometry"]["coordinates"]


def meters_per_pixel(lat_deg, z):
    return 156543.03392 * math.cos(math.radians(lat_deg)) / (2 ** z)


def lon_lat_to_px(lon, lat, z):
    clamped = max(-85.05112878, min(85.05112878, lat))
    s = math.sin(math.radians(clamped))
    n = 2 ** z
    x = (lon + 180.0) / 360.0 * 256.0 * n
    y = (0.5 - math.log((1.0 + s) / (1.0 - s)) / (4.0 * math.pi)) * 256.0 * n
    return x, y


def is_gray_placeholder(img_bytes):
    try:
        im = Image.open(io.BytesIO(img_bytes)).convert("RGB")
        arr = np.asarray(im, dtype=np.float32)
        # Esri "Map data not yet available" tiles are near-uniform light gray (~204)
        std = arr.std(axis=(0, 1)).mean()
        chroma = np.abs(arr[:, :, 0] - arr[:, :, 1]).mean() + np.abs(arr[:, :, 1] - arr[:, :, 2]).mean()
        return std < 12.0 and chroma < 4.0 and 165.0 < arr.mean() < 235.0
    except Exception:
        return True


def http_get(url, timeout=25, retries=3, data=None, headers=None):
    hdrs = {"User-Agent": UA}
    if headers:
        hdrs.update(headers)
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, data=data, headers=hdrs)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as e:
            last_err = e
            if attempt + 1 < retries:
                time.sleep(1.5 * (attempt + 1))
    raise last_err


# ------------------------------------------------------------------ 1. OSM fetch
OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]


def fetch_osm_circuit(cid, force=False):
    OSM_DIR.mkdir(parents=True, exist_ok=True)
    out = OSM_DIR / f"{cid}.json"
    if out.exists() and not force:
        return cid, "cached", out.stat().st_size

    coords = load_geojson_coords(cid)
    lons = [c[0] for c in coords]
    lats = [c[1] for c in coords]
    pad = 0.008  # ~800m buffer
    s, w, n, e = min(lats) - pad, min(lons) - pad, max(lats) + pad, max(lons) + pad
    bbox = f"{s:.6f},{w:.6f},{n:.6f},{e:.6f}"
    # Fetch raceways, circuit/motorsport relations, and highway ways tagged with motor/f1/raceway or inside street circuits
    street_circuits = {"monaco", "baku", "singapore", "lasvegas", "jeddah", "miami", "melbourne", "montreal", "madrid"}
    if cid in street_circuits:
        query = f"""[out:json][timeout:30];
(
  way["highway"="raceway"]({bbox});
  relation["type"="circuit"]({bbox});
  relation["sport"~"motor|racing|formula"]({bbox});
  relation["route"~"raceway|circuit|motorsport"]({bbox});
  way["highway"~"primary|secondary|tertiary|unclassified|trunk|residential|service"]["name"]({bbox});
);
out body;
>;
out skel qt;"""
    else:
        query = f"""[out:json][timeout:30];
(
  way["highway"="raceway"]({bbox});
  relation["type"="circuit"]({bbox});
  relation["sport"~"motor|racing|formula"]({bbox});
  way["area:highway"="raceway"]({bbox});
);
out body;
>;
out skel qt;"""

    body = urllib.parse.urlencode({"data": query}).encode("utf-8")
    for i, ep in enumerate(OVERPASS_ENDPOINTS):
        try:
            raw = http_get(ep, timeout=40, retries=2, data=body)
            parsed = json.loads(raw.decode("utf-8"))
            if "elements" in parsed:
                out.write_bytes(raw)
                return cid, f"ok({len(parsed['elements'])})", len(raw)
        except Exception as exc:
            if i == len(OVERPASS_ENDPOINTS) - 1:
                return cid, f"err:{exc}", 0
            time.sleep(2.0)
    return cid, "err:unknown", 0


# ------------------------------------------------------------------ 2. Esri imagery fetch
def tiles_for_circuit(coords, zoom=18, buffer_m=70):
    # densify segments to ~30m so long bacinger straights don't miss tiles
    dense = []
    for i in range(len(coords)):
        a = coords[i]
        b = coords[(i + 1) % len(coords)]
        d = math.hypot((b[1] - a[1]) * 111320, (b[0] - a[0]) * 111320 * math.cos(math.radians(a[1])))
        steps = max(1, int(math.ceil(d / 30.0)))
        for k in range(steps):
            f = k / steps
            dense.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f))

    tiles = set()
    max_t = (2 ** zoom) - 1
    for lon, lat in dense:
        mpp = meters_per_pixel(lat, zoom)
        cx, cy = lon_lat_to_px(lon, lat, zoom)
        r = buffer_m / mpp
        for tx in range(int(math.floor((cx - r) / 256)), int(math.floor((cx + r) / 256)) + 1):
            for ty in range(int(math.floor((cy - r) / 256)), int(math.floor((cy + r) / 256)) + 1):
                if 0 <= tx <= max_t and 0 <= ty <= max_t:
                    tiles.add((zoom, tx, ty))
    return sorted(tiles)


def download_tile_with_fallback(z, x, y, tiles_dir, url_tmpl):
    for zz in range(z, 14, -1):
        scale = 2 ** (z - zz)
        tx, ty = x // scale, y // scale
        cache = tiles_dir / f"{zz}_{tx}_{ty}.jpg"
        if cache.exists():
            raw = cache.read_bytes()
            if not is_gray_placeholder(raw):
                return zz, tx, ty, raw
        else:
            url = url_tmpl.format(z=zz, x=tx, y=ty)
            try:
                raw = http_get(url, timeout=20, retries=3)
            except Exception:
                continue
            if not is_gray_placeholder(raw):
                cache.write_bytes(raw)
                return zz, tx, ty, raw
    return None


def fetch_imagery_circuit(cid, folder_name=None, zoom=18, url_tmpl=ESRI_URL, force=False):
    folder = folder_name or CACHE_ALIAS.get(cid, cid)
    out_dir = IMAGERY_ROOT / folder
    mosaic_path = out_dir / "mosaic.jpg"
    meta_path = out_dir / "mosaic.json"
    if mosaic_path.exists() and meta_path.exists() and not force:
        return folder, "cached"

    coords = load_geojson_coords(cid)
    tiles = tiles_for_circuit(coords, zoom=zoom, buffer_m=70)
    tiles_dir = out_dir / "tiles"
    tiles_dir.mkdir(parents=True, exist_ok=True)

    xs = [t[1] for t in tiles]
    ys = [t[2] for t in tiles]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    w = (max_x - min_x + 1) * 256
    h = (max_y - min_y + 1) * 256
    canvas = Image.new("RGB", (w, h), (0, 0, 0))
    zooms_used = {}

    def fetch_one(tile):
        z, x, y = tile
        res = download_tile_with_fallback(z, x, y, tiles_dir, url_tmpl)
        return (z, x, y, res)

    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        for z, x, y, res in pool.map(fetch_one, tiles):
            if res is None:
                continue
            zz, tx, ty, raw = res
            zooms_used[str(zz)] = zooms_used.get(str(zz), 0) + 1
            im = Image.open(io.BytesIO(raw)).convert("RGB")
            if zz < z:
                scale = 2 ** (z - zz)
                sub_x = (x % scale) * (256 // scale)
                sub_y = (y % scale) * (256 // scale)
                sub_s = 256 // scale
                im = im.crop((sub_x, sub_y, sub_x + sub_s, sub_y + sub_s)).resize((256, 256), Image.Resampling.BILINEAR)
            canvas.paste(im, ((x - min_x) * 256, (y - min_y) * 256))

    canvas.save(mosaic_path, quality=92)
    meta = {
        "zoom": zoom,
        "originPx": [min_x * 256, min_y * 256],
        "size": [w, h],
        "zooms": zooms_used,
        "tiles": len(tiles),
        "source": url_tmpl,
    }
    meta_path.write_text(json.dumps(meta, indent=2))
    return folder, f"ok({len(tiles)}t,{w}x{h},{zooms_used})"


def probe_z19_availability(cids):
    """Check 1 center tile at z19 for each circuit to see which venues have z19 Esri imagery."""
    results = {}
    def probe(cid):
        coords = load_geojson_coords(cid)
        lon = sum(c[0] for c in coords) / len(coords)
        lat = sum(c[1] for c in coords) / len(coords)
        px, py = lon_lat_to_px(lon, lat, 19)
        tx, ty = int(px // 256), int(py // 256)
        try:
            raw = http_get(ESRI_URL.format(z=19, x=tx, y=ty), timeout=10, retries=1)
            ok = not is_gray_placeholder(raw)
        except Exception:
            ok = False
        return cid, ok

    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
        for cid, ok in pool.map(probe, cids):
            results[cid] = ok
    return results


# ------------------------------------------------------------------ 3. OpenF1 sample fetch
OPENF1_SHORT_MAP = {
    "melbourne": ["melbourne"],
    "shanghai": ["shanghai"],
    "suzuka": ["suzuka"],
    "sakhir": ["sakhir"],
    "jeddah": ["jeddah"],
    "miami": ["miami"],
    "imola": ["imola"],
    "monaco": ["montecarlo", "monaco"],
    "barcelona": ["catalunya", "barcelona"],
    "montreal": ["montreal"],
    "spielberg": ["spielberg"],
    "silverstone": ["silverstone"],
    "spafrancorchamps": ["spafrancorchamps", "spa"],
    "budapest": ["hungaroring", "budapest"],
    "zandvoort": ["zandvoort"],
    "monza": ["monza"],
    "madrid": ["madrid", "madring"],
    "baku": ["baku"],
    "sepang": ["sepang"],
    "singapore": ["singapore"],
    "austin": ["austin"],
    "mexicocity": ["mexicocity", "mexico"],
    "interlagos": ["interlagos", "saopaulo"],
    "lasvegas": ["lasvegas"],
    "lusail": ["lusail"],
    "yasmarina": ["yasmarinacircuit", "yasmarina", "abudhabi"],
}


def norm_key(s):
    return "".join(ch.lower() for ch in s if ch.isalnum())


def fetch_openf1_laps(cids, force=False):
    OPENF1_DIR.mkdir(parents=True, exist_ok=True)
    sessions_cache = OPENF1_DIR / "sessions_2025_2026.json"
    if sessions_cache.exists() and not force:
        sessions = json.loads(sessions_cache.read_text())
    else:
        s2025 = json.loads(http_get("https://api.openf1.org/v1/sessions?year=2025&session_name=Race", timeout=25).decode())
        time.sleep(2.2)
        s2026 = json.loads(http_get("https://api.openf1.org/v1/sessions?year=2026&session_name=Race", timeout=25).decode())
        sessions = s2026 + s2025  # prefer 2026 over 2025
        sessions_cache.write_text(json.dumps(sessions, indent=2))
        time.sleep(2.2)

    print(f"OpenF1 sessions loaded: {len(sessions)}")
    matched = {}
    for cid in cids:
        aliases = OPENF1_SHORT_MAP.get(cid, [cid])
        for s in sessions:
            if s.get("is_cancelled"):
                continue
            sn = norm_key(s.get("circuit_short_name", ""))
            if any(a == sn or a in sn for a in aliases):
                matched[cid] = s
                break

    fetched = 0
    for cid in cids:
        out = OPENF1_DIR / f"{cid}_lap.json"
        if out.exists() and not force:
            print(f"  openf1 {cid}: cached")
            continue
        sess = matched.get(cid)
        if not sess:
            print(f"  openf1 {cid}: no 2025/2026 race session")
            continue
        sk = sess["session_key"]
        try:
            laps = json.loads(http_get(f"https://api.openf1.org/v1/laps?session_key={sk}&lap_number=10", timeout=25).decode())
            time.sleep(2.2)
            # Pick a clean lap with duration between 60 and 140s
            clean = [l for l in laps if l.get("date_start") and l.get("lap_duration") and 55 < l["lap_duration"] < 150 and not l.get("is_pit_out_lap")]
            if not clean:
                laps = json.loads(http_get(f"https://api.openf1.org/v1/laps?session_key={sk}&lap_number=5", timeout=25).decode())
                time.sleep(2.2)
                clean = [l for l in laps if l.get("date_start") and l.get("lap_duration") and 55 < l["lap_duration"] < 150 and not l.get("is_pit_out_lap")]
            if not clean:
                print(f"  openf1 {cid} (sk={sk}): no clean lap found")
                continue
            clean.sort(key=lambda l: l["lap_duration"])
            pick = clean[0]
            dn = pick["driver_number"]
            ds = pick["date_start"]
            dur = float(pick["lap_duration"])
            # Parse ISO timestamp and add duration + 3s padding
            from datetime import datetime, timedelta
            dt0 = datetime.fromisoformat(ds.replace("Z", "+00:00"))
            dt1 = dt0 + timedelta(seconds=dur + 3.0)
            q_start = urllib.parse.quote(dt0.isoformat())
            q_end = urllib.parse.quote(dt1.isoformat())
            loc_url = f"https://api.openf1.org/v1/location?session_key={sk}&driver_number={dn}&date>={q_start}&date<={q_end}"
            locs = json.loads(http_get(loc_url, timeout=30).decode())
            time.sleep(2.2)
            valid = [p for p in locs if (p.get("x") or 0) != 0 or (p.get("y") or 0) != 0]
            if len(valid) >= 40:
                out.write_text(json.dumps({
                    "circuit": cid,
                    "year": sess.get("year"),
                    "session_key": sk,
                    "circuit_short_name": sess.get("circuit_short_name"),
                    "driver_number": dn,
                    "lap_number": pick["lap_number"],
                    "lap_duration": dur,
                    "locations": valid,
                }))
                fetched += 1
                print(f"  openf1 {cid} ({sess.get('year')} sk={sk}): {len(valid)} pts (drv {dn}, lap {pick['lap_number']}, {dur:.2f}s)")
            else:
                print(f"  openf1 {cid} ({sess.get('year')} sk={sk}): only {len(valid)} valid pts")
        except Exception as exc:
            print(f"  openf1 {cid} ({sess.get('year')} sk={sk}): err {exc}")
            time.sleep(3.0)
    print(f"OpenF1 lap fetch complete: {fetched} new laps saved.")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--osm", action="store_true")
    p.add_argument("--imagery", action="store_true")
    p.add_argument("--clarity-silverstone", action="store_true")
    p.add_argument("--probe-z19", action="store_true")
    p.add_argument("--openf1", action="store_true")
    p.add_argument("--tier1-only", action="store_true")
    p.add_argument("--force", action="store_true")
    args = p.parse_args()

    cids = TIER1_IDS if args.tier1_only else all_circuit_ids()
    if args.osm:
        print(f"=== Fetching OSM data for {len(cids)} circuits (3 workers) ===")
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            futs = [pool.submit(fetch_osm_circuit, cid, args.force) for cid in cids]
            for fut in concurrent.futures.as_completed(futs):
                cid, status, sz = fut.result()
                print(f"  osm {cid:18s}: {status} ({sz//1024} KB)")

    if args.imagery:
        print(f"=== Fetching missing Esri z18 imagery for {len(cids)} circuits ===")
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(fetch_imagery_circuit, cid, None, 18, ESRI_URL, args.force) for cid in cids]
            for fut in concurrent.futures.as_completed(futs):
                folder, status = fut.result()
                print(f"  img {folder:18s}: {status}")

    if args.clarity_silverstone:
        print("=== Fetching cloud-free Esri Clarity imagery for Silverstone & Madrid ===")
        for cid, folder in [("silverstone", "silverstone-clarity"), ("madrid", "madrid-clarity")]:
            f, st = fetch_imagery_circuit(cid, folder_name=folder, zoom=18, url_tmpl=CLARITY_URL, force=args.force)
            print(f"  clarity {f}: {st}")

    if args.probe_z19:
        print("=== Probing z19 Esri availability ===")
        res = probe_z19_availability(TIER1_IDS)
        yes = [k for k, v in res.items() if v]
        print(f"  z19 available ({len(yes)}/{len(TIER1_IDS)}): {', '.join(yes)}")
        (IMAGERY_ROOT / "_z19_availability.json").write_text(json.dumps(res, indent=2))

    if args.openf1:
        print("=== Fetching OpenF1 2025/2026 clean lap samples for Tier 1 circuits ===")
        fetch_openf1_laps(TIER1_IDS, force=args.force)


if __name__ == "__main__":
    main()
