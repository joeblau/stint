# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = [
#   "numpy>=2.0",
#   "scipy>=1.14",
#   "pillow>=11",
#   "shapely>=2.1",
#   "pyproj>=3.6",
#   "pyarrow>=18",
#   "rasterio>=1.4",
#   "laspy>=2.5",
#   "lazrs>=0.6",
#   "fast-simplification>=0.1.7",
# ]
# ///
"""Unified 2026 Formula 1 geospatial circuit reconstruction CLI.

Usage:
    uv run unreal/Tools/circuit_builder/build_circuit.py monaco miami
    uv run unreal/Tools/circuit_builder/build_circuit.py --all
    uv run unreal/Tools/circuit_builder/build_circuit.py monaco --circuits-dir /tmp/overrides --assets-dir build/scratch

--circuits-dir DIR  overlay directory for circuits/<cid>.json (sets STINT_CIRCUITS_DIR before anything loads)
--assets-dir DIR    write <cid>/ outputs under DIR instead of unreal/Assets (scratch builds)
"""
from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import os
import sys
import time
from pathlib import Path

import numpy as np

# Allow running both as `uv run unreal/Tools/circuit_builder/build_circuit.py` and `-m circuit_builder.build_circuit`
TOOLS_DIR = Path(__file__).resolve().parents[1]
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))


def _early_circuits_dir(argv: list[str]) -> str | None:
    """--circuits-dir must be applied before coords.py builds CIRCUIT_PROFILES at import time."""
    for i, a in enumerate(argv):
        if a == "--circuits-dir" and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith("--circuits-dir="):
            return a.split("=", 1)[1]
    return None


_cdir = _early_circuits_dir(sys.argv[1:]) if __name__ == "__main__" else None
if _cdir:
    os.environ["STINT_CIRCUITS_DIR"] = str(Path(_cdir).resolve())

from circuit_builder.coords import (  # noqa: E402
    ASSETS_DIR,
    CIRCUIT_PROFILES,
    LocalFrame,
    ProvenanceLog,
    load_season_tracks,
)
from circuit_builder import overrides  # noqa: E402
from circuit_builder.environment import build_venue_glb_and_instances  # noqa: E402
from circuit_builder.grid_surface import apply_manifest, apply_provenance, conform_grid  # noqa: E402
from circuit_builder.lidar import load_or_build_lidar  # noqa: E402
from circuit_builder.raster import build_elevation_model, build_seamless_ortho  # noqa: E402
from circuit_builder.textures import ensure_textures  # noqa: E402
from circuit_builder.track import build_track_data, write_track_binaries  # noqa: E402
from circuit_builder.validator import validate_circuit  # noqa: E402


def circuit_stem(cid: str) -> str:
    return cid[0].upper() + cid[1:]


def _elevation_source(elev, lidar) -> str:
    """Name the elevation source; W1-RASTER's ElevationModel.kind/name are used when present."""
    legacy = (
        f"LiDAR 1m DTM ({lidar.crs_label} / {lidar.vertical_datum})"
        if lidar is not None
        else ("USGS 1m DEM + Copernicus 30m DSM" if elev.dem_grids else "Copernicus GLO-30 DSM")
    )
    kind = getattr(elev, "kind", None)
    name = next((v for v in (getattr(elev, a, None) for a in ("name", "source_name", "label", "source")) if isinstance(v, str) and v), None)
    # elev.name is the human source string (legacy strings unchanged; a DTM is "DTM <file> (<CRS>, <res> m)");
    # the kind goes to manifest["elevationKind"] so startswith("Copernicus") checks keep working.
    if kind and name:
        return name
    return legacy


def _env_track_view(track):
    """TrackData.escape_polygons is (name, poly, pave) since wave 1. An environment.py that still unpacks
    two values (`for _, poly in track.escape_polygons`) gets a 2-tuple view; otherwise the track as is."""
    import inspect
    import re

    from circuit_builder import environment as _env

    try:
        src = inspect.getsource(_env)
    except (OSError, TypeError):
        src = ""
    legacy = re.search(r"for\s+\w+\s*,\s*\w+\s+in\s+track\.escape_polygons", src) is not None
    if legacy and any(len(ep) > 2 for ep in track.escape_polygons):
        return dataclasses.replace(track, escape_polygons=[(ep[0], ep[1]) for ep in track.escape_polygons])
    return track


def _validate(track, venue_glb: Path, val_path: Path) -> dict:
    """validator.py may still unpack escape_polygons as (name, poly); retry with a 2-tuple view if so."""
    try:
        return validate_circuit(track, venue_glb, val_path)
    except ValueError as e:
        if "unpack" not in str(e):
            raise
        compat = dataclasses.replace(track, escape_polygons=[(ep[0], ep[1]) for ep in track.escape_polygons])
        return validate_circuit(compat, venue_glb, val_path)


