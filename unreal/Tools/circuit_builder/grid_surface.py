# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=1.26", "shapely>=2.1"]
# ///
"""Conform grid markings after the last geometry edit, including the live Spa survey.

Run on a generated GLB, e.g.
    uv run unreal/Tools/circuit_builder/grid_surface.py FilmMonaco.glb --road MonacoRoad.bin --report grid.json

Each bar is clipped into the exact underlying asphalt triangles. Its paint follows
the local plane with a small depth bias. Store the original horizontal footprints
in GLB extras so surveying a previously conformed venue does not accumulate bias.
"""

from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import struct
from pathlib import Path

import numpy as np
import shapely as sh

GRID = "Permanent_Track_StartGrid"
ASPHALT = "Permanent_Track_Asphalt"
LAMPS = "Temporary_Track_StartLights"
BIAS_M = 0.005
KEY = "stintGrid"


def load_glb(path):
    raw = Path(path).read_bytes()
    magic, version, n, size, kind = struct.unpack_from("<4sIII4s", raw)
    if (magic, version, n, kind) != (b"glTF", 2, len(raw), b"JSON"):
        raise ValueError(f"Unsupported GLB {path}")
    doc = json.loads(raw[20 : 20 + size])
    return doc, memoryview(raw)[28 + size :]


def array(doc, blob, index):
    acc = doc["accessors"][index]
    view = doc["bufferViews"][acc["bufferView"]]
    dtype = {5126: "<f4", 5125: "<u4", 5123: "<u2"}[acc["componentType"]]
    dim = {"SCALAR": 1, "VEC3": 3}[acc["type"]]
    assert "byteStride" not in view
    off = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    return np.frombuffer(blob, dtype=dtype, offset=off, count=acc["count"] * dim).reshape(-1, dim)


def write_glb(doc, blob, path, changed):
    """Repack buffer views so repeated passes don't leave stale or unreferenced copies."""
    updates = {}
    for i, values in changed.items():
        acc = doc["accessors"][i]
        assert acc.get("byteOffset", 0) == 0
        acc["count"] = len(values)
        if acc["type"] == "VEC3":
            acc.update(min=values.min(0).tolist(), max=values.max(0).tolist())
        updates[acc["bufferView"]] = values.tobytes()
    data = bytearray()
    for i, view in enumerate(doc["bufferViews"]):
        start = view.get("byteOffset", 0)
        block = updates.get(i, blob[start : start + view["byteLength"]])
        view.update(byteOffset=len(data), byteLength=len(block))
        data.extend(block)
        data.extend(bytes(-len(data) % 4))
    doc["buffers"][0]["byteLength"] = len(data)
    head = json.dumps(doc, separators=(",", ":")).encode()
    head += b" " * (-len(head) % 4)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("wb") as f:
        f.write(struct.pack("<4sIII4s", b"glTF", 2, 28 + len(head) + len(data), len(head), b"JSON"))
        f.write(head)
        f.write(struct.pack("<I4s", len(data), b"BIN\0"))
        f.write(data)
    tmp.replace(path)


def footprints(doc, blob, source):
    mesh = next(m for m in doc["meshes"] if m["name"] == GRID)
    saved = mesh.get("extras", {}).get(KEY)
    if saved:
        return np.asarray(saved["xz"])
    if source:
        return footprints(*load_glb(source), None)
    # MeshBuf.add_box writes the top face followed by four sides.
    (prim,) = mesh["primitives"]
    points = array(doc, blob, prim["attributes"]["POSITION"])
    faces = array(doc, blob, prim["indices"]).reshape(-1, 10, 3)
    if len(points) != 20 * len(faces) or np.any(faces[:, :2] % 20 >= 4):
        raise ValueError("Expected five-face grid boxes or a source venue with stored grid footprints")
    return points.reshape(-1, 20, 3)[:, :4, ::2].astype(float)


