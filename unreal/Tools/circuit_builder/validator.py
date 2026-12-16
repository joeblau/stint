# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "scipy>=1.14", "shapely>=2.0"]
# ///
"""Automated geometry, FIA length, winding, opening-clearance, and obstruction validator.

build_circuit.py calls validate_circuit(track, venue_glb, out_path) after writing a circuit. On
top of the original checks it runs qa/qa_geometry.py on the freshly written assets and adds an
issue for each failed expectation (thresholds from circuits/<cid>.json qa.thresholds over
overrides.QA_DEFAULTS; checks named in qa.skip are ignored):

    terrain_holes       missing terrain quads within 50 m of the track outside declared tunnels
    corridor_intrusion  non-road triangles inside the road envelope, incl. the declared tunnel bore
    pit_intrusion       triangles inside the pit lane corridor
    barrier_coverage    < barrier_coverage_min (0.90) of non-opening stations, per side
    grid_slots          != markings.grid_slots / qa grid_slots (22)
    pit_side            built pit side != pit.side
    overpass_clearance  declared overpass missing or below its clearance_m
    max_grade           grade above elevation.max_grade_pct (or a tunnel span's max_grade_pct)
    lap_delta           |Road.bin midline lap - FIA length| > lap_delta_pct_max (0.5 %)

Set STINT_VALIDATOR_QA=0 to skip the QA pass (legacy checks only).

Standalone (any asset dir, e.g. an old snapshot; prints the report, writes nothing unless --out):
    uv run unreal/Tools/circuit_builder/validator.py monaco --assets build/_snapshot-2026-12-14-pre-trackfix/unreal/Assets/monaco
Exit code 1 when the circuit fails.
"""
from __future__ import annotations

import json
import os
import struct
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np
import shapely
from scipy.spatial import cKDTree

if TYPE_CHECKING:  # only for annotations; keeps the standalone CLI free of track.py imports
    from .track import TrackData

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from circuit_builder import overrides  # noqa: E402
    from circuit_builder.qa import qa_geometry  # noqa: E402
else:
    from . import overrides
    from .qa import qa_geometry


def _load_glb_meshes(glb_path: Path) -> dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]]:
    """Return {mesh_name: (positions Nx3, normals Nx3, indices Mx3)} from a GLB."""
    raw = glb_path.read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + jlen])
    blob = raw[28 + jlen :]

    def read_acc(idx: int) -> np.ndarray:
        a = doc["accessors"][idx]
        v = doc["bufferViews"][a["bufferView"]]
        n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
        dt = {5121: "u1", 5123: "<u2", 5125: "<u4", 5126: "<f4"}[a["componentType"]]
        arr = np.frombuffer(blob, dt, a["count"] * n, v.get("byteOffset", 0) + a.get("byteOffset", 0))
        return arr.reshape(-1, n) if n > 1 else arr

    out: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
    for mesh in doc.get("meshes", []):
        ps, ns, idx_list = [], [], []
        offset = 0
        for prim in mesh.get("primitives", []):
            if "indices" not in prim:
                continue
            p = read_acc(prim["attributes"]["POSITION"]).astype(np.float64)
            nm = read_acc(prim["attributes"]["NORMAL"]).astype(np.float64) if "NORMAL" in prim["attributes"] else np.zeros_like(p)
            ix = read_acc(prim["indices"]).astype(np.int32).reshape(-1, 3) + offset
            ps.append(p)
            ns.append(nm)
            idx_list.append(ix)
            offset += len(p)
        if ps:
            out[mesh["name"]] = (np.vstack(ps), np.vstack(ns), np.vstack(idx_list))
    return out


def _escape_polygons_from_overrides(cid: str, manifest: dict[str, Any]) -> list[tuple[str, Any]]:
    """(name, shapely polygon) escape openings declared in circuits/<cid>.json (standalone mode)."""
    import shapely.geometry as sgeom
    out = []
    try:
        doc = overrides.load(cid)
    except Exception:  # noqa: BLE001
        return out
    origin = manifest.get("origin") or {}
    for e in overrides.get(doc, "escape_openings", []) or []:
        if e.get("local_box"):
            x0, z0, x1, z1 = e["local_box"]
            out.append((e.get("name", "escape"), sgeom.box(min(x0, x1), min(z0, z1), max(x0, x1), max(z0, z1))))
        elif e.get("polygon_ll") and origin:
            pts = [((lon - origin["longitude"]) * origin["lonMetersPerDeg"], -(lat - origin["latitude"]) * origin["latMetersPerDeg"])
                   for lon, lat in e["polygon_ll"]]
            out.append((e.get("name", "escape"), sgeom.Polygon(pts)))
    return out