def _manifest_venue_keys(manifest: dict, provenance, venue_glb: Path) -> None:
    """Additive manifest keys from the venue build: startLine.gridS / gantryS (markings.start_line) and
    venueBoundsMeters (every Venue.glb mesh, buildings and landmarks included; boundsMeters stays terrain-based)."""
    try:
        for src in provenance.to_dict().get("sources", []):
            if src.get("layer") != "venue_overrides":
                continue
            notes = src.get("notes")
            stats = json.loads(notes) if isinstance(notes, str) else (notes or {})
            g = stats.get("gantry") or {}
            sl = manifest.get("startLine")
            if isinstance(sl, dict) and g.get("start_line_s") is not None:
                sl["gridS"] = round(float(g["start_line_s"]), 2)
                if g.get("gantry_s") is not None:
                    sl["gantryS"] = round(float(g["gantry_s"]), 2)
            break
    except Exception as e:  # informational keys only
        print(f"  ! startLine.gridS: {e}")
    try:
        import struct as _struct
        data = venue_glb.read_bytes()
        jl = _struct.unpack_from("<I", data, 12)[0]
        doc = json.loads(data[20:20 + jl])
        lo, hi = [float("inf")] * 3, [float("-inf")] * 3
        for mesh in doc.get("meshes", []):
            for prim in mesh.get("primitives", []):
                acc = doc["accessors"][prim["attributes"]["POSITION"]]
                if "min" in acc and "max" in acc:
                    lo = [min(a, b) for a, b in zip(lo, acc["min"])]
                    hi = [max(a, b) for a, b in zip(hi, acc["max"])]
        if lo[0] < float("inf"):
            manifest["venueBoundsMeters"] = {"min": [round(v, 2) for v in lo], "max": [round(v, 2) for v in hi]}
    except Exception as e:  # informational key only
        print(f"  ! venueBoundsMeters: {e}")


def _manifest_track_keys(track, stem: str, cid: str) -> dict:
    """Additive manifest keys from TrackData (wave 1): control line, structures, pit, Bank.bin, override hash."""
    def r(v, nd=2):
        return None if v is None else round(float(v), nd)

    return {
        "startLine": dict(track.start_line),
        "centerlineSource": track.centerline_source,
        "widthSource": track.width_source,
        "tumRegistration": dict(track.tum_registration),
        "tunnelSpans": [
            {
                "s0": r(t["s0"]), "s1": r(t["s1"]), "lengthM": r(t.get("length_m")), "stations": [t["i0"], t["i1"]],
                "name": t.get("name"), "explicit": bool(t.get("explicit")), "shell": bool(t.get("shell", True)),
                "shellHalfWidthM": r(t.get("shell_half_width_m")),
            }
            for t in track.tunnel_spans
        ],
        "overpasses": [
            {
                "s": r(o["s"]), "station": o["station"], "kind": o["kind"], "clearanceM": r(o.get("clearance_m")),
                "deckDepthM": r(o.get("deck_depth_m")), "widthM": r(o.get("width_m")), "spanM": r(o.get("span_m")),
                "yawDeg": r(o.get("yaw_deg"), 3), "trackYawDeg": r(o.get("track_yaw_deg"), 3), "gltfMeters": o.get("xyz"),
                "label": o.get("label"), "confirmed": bool(o.get("confirmed")), "source": o.get("source"),
            }
            for o in track.overpasses
        ],
        "deckSpans": [
            {
                "kind": d["kind"], "s0": r(d["s0"]), "s1": r(d["s1"]), "stations": [d.get("i0"), d.get("i1")],
                "flatS0": r(d.get("flat_s0")), "flatS1": r(d.get("flat_s1")), "deckY": r(d.get("deck_y"), 3),
                "clearanceM": r(d.get("clearance_m")), "lowerS": r(d.get("lower_s")), "lowerY": r(d.get("lower_y"), 3),
                "parapet": bool(d.get("parapet", True)),
            }
            for d in track.deck_spans
        ],
        "crossings": [
            {"s": c["s"], "station": c["station"], "kind": c["kind"], "relation": c["relation"],
             "yawDeg": c["yaw_deg"], "level": c["level"], "class": c["class"]}
            for c in track.crossings
        ],
        "pit": {
            "side": track.pit_side,
            "lengthM": r(track.pit_length_m, 1),
            "source": track.pit_source,
            "widthM": r(track.pit_width_m),
            "entryStation": int(track.pit_entry_station),
            "exitStation": int(track.pit_exit_station),
            "entryS": r(track.station_s[track.pit_entry_station]),
            "exitS": r(track.station_s[track.pit_exit_station]),
            "samples": int(len(track.pit_xyz)),
            "tunnelSamples": int(getattr(track.pit_tunnel, "sum", lambda: 0)()),
        },
        "bankFile": f"{stem}Bank.bin",
        "overrideSHA256": overrides.file_sha256(cid),
        "overrideInputsSHA256": overrides.inputs_sha256(cid),
    }