class Surface:
    def __init__(self, layers):
        self.tri = np.concatenate([t for t, fresh in layers])
        self.fresh = np.concatenate([np.full(len(t), fresh) for t, fresh in layers])
        v = self.tri[:, :, ::2]
        self.lo, self.hi = v.min(1), v.max(1)
        self.normal = np.cross(self.tri[:, 1] - self.tri[:, 0], self.tri[:, 2] - self.tri[:, 0])
        self.normal *= np.sign(self.normal[:, 1:2])
        self.normal /= np.maximum(1.0e-14, np.linalg.norm(self.normal, axis=1, keepdims=True))

    def nearby(self, xz):
        return np.flatnonzero(
            (self.hi >= xz.min(0)).all(1) & (self.lo <= xz.max(0)).all(1) & (self.normal[:, 1] > 0.1)
        )

    def height(self, i, xz):
        p, n = self.tri[i, 0], self.normal[i]
        return p[1] - (xz - p[::2]) @ n[::2] / n[1]

    def paint(self, footprint):
        """Intersect in plan, then lift each piece with the parent triangle's plane."""
        ids = self.nearby(footprint)
        bar = sh.Polygon(footprint)
        pieces = sh.intersection(sh.polygons(self.tri[ids, :, ::2]), bar)
        # A resurfacing replaces the underlying material precisely up to its boundary.
        if self.fresh[ids].any():
            replace = sh.union_all(pieces[self.fresh[ids]])
            pieces[~self.fresh[ids]] = sh.difference(pieces[~self.fresh[ids]], replace)
        triangles = []
        for i, piece in zip(ids, pieces):
            if piece.area < 1.0e-8:
                continue
            for face in sh.get_parts(sh.constrained_delaunay_triangles(piece)):
                xz = sh.get_coordinates(face)[:3]
                y = self.height(i, xz) + BIAS_M
                pts = np.column_stack([xz[:, 0], y, xz[:, 1]]).astype("<f4")
                # Test again at export precision. Degenerate slivers can collapse at km scale.
                up = np.cross(pts[1] - pts[0], pts[2] - pts[0])[1]
                if abs(up) > 2.0e-6:
                    triangles.append(pts if up > 0 else pts[::-1])
        if not triangles:
            raise ValueError(f"Grid footprint has no road support at {footprint.mean(0)}")
        tri = np.asarray(triangles)
        # Independent visibility test at centroids, including all overlapping asphalt layers.
        centre = tri.astype(float).mean(1)
        xz = centre[:, ::2]
        heights = np.full(len(centre), -np.inf)
        for i in ids:
            inside = sh.intersects_xy(sh.Polygon(self.tri[i, :, ::2]), *xz.T)
            heights[inside] = np.maximum(heights[inside], self.height(i, xz[inside]))
        delta = centre[:, 1] - heights
        # Rounding can put an extremely thin lower-layer sliver UNDER the
        # fresh asphalt at a seam. Discard only fragments already covered.
        hidden = np.isfinite(delta) & (delta < 0)
        if hidden.any():
            tri, delta = tri[~hidden], delta[~hidden]
        area = sh.area(sh.union_all(sh.polygons(tri[:, :, ::2])))
        return tri, float(area / bar.area), delta[np.isfinite(delta)]


