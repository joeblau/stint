# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=1.26", "scipy>=1.12", "shapely>=2.0"]
# ///
"""Read back the rendered grid independent of the paint builder.

    uv run unreal/Tools/circuit_builder/qa/qa_grid.py --out build/grid-film
    uv run unreal/Tools/circuit_builder/qa/qa_grid.py --base --out build/grid-base monaco

Tests actual GLB triangles against the road with the same 2,048 samples per bar
as the initial audit, and checks for holes even if a missing bar has no vertices.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import struct
import sys
from pathlib import Path

import numpy as np
import shapely as sh

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from circuit_builder import overrides
from circuit_builder.qa.qa_geometry import TriSampler, merged, read_glb, resolve_inputs

GRID = "Permanent_Track_StartGrid"
ASPHALT = "Permanent_Track_Asphalt"
LAMPS = "Temporary_Track_StartLights"
GANTRY = "Temporary_Track_StartGantry"
WHITE_LINES = "Permanent_Track_WhiteLines"


def sample_faces(quad):
    # Keep samples well inside edges. Include every stripe even on dual-line starts.
    u, v = (np.mgrid[0:32, 0:32].reshape(2, -1) + 0.5) / 32
    # Uniform area parametrisation. Reflected square grids land an entire
    # row on a bar's outer edge, where float32 rounding can misclassify it.
    u, v = np.sqrt(u) * (1 - v), np.sqrt(u) * v
    faces = quad[:, [[0, 1, 2], [0, 2, 3]]]
    weights = np.stack([1 - u - v, u, v], axis=1)
    return np.einsum("si,nkij->nksj", weights, faces).reshape(len(quad), -1, 2)


def paint_occlusion(meshes, query, paint_y, short):
    """Find near-ground layers that conceal paint even when its own asphalt is lower."""
    xz = query.reshape(-1, 2)
    low, high = xz.min(0), xz.max(0)
    hidden = np.zeros_like(paint_y, dtype=bool)
    details = {}
    for name, prims in meshes.items():
        if name in (GRID, ASPHALT, ASPHALT + "_Resurfaced", LAMPS, GANTRY):
            continue
        vertices, indices = merged(prims)
        tri = vertices[indices]
        nearby = (
            (tri[:, :, ::2].max(1) >= low).all(1)
            & (tri[:, :, ::2].min(1) <= high).all(1)
            & (tri[:, :, 1].max(1) >= np.nanmin(paint_y))
            & (tri[:, :, 1].min(1) <= np.nanmax(paint_y) + 1)
        )
        if not nearby.any():
            continue
        ray = TriSampler(vertices, indices[nearby], cell=2)
        delta = ray.sample(*xz.T) - paint_y.ravel()
        # An elevated road can pass over the same surface. Check the closer
        # layer there and disregard structures more than a metre overhead.
        above = delta >= 1.0
        if above.any():
            ref = paint_y.ravel()[above]
            delta[above] = ray.sample(*xz[above].T, ref_y=ref, mode="closest") - ref
        delta = delta.reshape(paint_y.shape)
        hit = (delta > 1.0e-4) & (delta < 1.0)
        if name == WHITE_LINES:
            # Transverse stripes are intended to meet both white borders.
            hit[~short] = False
        if hit.any():
            hidden |= hit
            details[name] = {
                "samples": int(hit.sum()),
                "maxMm": round(float(delta[hit].max() * 1000), 3),
                "barIndices": np.flatnonzero(hit.any(1)).tolist(),
            }
    return hidden, details


def measure(inp, reference=None):
    glb = inp.venue[0]
    with glb.open("rb") as f:
        header = struct.unpack("<4sIII4s", f.read(20))
        doc = json.loads(f.read(header[3]))
    info = next(m for m in doc["meshes"] if m["name"] == GRID)["extras"]["stintGrid"]
    shapes = np.asarray(info["paint"])
    ranges = np.array(info["triangleRanges"], dtype=int)
    meshes = read_glb(
        glb,
        want=lambda k: (
            k in (LAMPS, GANTRY)
            or k.startswith(("Permanent_Track", "Permanent_Runoff_", "Permanent_Terrain_", "Shoulder_", "Land_"))
        ),
    )
    top, faces = merged(meshes[GRID])
    assert np.array_equal(ranges[:, 0], np.r_[0, np.cumsum(ranges[:-1, 1])])
    assert len(shapes) == len(ranges) and ranges[:, 1].sum() == len(faces)
    road = TriSampler(*merged(meshes[ASPHALT] + meshes.get(ASPHALT + "_Resurfaced", [])))
    query = sample_faces(shapes)
    ground = road.sample(*query.reshape(-1, 2).T).reshape(query.shape[:2])
    # Check each bar separately, so overlapping paint cannot hide a missing part.
    y = np.full_like(ground, np.nan)
    coverage = []
    emitted = []
    for j, (begin, count) in enumerate(ranges):
        indices = faces[begin : begin + count]
        y[j] = TriSampler(top, indices, cell=2).sample(*query[j].T)
        intended = sh.Polygon(shapes[j])
        mesh = sh.union_all(sh.polygons(top[indices][:, :, ::2]))
        emitted.append(mesh)
        coverage.append(float(mesh.intersection(intended).area / intended.area))
    missed = np.isnan(y) & np.isfinite(ground)
    depth = (y - ground) * 1000
    submerged = depth < -1
    bar_depth = submerged.mean(1)
    length = np.linalg.norm(np.diff(shapes, axis=1), axis=2).max(1)
    short = length < 5
    occluded, layers = paint_occlusion(meshes, query, y, short)
    slots = bar_depth[short].reshape(-1, 3)
    expected = json.loads(inp.manifest.read_text())["startLine"]
    # Recover road-relative stations by projection onto the exported Road.bin.
    r = np.fromfile(inp.road, "<f4").reshape(-1, 5).astype(float)
    mid = (r[:, :2] + r[:, 2:4]) * 0.5
    seg = np.roll(mid, -1, axis=0) - mid
    ds = np.linalg.norm(seg, axis=1)
    s = np.r_[0.0, np.cumsum(ds)]
    lap = float(s[-1])

    def locate(xz):
        t = np.clip(((xz - mid) * seg).sum(1) / np.maximum(1.0e-8, ds**2), 0, 1)
        delta = xz - mid - t[:, None] * seg
        i = np.argmin(np.linalg.norm(delta, axis=1))
        across = r[i, 2:4] - r[i, :2]
        return s[i] + t[i] * ds[i], delta[i] @ across / np.linalg.norm(across)

    def distance(a, b):
        return np.abs((a - b + lap / 2) % lap - lap / 2)

    rail_centres = shapes[short].reshape(-1, 3, 4, 2)[:, 1:].mean((1, 2))
    stripe_s = np.array([locate(p.mean(0))[0] for p in shapes[~short]])
    slot_s, lateral = np.array([locate(p) for p in rail_centres]).T
    side = "left" if lateral[0] < lateral[1] else "right"
    stagger = np.diff(lateral)
    cfg = overrides.load(inp.cid, defaults=False).get("markings", {})
    ref_side = (reference or {}).get("fia_side") or cfg.get("pole_side")
    ref_offset = (reference or {}).get("fia_offset_m")
    ref_offset = float(ref_offset) if ref_offset else None
    expected_s = np.array([a["s"] for a in expected["gridSlots"]])
    start = distance(stripe_s, expected["gridS"]) < 1.0
    pole_ink = sh.union_all(np.asarray(emitted)[short][:3])
    start_ink = sh.union_all(np.asarray(emitted)[~short][start])
    paint_gap = pole_ink.distance(start_ink) if start.any() else 0.0
    # The paired stripes are centred on the painted start. Unwrap around
    # the control position to keep crossings of the lap origin continuous.
    timing = stripe_s[distance(stripe_s, expected["timingS"]).argmin()]
    separations = (stripe_s[start] - timing + lap / 2) % lap - lap / 2
    measured = float(separations.mean()) if len(separations) else None
    offset_error = abs(measured - ref_offset) if ref_offset is not None and measured is not None else None
    control_error = float(distance(stripe_s, expected["timingS"]).min())
    start_error = float(distance(stripe_s, expected["gridS"]).min())
    slot_error = float(distance(slot_s, expected_s).max()) if len(slot_s) == len(expected_s) else lap
    lamp_s, _ = locate(merged(meshes[LAMPS])[0][:, ::2].mean(0))
    lamp_error = float(distance(lamp_s, expected["lightsS"]))
    gantry_s, _ = locate(merged(meshes[GANTRY])[0][:, ::2].mean(0))
    gantry_error = float(distance(gantry_s, expected["gantryS"]))
    span = -np.diff(slot_s) % lap
    pitch = cfg.get("grid_pitch_m", 8.0)
    offset = cfg.get("control_offset_m")
    if offset is not None:
        control_error = max(control_error, float(distance(stripe_s, expected["gridS"] - offset).min()))
    tests = {
        "gridCount": len(slots) == 22 and len(expected_s) == 22,
        "spacing": np.all(np.abs(span - pitch) < 0.6),
        "stagger": np.all(stagger[1:] * stagger[:-1] < 0),
        "poleSide": side == expected["poleSide"] and (not ref_side or side == ref_side),
        "poleClear": paint_gap >= 1.0,
        "coverage": min(coverage) >= 0.99 and not missed.any(),
        "supported": np.isfinite(ground).all(),
        "noBurial": not submerged.any(),
        "noOcclusion": not occluded.any(),
        "surface": bool(np.nanmin(depth) >= 1 and np.nanmax(depth) <= 10),
        "start": start_error < 0.5,
        "timing": control_error < 0.5,
        "referenceOffset": offset_error is None or offset_error < 1.0,
        "slots": slot_error < 0.1,
        "lamps": lamp_error < 0.25,
        "gantry": gantry_error < 0.25,
    }
    return {
        "track": inp.cid,
        "file": glb.name,
        "sha256": hashlib.sha256(glb.read_bytes()).hexdigest(),
        "layout": expected,
        "vertices": len(top),
        "triangles": len(faces),
        "bars": len(shapes),
        "poleSide": side,
        "polePaintGapM": round(paint_gap, 3),
        "referenceSide": ref_side,
        "reference": (reference or {}).get("source"),
        "competitionVisa": (reference or {}).get("visa_url"),
        "officialOffsetM": ref_offset,
        "physicalSeparationM": round(measured, 3) if measured is not None else None,
        "offsetErrorM": round(offset_error, 3) if offset_error is not None else None,
        "spacingRangeM": [round(float(span.min()), 3), round(float(span.max()), 3)],
        "minCoverage": round(min(coverage), 6),
        "minClearanceMm": round(float(np.nanmin(depth)), 4),
        "maxClearanceMm": round(float(np.nanmax(depth)), 4),
        "samples": int(y.size),
        "submerged": int(submerged.sum()),
        "occluded": int(occluded.sum()),
        "occlusionLayers": layers,
        "occludedSlots": int(occluded[short].reshape(-1, 3 * y.shape[1]).any(1).sum()),
        "unsupported": int(np.isnan(ground).sum()),
        "uncovered": int(missed.sum()),
        "affectedSlots": int((slots.max(1) > 0.25).sum()),
        "barsBuriedPct": round(float(slots.mean()) * 100, 3),
        "startBuriedPct": round(float(bar_depth[~short][start].mean()) * 100, 3) if start.any() else None,
        "startErrorM": round(start_error, 3),
        "controlErrorM": round(control_error, 3),
        "maxSlotErrorM": round(slot_error, 3),
        "lampErrorM": round(lamp_error, 3),
        "gantryErrorM": round(gantry_error, 3),
        "tests": {k: bool(v) for k, v in tests.items()},
        "passed": all(tests.values()),
    }


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("circuits", nargs="*")
    p.add_argument("--base", action="store_true")
    p.add_argument("--stage", type=Path)
    p.add_argument(
        "--reference", type=Path, help="CSV with track, fia_side, source and optional fia_offset_m, visa_url"
    )
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    references = {}
    if args.reference:
        with args.reference.open() as f:
            references = {r["track"]: r for r in csv.DictReader(f)}
    failed = []
    for cid in args.circuits or overrides.CIRCUIT_IDS:
        inp = resolve_inputs(
            cid,
            assets=args.stage if args.base else None,
            film=None if args.base else str(args.stage or "canonical"),
        )
        report = measure(inp, references.get(cid))
        (args.out / (cid + ".json")).write_text(json.dumps(report, indent=2) + "\n")
        bad = [k for k, v in report["tests"].items() if not v]
        print(
            cid,
            "FAIL" if bad else "PASS",
            report["minCoverage"],
            report["minClearanceMm"],
            report["maxClearanceMm"],
            report["uncovered"],
            report["unsupported"],
            *bad,
            flush=True,
        )
        if bad:
            failed.append(cid)
    if failed:
        raise SystemExit(f"Grid inspection failed for {', '.join(failed)}")


if __name__ == "__main__":
    main()