def build_one(cid: str, tracks: dict[str, dict], force_cache: bool = False, ortho_size: int = 4096,
              assets_dir: Path | None = None) -> dict:
    t0 = time.perf_counter()
    if cid not in tracks:
        raise ValueError(f"Unknown 2026 circuit '{cid}'. Available: {sorted(tracks.keys())}")
    row = tracks[cid]
    stem = circuit_stem(cid)
    out_dir = (assets_dir or ASSETS_DIR) / cid
    out_dir.mkdir(parents=True, exist_ok=True)
    frame = LocalFrame.for_circuit(cid, row)
    provenance = ProvenanceLog(cid)

    # Estimate local bounding box from tracks.csv bbox_wsen padded by 550m for seamless horizon
    w, s, e, n = json.loads(row["bbox_wsen"])
    x_corners, z_corners = frame.lonlat_to_xz([w, e], [n, s])
    pad = 550.0
    bbox_xz = (
        float(min(x_corners)) - pad,
        float(min(z_corners)) - pad,
        float(max(x_corners)) + pad,
        float(max(z_corners)) + pad,
    )

    print(f"\n=== [{row['round']}/23] Reconstructing {row['name']} ({cid}) ===")
    textures = ensure_textures()

    # 1. LiDAR streaming DTM/DSM/CHM (Monaco 115.7M pts, Miami 132.9M pts)
    lidar = load_or_build_lidar(frame, bbox_xz, provenance, cell_m=1.0, force=force_cache)

    # 2. Multi-source Elevation Model (LiDAR -> 1m USGS DEM -> 30m Copernicus DSM)
    elev = build_elevation_model(frame, lidar, bbox_xz, provenance)

    # 3. Seamless Local-Metric Orthophoto (5cm IGN / 25cm PNOA / 30-60cm NAIP / 2026 Sentinel-2 + Overture)
    ortho = build_seamless_ortho(frame, bbox_xz, provenance, size=ortho_size, force=force_cache)

    # 4. Evidence-driven Track Geometry, Banking, Pit Lane, and Opening-Aware Barriers
    track = build_track_data(frame, row, elev, lidar, provenance)
    write_track_binaries(track, out_dir, stem)

    # 5. Permanent & Temporary 3D Venue GLB + HISM Instances JSON
    venue_glb, inst_json, layers, bounds = build_venue_glb_and_instances(
        _env_track_view(track), elev, lidar, ortho, textures, provenance, out_dir, stem
    )

    # 6. Provenance & Manifest JSON (100% compatible with MiamiReplay.swift & UE5 import_venue.py)
    road = np.fromfile(out_dir / f"{stem}Road.bin", "<f4").reshape(-1, 5)
    grid = conform_grid(venue_glb, road, cid=cid, origin=frame.origin_dict())
    prov_path = out_dir / f"{cid}-provenance.json"
    prov_doc = provenance.to_dict()
    apply_provenance(prov_doc, grid)
    prov_path.write_text(json.dumps(prov_doc, indent=2), encoding="utf-8")

    prof = CIRCUIT_PROFILES.get(cid, {})
    glb_sha = hashlib.sha256(venue_glb.read_bytes()).hexdigest()
    manifest = {
        "version": 2,
        "circuitID": cid,
        "displayName": row["label"],
        "eventName": row["event"],
        "circuitName": row["name"],
        "round": int(row["round"]),
        "offline": True,
        "targetEngine": "Unreal Engine 5.9 (Apple Silicon Metal)",
        "coordinateSystem": {
            "glb": "Right-handed Y-up meters (+X East, +Y Up, +Z South)",
            "ue5Import": "Left-handed Z-up centimeters (+X East, +Y South, +Z Up; Interchange auto-scales x100)",
        },
        "origin": frame.origin_dict(),
        "lapLengthMeters": round(track.lap_length_m, 1),
        "fiaLengthMeters": round(track.fia_length_m, 1),
        "stationCount": int(len(track.center)),
        "elevationSource": _elevation_source(elev, lidar),
        "elevationRangeMeters": {
            "min": round(float(track.center[:, 1].min()), 3),
            "max": round(float(track.center[:, 1].max()), 3),
            "span": round(float(track.center[:, 1].max() - track.center[:, 1].min()), 3),
        },
        "maxBankingDegrees": round(float(max(abs(track.bank_rad.min()), abs(track.bank_rad.max())) * 180.0 / 3.14159265), 2),
        "lighting": {
            "mode": prof.get("lighting", "day"),
            "night": bool(prof.get("night", False)),
            "sunPitchDeg": prof.get("sun_pitch", -42),
            "sunYawDeg": prof.get("sun_yaw", -48),
        },
        "glbFile": venue_glb.name,
        "glbSHA256": glb_sha,
        "glbBytes": venue_glb.stat().st_size,
        "provenanceFile": prov_path.name,
        "boundsMeters": bounds,
        "boundsUE5Cm": {
            "min": [round(bounds["min"][0] * 100, 1), round(bounds["min"][2] * 100, 1), round(bounds["min"][1] * 100, 1)],
            "max": [round(bounds["max"][0] * 100, 1), round(bounds["max"][2] * 100, 1), round(bounds["max"][1] * 100, 1)],
        },
        "layers": layers,
        "cameras": track.cameras,
    }
    manifest.update(_manifest_track_keys(track, stem, cid))
    _manifest_venue_keys(manifest, provenance, venue_glb)
    apply_manifest(manifest, grid)
    kind = getattr(elev, "kind", None)
    if kind:
        manifest["elevationKind"] = kind
    entry_fn = getattr(elev, "manifest_entry", None)
    if callable(entry_fn):
        try:
            manifest["elevationModel"] = json.loads(json.dumps(
                entry_fn(), default=lambda o: o.item() if hasattr(o, "item") else (o.tolist() if hasattr(o, "tolist") else str(o))))
        except Exception as e:  # informational key only; never fail a build on it
            print(f"  ! {cid}: elevation manifest_entry() failed: {e}")
    manifest_path = out_dir / f"{cid}-track-manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    # 7. Automated Geometry & Accuracy Validation
    val_path = out_dir / f"{cid}-validation.json"
    val = _validate(track, venue_glb, val_path)
    dt = time.perf_counter() - t0
    status = "PASS" if val["passed"] else f"WARN ({len(val['issues'])} issues)"
    print(
        f"[{cid}] {status} in {dt:.1f}s | len={val['lapLengthMeters']}m (FIA {val['fiaLengthMeters']}m, {val['lengthDeltaPercent']:+.2f}%) "
        f"| elev_span={val['elevationRangeMeters']['span']}m | bank={val['maxBankingDegrees']}deg "
        f"| tris={val['totalTriangles']:,} | GLB={val['glbBytes']/1e6:.1f} MB"
    )
    if val["issues"]:
        for iss in val["issues"]:
            print(f"  ! {iss}")
    return val