def _legacy_checks(meshes: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]], escape_polygons: list[tuple[str, Any]],
                   issues: list[str]) -> tuple[float, list[dict[str, Any]]]:
    # Road surface upward normal winding check
    asphalt_up_ratio = 1.0
    for key in ("Permanent_Track_Asphalt", "Track_Asphalt"):
        if key in meshes:
            pos, _, tris = meshes[key]
            v0, v1, v2 = pos[tris[:, 0]], pos[tris[:, 1]], pos[tris[:, 2]]
            fn = np.cross(v1 - v0, v2 - v0)
            asphalt_up_ratio = float((fn[:, 1] > 0).mean()) if len(fn) else 1.0
            break
    if asphalt_up_ratio < 0.995:
        issues.append(f"Track asphalt upward winding {asphalt_up_ratio*100:.1f}% < 99.5%")

    # Barrier/fence/sponsor opening clearance check across ALL registered FIA escape roads
    barrier_mesh_keys = [k for k in meshes if any(tok in k for tok in ("Barrier", "CatchFence", "Tecpro", "Sponsor", "Armco"))]
    opening_reports: list[dict[str, Any]] = []
    for item in escape_polygons:
        esc_name, esc_poly = item[0], item[1]
        x0, z0, x1, z1 = esc_poly.bounds
        # Triangle centroids inside the polygon itself (shrunk 0.3 m so a barrier running along its edge does not
        # count), not its axis-aligned bounding box: a diagonal escape road or a straight-on escape at a 90-degree
        # corner has the corner's own barriers inside its bbox (Monaco, Baku T1/T3/T15).
        inner = esc_poly.buffer(-0.3)
        blocking_tris = 0
        blocking_layers: dict[str, int] = {}
        for bk in barrier_mesh_keys:
            pos, _, tris = meshes[bk]
            if inner.is_empty or len(tris) == 0:
                continue
            centroids = pos[tris].mean(axis=1)
            in_box = (centroids[:, 0] >= x0) & (centroids[:, 0] <= x1) & (centroids[:, 2] >= z0) & (centroids[:, 2] <= z1)
            if in_box.any():
                in_box[in_box] = shapely.contains_xy(inner, centroids[in_box, 0], centroids[in_box, 2])
            cnt = int(in_box.sum())
            if cnt > 0:
                blocking_tris += cnt
                blocking_layers[bk] = cnt
        opening_reports.append({
            "name": esc_name,
            "boundsXZ": [round(x0, 1), round(z0, 1), round(x1, 1), round(z1, 1)],
            "blockingTriangles": blocking_tris,
            "blockingLayers": blocking_layers,
            "passed": blocking_tris == 0,
        })
        if blocking_tris > 0:
            issues.append(f"Escape opening '{esc_name}' blocked by {blocking_tris} triangles: {blocking_layers}")
    return asphalt_up_ratio, opening_reports


def _qa_summary(m: dict[str, Any]) -> dict[str, Any]:
    keys = ("mode", "corridor_intrusion_tris", "corridor_intrusion_by_layer", "tunnel_bore_intrusion_tris",
            "pit_intrusion_tris", "pit_intrusion_by_layer", "terrain_holes_50m", "terrain_hole_spans", "lap_midline_m",
            "fia_length_m", "lap_delta_pct", "centerline_dev_mean_m", "centerline_dev_p95_m", "centerline_dev_max_m",
            "start_line_dev_m", "grid_slots", "pit_side", "pit_declared_side", "pit_length_m", "pit_ref_length_m",
            "barrier_coverage_left", "barrier_coverage_right", "barrier_gaps_left", "barrier_gaps_right",
            "overhead_structures", "declared_overpasses", "tunnel_spans_m", "declared_tunnel_spans_m",
            "max_grade_pct_10m", "max_grade_station", "instance_dy_p99_m", "water_levels_per_body",
            "shoulder_gap_p95_m", "bank_deg_at", "sha256", "warnings", "seconds")
    return {k: m.get(k) for k in keys}