def layout(road, polygons, lamps, markings, origin, gantry=None):
    mid = (road[:, :2] + road[:, 2:4]) / 2
    edge = np.roll(mid, -1, axis=0) - mid
    lengths = np.linalg.norm(edge, axis=1)
    s = np.r_[0, lengths.cumsum()]

    def station(point):
        t = np.clip(((point - mid) * edge).sum(1) / np.maximum(lengths**2, 1.0e-8), 0, 1)
        delta = point - mid - edge * t[:, None]
        j = np.argmin((delta**2).sum(1))
        along = s[j] + t[j] * lengths[j]
        across = road[j, 2:4] - road[j, :2]
        return (
            float(along if along <= s[-1] / 2 else along - s[-1]),
            float(delta[j] @ across / np.linalg.norm(across)),
        )

    centers = polygons.mean(1)
    span = np.linalg.norm(np.roll(polygons, -1, axis=1) - polygons, axis=2).max(1)
    stripes = [station(pt)[0] for pt in centers[span > 5]]
    if not stripes or min(map(abs, stripes)) > 1:
        raise ValueError("Missing timing stripe at station zero")
    shift = float(markings.get("start_offset_m", 0.0))
    start = np.mean([d for d in stripes if abs(d) > 1] or [0.0]) + shift
    # Station zero can mean the painted start or a historic timing origin.
    # Resolve physical positions without moving the replay's coordinate system.
    control = 0.0
    if "control_line" in markings and "control_offset_m" in markings:
        raise ValueError("Choose either control_line or control_offset_m to locate the control stripe")
    if "control_line" in markings:
        lon, lat = markings["control_line"]["ll"]
        control, _ = station(
            np.array(
                [
                    (lon - origin["longitude"]) * origin["lonMetersPerDeg"],
                    (origin["latitude"] - lat) * origin["latMetersPerDeg"],
                ]
            )
        )
    elif "control_offset_m" in markings:
        control = start - markings["control_offset_m"]
    if abs(control) < 0.1:
        control = 0.0  # Already at station zero to the precision of the reference.

    def crossing(d):
        pos = d % s[-1]
        j = int(np.searchsorted(s, pos, side="right") - 1) % len(mid)
        t = (pos - s[j]) / lengths[j]
        return ((1 - t) * road[j, :4] + t * road[(j + 1) % len(mid), :4]).reshape(2, 2)

    # Match both ends of each transverse stripe to the road edges. Shifting
    # only the centre leaves a narrow unpainted wedge on asymmetric straights.
    lines, targets = [], []
    for i, d in zip(np.flatnonzero(span > 5), stripes):
        if abs(d) < 1 and len(stripes) > 1:
            continue
        d += shift
        lengths_m = np.linalg.norm(np.diff(polygons[i], axis=0), axis=1)
        half = lengths_m.min() * 0.5
        lines.append(np.vstack([crossing(d - half), crossing(d + half)[::-1]]))
        targets.append(d)
    start_edge = min(station(point)[0] for line in lines for point in line)
    if min(abs(control - v) for v in targets) > 1.0:
        lines.append(np.vstack([crossing(control - 0.45), crossing(control + 0.45)[::-1]]))
        targets.append(control)
    bars = polygons[span <= 5].copy().reshape(-1, 3, 4, 2)
    # Venue-specific generators can carry an older pole choice. Keep each
    # slot's longitudinal position, including start lines on the previous lap.
    # Reflect across its own local centre instead of one axis for the straight.
    pole = markings.get("pole_side")
    middle = bars[:, 1:].mean((1, 2))
    side = [station(point)[1] for point in middle[:2]]
    if pole and pole != ("left" if side[0] < side[1] else "right"):
        for i, point in enumerate(middle):
            along, _ = station(point)
            left, right = crossing(along)
            across = right - left
            # Translate the whole U to preserve its painted width and heading.
            bars[i] -= 2 * across * ((point - (left + right) / 2) @ across) / (across @ across)

    # first_slot_m locates a box centre. The front bar sits 2.1 m further
    # along, so a legacy centre at the line would put the car beyond it.
    # Leave a metre of visible asphalt between the two near edges. Preserve
    # every larger measured gap and the stagger between successive cars.
    def clearance():
        return start_edge - max(station(point)[0] for point in bars[0, 0])

    for _ in range(3):
        gap = clearance()
        if gap >= 1.0:
            break
        shift_back = 1.02 - gap
        for i, point in enumerate(bars[:, 1:].mean((1, 2))):
            along, _ = station(point)
            old_mid = crossing(along).mean(0)
            new_mid = crossing(along - shift_back).mean(0)
            bars[i] += new_mid - old_mid
    if clearance() < 1.0:
        raise ValueError("Pole crossbar overlaps the stripe clearance")
    paint = np.concatenate([bars.reshape(-1, 4, 2), np.asarray(lines)])
    slots = []
    # Each slot has a crossbar and two full-length side rails.
    for i, (front, left, right) in enumerate(bars.mean(2)):
        middle = (left + right) / 2
        along, across = station(middle)
        slots.append(
            {
                "number": i + 1,
                "s": round(along % s[-1], 3),
                "offsetFromStartM": round(along - start, 3),
                "lateralM": round(across, 3),
                "side": "left" if across < 0 else "right",
                "eastM": round(middle[0], 3),
                "southM": round(middle[1], 3),
                "frontS": round(station(front)[0] % s[-1], 3),
            }
        )
    # Judge stagger relative to the other row. A widening road can move
    # both lanes to one side of the geometric midpoint (Miami, last row).
    for i, slot in enumerate(slots):
        neighbor = slots[i - 1] if i else slots[1]
        slot["side"] = "left" if slot["lateralM"] < neighbor["lateralM"] else "right"
    if any(
        a["side"] == b["side"] or a["offsetFromStartM"] <= b["offsetFromStartM"]
        for a, b in itertools.pairwise(slots)
    ):
        raise ValueError("Grid does not alternate sides or has an out-of-order slot")
    if pole and slots[0]["side"] != pole:
        raise ValueError(f"Grid pole is on the {slots[0]['side']}, expected {pole}")

    def wrapped(d):
        return round(float(d) % s[-1], 3) if abs(d) > 0.01 else 0.0

    result = {
        "timingS": wrapped(control),
        "gridS": round(wrapped(start), 2),
        "controlToStartM": round(float(start - control), 3),
        "polePaintGapM": round(clearance(), 3),
        "poleSide": slots[0]["side"],
        "gridSlots": slots,
        "gridStripesS": [wrapped(x) for x in targets],
    }
    if lamps is not None:
        along, _ = station(lamps[:, ::2].mean(0))
        result["lightsS"] = wrapped(along)
        # On truss gantries the lamp faces sit roughly a metre ahead of the
        # beam. Generic gantries are centred on the lamps even at a wide pit.
        if gantry is not None and (len(gantry) > 60 or np.mean(lamps[:, 1]) - np.mean(gantry[:, 1]) > 20):
            along, _ = station(gantry[:, ::2].mean(0))
        result["gantryS"] = round(wrapped(along), 2)
    return result, paint


