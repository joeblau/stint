#!/usr/bin/env python3
"""Fetch the last 7 missing OSM circuits from maps.mail.ru Overpass mirror (1-by-1, fast)
and clean non-glitched OpenF1 laps for Budapest and Shanghai."""
import json
import math
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
APPLE_RES = REPO_ROOT / "apple" / "Stint" / "Resources"
IMAGERY_ROOT = REPO_ROOT / "telemetry" / "geometry" / "imagery"
OSM_DIR = IMAGERY_ROOT / "_osm"
OPENF1_DIR = IMAGERY_ROOT / "_openf1"
UA = "StintTrackAudit/1.0 (+https://github.com/joeblau/stint)"
ENDPOINT = "https://maps.mail.ru/osm/tools/overpass/api/interpreter"
STREET_CIRCUITS = {"monaco", "baku", "singapore", "lasvegas", "jeddah", "miami", "melbourne", "montreal", "madrid"}


def http_get(url, data=None, timeout=60):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def get_bbox(cid, pad=0.008):
    doc = json.loads((APPLE_RES / f"{cid}.geojson").read_text())
    coords = doc["features"][0]["geometry"]["coordinates"]
    lons = [c[0] for c in coords]
    lats = [c[1] for c in coords]
    return min(lats) - pad, min(lons) - pad, max(lats) + pad, max(lons) + pad


def fetch_missing_osm_one_by_one():
    all_cids = sorted(p.stem for p in APPLE_RES.glob("*.geojson") if ".surface." not in p.name)
    missing = [c for c in all_cids if not (OSM_DIR / f"{c}.json").exists()]
    print(f"Remaining OSM circuits: {missing}")
    for c in missing:
        s, w, n, e = get_bbox(c, pad=0.006)
        bb = f"{s:.6f},{w:.6f},{n:.6f},{e:.6f}"
        clauses = [
            f'  way["highway"="raceway"]({bb});',
            f'  relation["type"="circuit"]({bb});',
            f'  relation["sport"~"motor|racing|formula"]({bb});',
        ]
        if c in STREET_CIRCUITS:
            clauses.append(f'  relation["route"~"raceway|circuit|motorsport"]({bb});')
            clauses.append(f'  way["highway"~"primary|secondary|tertiary|trunk|unclassified"]["name"]({bb});')
        q = "[out:json][timeout:45];\n(\n" + "\n".join(clauses) + "\n);\nout body;\n>;\nout skel qt;"
        body = urllib.parse.urlencode({"data": q}).encode()
        for attempt in range(3):
            try:
                raw = http_get(ENDPOINT, data=body, timeout=55)
                doc = json.loads(raw.decode("utf-8"))
                if "elements" in doc:
                    (OSM_DIR / f"{c}.json").write_text(json.dumps(doc))
                    print(f"  osm {c:18s}: ok({len(doc['elements'])} els)")
                    break
            except Exception as exc:
                print(f"  osm {c} attempt {attempt+1}: {exc}")
                time.sleep(3.0)
        time.sleep(1.5)


def fetch_clean_lap(cid, aliases):
    sessions = json.loads((OPENF1_DIR / "sessions_2025_2026.json").read_text())
    cands = [s for s in sessions if not s.get("is_cancelled") and any(a in "".join(ch.lower() for ch in s.get("circuit_short_name", "") if ch.isalnum()) for a in aliases)]
    for sess in cands:
        sk = sess["session_key"]
        try:
            laps = json.loads(http_get(f"https://api.openf1.org/v1/laps?session_key={sk}&lap_number=15", timeout=25).decode())
            time.sleep(2.2)
            clean = [l for l in laps if l.get("date_start") and l.get("lap_duration") and 60 < l["lap_duration"] < 140 and not l.get("is_pit_out_lap")]
            clean.sort(key=lambda l: l["lap_duration"])
            for pick in clean[:4]:
                dn = pick["driver_number"]
                dt0 = datetime.fromisoformat(pick["date_start"].replace("Z", "+00:00"))
                dt1 = dt0 + timedelta(seconds=float(pick["lap_duration"]) + 2.0)
                qs = urllib.parse.quote(dt0.isoformat())
                qe = urllib.parse.quote(dt1.isoformat())
                locs = json.loads(http_get(f"https://api.openf1.org/v1/location?session_key={sk}&driver_number={dn}&date>={qs}&date<={qe}", timeout=30).decode())
                time.sleep(2.2)
                valid = sorted([p for p in locs if (p.get("x") or 0) != 0 or (p.get("y") or 0) != 0], key=lambda x: x["date"])
                if len(valid) < 80:
                    continue
                steps = [math.hypot(valid[i]["x"] - valid[i-1]["x"], valid[i]["y"] - valid[i-1]["y"]) / 10.0 for i in range(1, len(valid))]
                if max(steps) < 120.0:
                    (OPENF1_DIR / f"{cid}_lap.json").write_text(json.dumps({
                        "circuit": cid, "year": sess["year"], "session_key": sk,
                        "circuit_short_name": sess["circuit_short_name"],
                        "driver_number": dn, "lap_number": pick["lap_number"],
                        "lap_duration": pick["lap_duration"], "locations": valid,
                    }))
                    print(f"  clean openf1 {cid} ({sess['year']} sk={sk} drv={dn}): {len(valid)} pts, maxStep={max(steps):.1f}m")
                    return
                else:
                    print(f"  skip glitched {cid} ({sess['year']} sk={sk} drv={dn}): maxStep={max(steps):.1f}m")
        except Exception as exc:
            print(f"  err {cid} sk={sk}: {exc}")
            time.sleep(2.5)


if __name__ == "__main__":
    fetch_missing_osm_one_by_one()
    fetch_clean_lap("budapest", ["hungaroring", "budapest"])
    fetch_clean_lap("shanghai", ["shanghai"])