def run_qa(cid: str, assets_dir: Path) -> tuple[dict[str, Any] | None, list[dict[str, str]], list[str], str | None]:
    """(qa metrics, qa issues, soft warnings, error) for the assets in assets_dir."""
    if os.environ.get("STINT_VALIDATOR_QA", "1").strip() in ("0", "false", "no"):
        return None, [], [], "disabled by STINT_VALIDATOR_QA=0"
    try:
        doc = qa_geometry._load_doc(cid)
        m = qa_geometry.measure(cid, assets=assets_dir, doc=doc)
        return m, qa_geometry.evaluate(m, cid, doc), qa_geometry.warnings_for(m, cid, doc), None
    except Exception as exc:  # noqa: BLE001 - never break a build on a QA crash
        import traceback
        traceback.print_exc()
        return None, [], [], f"{type(exc).__name__}: {exc}"


def _report(cid: str, meshes, issues, len_err_pct, lap_m, fia_m, center_y, bank_max, asphalt_up_ratio, opening_reports,
            obstructing_layers, venue_glb: Path, open_l: int | None, open_r: int | None,
            qa: dict[str, Any] | None, qa_issues: list[dict[str, str]], qa_warn: list[str], qa_err: str | None) -> dict[str, Any]:
    perm_layers = sorted(k for k in meshes if k.startswith("Permanent_"))
    temp_layers = sorted(k for k in meshes if k.startswith("Temporary_"))
    return {
        "circuitID": cid,
        "passed": len(issues) == 0,
        "lapLengthMeters": round(lap_m, 1),
        "fiaLengthMeters": round(fia_m, 1),
        "lengthDeltaPercent": round(len_err_pct, 2),
        "elevationRangeMeters": {
            "min": round(float(center_y.min()), 2),
            "max": round(float(center_y.max()), 2),
            "span": round(float(center_y.max() - center_y.min()), 2),
        },
        "maxBankingDegrees": round(bank_max, 2),
        "asphaltUpwardWindingRatio": round(asphalt_up_ratio, 4),
        "barrierOpeningsStations": {"left": open_l, "right": open_r},
        "escapeOpenings": opening_reports,
        "roadPrismObstructions": obstructing_layers,
        "permanentLayers": perm_layers,
        "temporaryLayers": temp_layers,
        "totalMeshes": len(meshes),
        "totalVertices": sum(len(v[0]) for v in meshes.values()),
        "totalTriangles": sum(len(v[2]) for v in meshes.values()),
        "glbBytes": venue_glb.stat().st_size,
        "issues": issues,
        "qaIssues": qa_issues,
        "qaWarnings": qa_warn,
        "qaError": qa_err,
        "qa": qa_geometry._jsonable(_qa_summary(qa)) if qa else None,
    }