def apply_provenance(doc, report):
    for item in doc["sources"]:
        if item["layer"] == "venue_overrides":
            notes = json.loads(item["notes"])
            gantry = notes.setdefault("gantry", {})
            gantry.update(
                start_line_s=report["layout"]["gridS"],
                gantry_s=report["layout"].get("gantryS"),
                lights_s=report["layout"].get("lightsS"),
                timing_s=report["layout"]["timingS"],
            )
            item["notes"] = json.dumps(notes, sort_keys=True)


def apply_manifest(manifest, report, base=None):
    manifest.setdefault("startLine", {}).update(report["layout"])
    if base:
        manifest.update(glbSHA256=hashlib.sha256(base.read_bytes()).hexdigest(), glbBytes=base.stat().st_size)
    for layer in manifest.get("layers", []):
        if layer["name"] == GRID:
            layer.update(vertices=report["vertices"], triangles=report["triangles"])


def conform_grid(path, road, *, out=None, source=None, cid=None, origin=None):
    path = Path(path)
    doc, blob = load_glb(path)
    meshes = {m["name"]: m for m in doc["meshes"]}
    polys = footprints(doc, blob, source)
    grid = meshes[GRID]
    (prim,) = grid["primitives"]
    layers = []
    for name in (ASPHALT, ASPHALT + "_Resurfaced"):
        for group in meshes.get(name, {}).get("primitives", []):
            vertices = array(doc, blob, group["attributes"]["POSITION"])
            indices = array(doc, blob, group["indices"]).reshape(-1, 3)
            layers.append((vertices[indices].astype(float), name != ASPHALT))
    asphalt = Surface(layers)
    lights = meshes.get(LAMPS)
    lamps = array(doc, blob, lights["primitives"][0]["attributes"]["POSITION"]).astype(float) if lights else None
    markings = {}
    if cid:
        if __package__:
            from . import overrides
        else:
            import overrides
        markings = overrides.load(cid, defaults=False).get("markings", {})
        if origin is None and "control_line" in markings:
            manifest = Path(__file__).resolve().parents[2] / "Assets" / cid / (cid + "-track-manifest.json")
            origin = json.loads(manifest.read_text())["origin"]
    structure = meshes.get("Temporary_Track_StartGantry")
    truss = (
        array(doc, blob, structure["primitives"][0]["attributes"]["POSITION"]).astype(float) if structure else None
    )
    resolved, paint = layout(np.asarray(road, float), polys, lamps, markings, origin, truss)
    positions, uv, ranges, coverage, checks = [], [], [], [], []
    count = 0
    for bar in paint:
        tri, fraction, heights = asphalt.paint(bar)
        points = tri.reshape(-1, 3)
        positions.append(points)
        coverage.append(fraction)
        checks.append(heights)
        # Bar-local UVs keep the original projection and avoid texture seams at subdivisions.
        axes = bar[[3, 1]] - bar[0]
        axes /= np.linalg.norm(axes, axis=1, keepdims=True)
        uv.append((points[:, ::2] - bar[0]) @ axes.T * 0.25)
        ranges.append([count, len(tri)])
        count += len(tri)
    coords = np.vstack(positions)
    tri = coords.reshape(-1, 3, 3).astype(float)
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    normals = np.repeat(n / np.linalg.norm(n, axis=1, keepdims=True), 3, axis=0)
    values = {
        "POSITION": coords,
        "NORMAL": normals,
        "TEXCOORD_0": np.vstack(uv),
        "COLOR_0": np.ones((len(coords), 4)),
    }
    updates = {index: values[key].astype("<f4") for key, index in prim["attributes"].items()}
    updates[prim["indices"]] = np.arange(len(coords), dtype="<u4")
    grid.setdefault("extras", {})[KEY] = {"xz": polys.tolist(), "paint": paint.tolist(), "triangleRanges": ranges}
    heights = np.concatenate(checks) * 1000
    report = {
        "layout": resolved,
        "vertices": len(coords),
        "triangles": count,
        "bars": len(paint),
        "minCoverage": round(min(coverage), 6),
        "minClearanceMm": round(float(heights.min()), 3),
        "maxClearanceMm": round(float(heights.max()), 3),
        "submerged": int((heights <= 0).sum()),
        "unsupported": count - len(heights),
    }
    if report["submerged"] or report["unsupported"] or report["minCoverage"] < 0.99:
        raise ValueError(f"Surface check failed for {path}: {dict(report, layout=None)}")
    write_glb(doc, blob, Path(out or path), updates)
    return report


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("glb", type=Path)
    for key in ("out", "source", "manifest", "provenance", "report"):
        p.add_argument("--" + key, type=Path)
    p.add_argument("--road", required=True, type=Path)
    args = p.parse_args()
    road = np.fromfile(args.road, "<f4").reshape(-1, 5)
    cid = args.road.name.removesuffix("Road.bin").lower()
    result = conform_grid(args.glb, road, out=args.out, source=args.source, cid=cid)
    target = args.out or args.glb
    if args.manifest:
        doc = json.loads(args.manifest.read_text())
        apply_manifest(doc, result, target if target.name.endswith("Venue.glb") else None)
        args.manifest.write_text(json.dumps(doc, indent=2) + "\n")
    if args.provenance:
        doc = json.loads(args.provenance.read_text())
        apply_provenance(doc, result)
        args.provenance.write_text(json.dumps(doc, indent=2) + "\n")
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(result, indent=2) + "\n")
    print(target, result["layout"]["gridS"], result["layout"].get("gantryS"), dict(result, layout=None))


if __name__ == "__main__":
    main()