def main() -> None:
    parser = argparse.ArgumentParser(description="Build 2026 F1 circuits from collected geospatial datasets.")
    parser.add_argument("circuits", nargs="*", help="Circuit IDs (e.g. monaco miami)")
    parser.add_argument("--all", action="store_true", help="Build all 23 circuits of the 2026 season")
    parser.add_argument("--force", action="store_true", help="Rebuild LiDAR and orthophoto caches")
    parser.add_argument("--ortho-size", type=int, default=4096, help="Ortho mosaic resolution (default 4096)")
    parser.add_argument("--circuits-dir", default=None,
                        help="Overlay directory for circuits/<cid>.json (sets STINT_CIRCUITS_DIR)")
    parser.add_argument("--assets-dir", default=None,
                        help="Write outputs to DIR/<cid>/ instead of unreal/Assets/<cid>/ (scratch builds)")
    args = parser.parse_args()
    if args.circuits_dir:
        os.environ["STINT_CIRCUITS_DIR"] = str(Path(args.circuits_dir).resolve())
    assets_dir = Path(args.assets_dir).resolve() if args.assets_dir else None

    tracks = load_season_tracks()
    targets = list(tracks.keys()) if args.all else (args.circuits or ["monaco", "miami"])
    summary = []
    for cid in targets:
        # Use full 4096px ortho for LiDAR/high-res aerial circuits, 2048px for Sentinel-only if requested
        sz = args.ortho_size
        try:  # W1-RASTER: cap from the best available aerial resolution (same tuple as below for current data)
            from circuit_builder.raster import choose_ortho_size
            sz = choose_ortho_size(cid, sz)
        except ImportError:
            if cid not in ("monaco", "miami", "barcelona", "madrid", "austin", "lasvegas") and sz > 2048:
                sz = 2048
        summary.append(build_one(cid, tracks, force_cache=args.force, ortho_size=sz, assets_dir=assets_dir))

    passed = sum(1 for r in summary if r["passed"])
    print(f"\n=== Circuit Builder Summary: {passed}/{len(summary)} circuits passed all geometry checks ===")
    if passed < len(summary):
        sys.exit(1)


if __name__ == "__main__":
    main()