def validate_circuit(track: "TrackData", venue_glb: Path, out_path: Path) -> dict[str, Any]:
    """Run automated accuracy & geometric quality checks on a baked circuit GLB."""
    venue_glb = Path(venue_glb)
    meshes = _load_glb_meshes(venue_glb)
    cid = track.circuit_id
    issues: list[str] = []

    # 1. QA metrics on the files just written (Road.bin, Pit.bin, Venue.glb, Instances.json, manifest).
    qa, qa_issues, qa_warn, qa_err = run_qa(cid, venue_glb.parent)

    # 2. FIA lap length: the QA lap_delta check (0.5 %) supersedes the legacy 2.5 % rule when QA ran.
    len_err_pct = (track.lap_length_m - track.fia_length_m) / max(1.0, track.fia_length_m) * 100.0
    if qa is None and abs(len_err_pct) > 2.5:
        issues.append(f"Lap length {track.lap_length_m:.1f}m deviates {len_err_pct:+.2f}% from FIA {track.fia_length_m:.1f}m")

    escape = [(e[0], e[1]) for e in getattr(track, "escape_polygons", [])]
    asphalt_up_ratio, opening_reports = _legacy_checks(meshes, escape, issues)

    # 3. Road driving prism clearance (legacy coarse check; qa corridor_intrusion is the precise one)
    tree = cKDTree(track.center[:, [0, 2]])
    obstructing_layers: dict[str, int] = {}
    check_keys = [
        k for k in meshes
        if any(tok in k for tok in ("Building", "Grandstand", "Barrier", "Tecpro", "Sponsor"))
        and "Tunnel" not in k and "Bridge" not in k and "Overpass" not in k and "Gantry" not in k
    ]
    for ck in check_keys:
        pos, _, tris = meshes[ck]
        if len(tris) == 0:
            continue
        cent = pos[tris].mean(axis=1)
        dists, idxs = tree.query(cent[:, [0, 2]])
        hw_min = np.minimum(track.half_width_l[idxs], track.half_width_r[idxs]) * 0.78
        road_y = track.center[idxs, 1]
        hit = (dists < hw_min) & (cent[:, 1] > road_y + 0.25) & (cent[:, 1] < road_y + 2.4)
        cnt = int(hit.sum())
        if cnt > 0:
            obstructing_layers[ck] = cnt
            issues.append(f"Layer '{ck}' has {cnt} triangles inside the track driving envelope")

    for i in qa_issues:
        issues.append(f"[{i['check']}] {i['message']}")

    report = _report(cid, meshes, issues, len_err_pct, track.lap_length_m, track.fia_length_m, track.center[:, 1],
                     float(np.degrees(np.max(np.abs(track.bank_rad)))), asphalt_up_ratio, opening_reports,
                     obstructing_layers, venue_glb, int(np.sum(getattr(track, "open_left", 0))), int(np.sum(getattr(track, "open_right", 0))),
                     qa, qa_issues, qa_warn, qa_err)
    Path(out_path).write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def validate_assets(cid: str, assets_dir: Path | None = None, out_path: Path | None = None) -> dict[str, Any]:
    """Validate an existing asset directory without TrackData (old builds, snapshots, CI)."""
    stem = cid[0].upper() + cid[1:]
    adir = Path(assets_dir) if assets_dir else overrides.ASSETS_DIR / cid
    if assets_dir and not (adir / f"{stem}Road.bin").is_file() and (adir / cid / f"{stem}Road.bin").is_file():
        adir = adir / cid  # an assets root (build_circuit.py --assets-dir convention) instead of the circuit folder
    venue_glb = adir / f"{stem}Venue.glb"
    manifest = json.loads((adir / f"{cid}-track-manifest.json").read_text()) if (adir / f"{cid}-track-manifest.json").is_file() else {}
    meshes = _load_glb_meshes(venue_glb)
    issues: list[str] = []
    qa, qa_issues, qa_warn, qa_err = run_qa(cid, adir)
    road = np.fromfile(adir / f"{stem}Road.bin", "<f4").reshape(-1, 5).astype(np.float64)
    center_y = road[:, 4]
    lap = float(manifest.get("lapLengthMeters") or (qa or {}).get("lap_midline_m") or 0.0)
    fia = float(manifest.get("fiaLengthMeters") or (qa or {}).get("fia_length_m") or 0.0)
    len_err_pct = (lap - fia) / max(1.0, fia) * 100.0 if fia else 0.0
    if qa is None and fia and abs(len_err_pct) > 2.5:
        issues.append(f"Lap length {lap:.1f}m deviates {len_err_pct:+.2f}% from FIA {fia:.1f}m")
    asphalt_up_ratio, opening_reports = _legacy_checks(meshes, _escape_polygons_from_overrides(cid, manifest), issues)
    for i in qa_issues:
        issues.append(f"[{i['check']}] {i['message']}")
    report = _report(cid, meshes, issues, len_err_pct, lap, fia, center_y, float(manifest.get("maxBankingDegrees") or 0.0),
                     asphalt_up_ratio, opening_reports, {}, venue_glb,
                     (qa or {}).get("barrier_openings_left"), (qa or {}).get("barrier_openings_right"),
                     qa, qa_issues, qa_warn, qa_err)
    report["assetsDir"] = str(adir)
    if out_path:
        Path(out_path).write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main(argv: list[str] | None = None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("circuits", nargs="+")
    ap.add_argument("--assets", help="circuit asset dir (single circuit) or assets root holding <cid>/; default unreal/Assets/<cid>")
    ap.add_argument("--out", help="write the report JSON here (single circuit) or into this dir (several)")
    args = ap.parse_args(argv)
    failed = 0
    for cid in args.circuits:
        out = None
        if args.out:
            out = Path(args.out) / f"{cid}-validation.json" if len(args.circuits) > 1 else Path(args.out)
            out.parent.mkdir(parents=True, exist_ok=True)
        rep = validate_assets(cid, Path(args.assets) if args.assets else None, out)
        print(f"[validator] {cid}: {'PASS' if rep['passed'] else 'FAIL'} ({len(rep['issues'])} issues)")
        for i in rep["issues"]:
            print(f"  ! {i}")
        if rep.get("qaError"):
            print(f"  qa error: {rep['qaError']}")
        failed += 0 if rep["passed"] else 1
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
