# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy", "scipy"]
# ///
"""Validate the staged ground data and tree clearance independently of the baker.

    uv run unreal/StintUE5/Scripts/check-ground.py                      canonical outputs, all circuits
    uv run unreal/StintUE5/Scripts/check-ground.py --only monaco spa..   a subset
    uv run unreal/StintUE5/Scripts/check-ground.py --scratch DIR --only monza
        reads DIR/StintLand/<Stem>.bin and DIR/Ground.glb (bake-ground.py --scratch DIR)
    uv run unreal/StintUE5/Scripts/check-ground.py --staged             also the Mac packaging manifest

Checks per circuit: instance batches are well formed; trees stay 30 m from the road centre and
22 m from the pit lane (Pit.bin: 4 float32 per sample); no tuft lies on the asphalt, within
TUFT_CLEARANCE of it, or on the pit lane; Ground.glb has Shoulder_/Land_ meshes, the land stays
below the asphalt, and every shoulder outer-edge gap above SKIRT_GAP is covered by a skirt. The
outer-edge gap (p50/p95/max) is reported; --gap-limits P95 MAX turns it into an assertion.
"""

import argparse
import json
from pathlib import Path
import struct
import sys

import numpy as np
from scipy.spatial import cKDTree

game = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(game.parent / "Tools"))
from circuit_builder.underpass import supported_height

assets = game.parent / "Assets"
root = game.parents[1]
prototype_names = {kind + depth for kind in ("Spruce", "Fir", "Broadleaf") for depth in ("Near", "Far")}
prototype_names.update(("Tuft", "Post"))
TUFT_CLEARANCE = 0.30
SKIRT_GAP = 0.05
ROAD_CLEARANCE = 0.10
BANDS = 6
LEGACY_PAVED = ("Monaco", "Miami", "Baku", "Lasvegas", "Singapore")


def batches(path):
    raw = path.read_bytes()
    assert raw[:4] == b"SL01", path
    offset = 4
    groups = {}
    while offset < len(raw):
        name, size = struct.unpack_from("<16sI", raw, offset)
        key = name.rstrip(b"\0").decode("ascii")
        assert key in prototype_names and key not in groups and 0 < size < 100000, (path, key, size)
        groups[key] = np.frombuffer(raw, "<f4", size * 8, offset + 20).reshape(size, 8)
        offset += 20 + size * 32
    assert offset == len(raw), path
    return groups


def read_glb(path, names):
    """{name: (positions, indices, uv)} for the first primitive of each wanted mesh."""
    out = {}
    with path.open("rb") as f:
        size = struct.unpack_from("<I", f.read(20), 12)[0]
        doc = json.loads(f.read(size))
        start = f.tell() + 8

        def data(i):
            a = doc["accessors"][i]
            v = doc["bufferViews"][a["bufferView"]]
            dt = {5126: "<f4", 5125: "<u4", 5123: "<u2", 5121: "<u1"}[a["componentType"]]
            width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
            f.seek(start + v.get("byteOffset", 0) + a.get("byteOffset", 0))
            return np.fromfile(f, dt, a["count"] * width).reshape(a["count"], width)

        for mesh in doc["meshes"]:
            if mesh["name"] in names:
                p = mesh["primitives"][0]
                out[mesh["name"]] = (
                    data(p["attributes"]["POSITION"]).astype(float),
                    data(p["indices"]).ravel().astype(np.int64) if "indices" in p else None,
                    data(p["attributes"]["TEXCOORD_0"]).astype(float) if "TEXCOORD_0" in p["attributes"] else None,
                )
    return out


def strip_distance(points, rows, closed, reach=1.0):
    """Distance from xz points to a quad strip (stations, 2 edges, xz); 0 inside."""
    out = np.full(len(points), np.inf)
    if not len(points) or len(rows) < 2:
        return out
    a, b = rows[:, 0], rows[:, 1]
    a1, b1 = (np.roll(a, -1, axis=0), np.roll(b, -1, axis=0)) if closed else (a[1:], b[1:])
    a0, b0 = (a, b) if closed else (a[:-1], b[:-1])
    quads = np.stack((a0, a1, b1, b0), axis=1)
    mid = quads.mean(1)
    radius = np.linalg.norm(quads - mid[:, None], axis=2).max()
    pairs = cKDTree(mid).query_ball_point(points, radius + reach)
    pi = np.repeat(np.arange(len(points)), [len(p) for p in pairs])
    if not len(pi):
        return out
    qi = np.concatenate([np.asarray(p, int) for p in pairs])
    p = points[pi]
    best = np.full(len(pi), np.inf)
    for t in ((0, 1, 2), (0, 2, 3)):
        v0, v1, v2 = (quads[qi, k] for k in t)
        e0, e1, e2 = v1 - v0, v2 - v0, p - v0
        d00, d01, d11 = (e0 * e0).sum(1), (e0 * e1).sum(1), (e1 * e1).sum(1)
        denom = d00 * d11 - d01 * d01
        ok = np.abs(denom) > 1e-12
        safe = np.where(ok, denom, 1.0)
        s = (d11 * (e2 * e0).sum(1) - d01 * (e2 * e1).sum(1)) / safe
        r = (d00 * (e2 * e1).sum(1) - d01 * (e2 * e0).sum(1)) / safe
        best[ok & (s >= 0) & (r >= 0) & (s + r <= 1)] = 0.0
        for x0, x1 in ((v0, v1), (v1, v2), (v2, v0)):
            seg = x1 - x0
            k = np.clip(((p - x0) * seg).sum(1) / np.maximum((seg * seg).sum(1), 1e-12), 0, 1)
            best = np.minimum(best, np.linalg.norm(p - (x0 + seg * k[:, None]), axis=1))
    np.minimum.at(out, pi, best)
    return out


def land_height(grid, tri, xz):
    """Height of environment.py's regular land grid (vertex j * n + i) with its exact triangle split."""
    n = int(round(np.sqrt(len(grid))))
    assert n * n == len(grid)
    lo = grid[0, [0, 2]]
    uv = (xz - lo) * (n - 1) / (grid[-1, [0, 2]] - lo)
    ij = np.clip(np.floor(uv).astype(int), 0, n - 2)
    u, v = (uv - ij).T
    k = ij[:, 1] * n + ij[:, 0]
    quad = np.zeros(len(grid), bool)
    quad[tri.reshape(-1, 3).min(1)] = True
    ok = (uv >= 0).all(1) & (uv <= n - 1).all(1) & quad[k]
    a = np.column_stack((k, k + np.where(u > v, 1, n), k + n + 1))
    w = np.column_stack((1 - np.maximum(u, v), abs(u - v), np.minimum(u, v)))
    return np.where(ok, (grid[a, 1] * w).sum(1), np.nan)


def paved(cid):
    try:
        sys.path.insert(0, str(root / "unreal/Tools"))
        from circuit_builder import overrides

        return overrides.load(cid).get("aprons", {}).get("surface") == "paved"
    except Exception:
        return cid.capitalize() in LEGACY_PAVED


def deck_stations(folder, cid, n):
    """Stations carried on a deck (manifest deckSpans [i0, i1], W1-TRACK): no ground under the shoulder there."""
    mask = np.zeros(n, bool)
    try:
        m = json.loads((folder / (cid + "-track-manifest.json")).read_text())
    except (OSError, ValueError):
        return mask
    for d in m.get("deckSpans") or []:
        st = d.get("stations") if isinstance(d, dict) else None
        if isinstance(st, list) and len(st) == 2 and all(isinstance(v, int) for v in st):
            i0, i1 = st[0] % n, st[1] % n
            mask[np.arange(i0, i1 + 1) if i0 <= i1 else np.r_[np.arange(i0, n), np.arange(0, i1 + 1)]] = True
    return mask


def validate_ground(stem, road, ground, venue, limits, decks=None):
    """Shoulder/land fit in Ground.glb. Returns (p50, p95, max) of the outer-edge gap (deck stations excluded)."""
    meshes = ground.get(stem)
    assert meshes and "Land_" + stem in meshes and "Shoulder_" + stem in meshes, ("Ground.glb", stem)
    land, tri, _ = meshes["Land_" + stem]
    shoulder, _, uv = meshes["Shoulder_" + stem]
    n = len(road)
    assert len(shoulder) >= 2 * n * BANDS, (stem, "shoulder layout", len(shoulder))
    top = shoulder[: 2 * n * BANDS].reshape(2, n, BANDS, 3)
    # Land stays below the asphalt (11 points across every station, both edges at the asphalt).
    asphalt = venue.get("Permanent_Track_Aprons")
    if asphalt is not None and len(asphalt[0]) == 2 * (n + 1) * 2:
        rib = asphalt[0].reshape(2, n + 1, 2, 3)[:, :n]
        left, right = rib[0, :, 1].copy(), rib[1, :, 0].copy()
        left[:, 1] += 0.02
        right[:, 1] += 0.02
        across = np.linspace(0, 1, 11)[None, :, None]
        probe = (left[:, None] * (1 - across) + right[:, None] * across).reshape(-1, 3)
        clear = probe[:, 1] - land_height(land, tri, probe[:, [0, 2]])
        clear = clear[np.isfinite(clear)]
        assert clear.min(initial=1) >= ROAD_CLEARANCE - 0.005, (stem, "land above asphalt", clear.min())
    # Outer-edge gap and skirt coverage.
    edge = top[:, :, -1].reshape(-1, 3)
    terrain = land_height(land, tri, edge[:, [0, 2]])
    roof = venue.get("Permanent_" + stem + "_PitTunnel_Box")
    gap = edge[:, 1] - supported_height(edge, terrain, roof)
    known = np.isfinite(gap)
    if decks is not None and decks.any():
        known &= ~np.tile(decks, 2)  # (side, station) order
    covered = np.zeros(len(edge), bool)
    skirt = shoulder[2 * n * BANDS :]
    if len(skirt):
        tops, bottoms = skirt[0::2], skirt[1::2]
        d, j = cKDTree(tops[:, [0, 2]]).query(edge[:, [0, 2]])
        bottom = bottoms[j, 1]
        covered = (d < 1e-3) & (np.abs(tops[j, 1] - edge[:, 1]) < 1e-3) & (bottom <= edge[:, 1] - np.nan_to_num(gap, nan=0) + 0.005)
    open_gap = known & (gap > SKIRT_GAP + 0.005) & ~covered
    assert not open_gap.any(), (stem, "uncovered shoulder gaps", int(open_gap.sum()), float(gap[open_gap].max()))
    g = gap[known]
    stats = (float(np.percentile(g, 50)), float(np.percentile(g, 95)), float(g.max()))
    if limits:
        assert stats[1] <= limits[0] and stats[2] <= limits[1], (stem, "shoulder gap", stats)
    return stats


def validate(stem, staged, land_dir, folder_root, ground, limits):
    cid = stem.lower()
    folder = folder_root / cid
    source = land_dir / (stem + ".bin")
    if staged:
        assert "StintUE5/Content/StintLand/" + source.name in staged, source.name
    transform = batches(source)
    road = np.fromfile(folder / (stem + "Road.bin"), "<f4").reshape(-1, 5).astype(float)
    pit_path = folder / (stem + "Pit.bin")
    assert pit_path.stat().st_size % 16 == 0, (pit_path, pit_path.stat().st_size)
    # x, y, z, pitStartStation per sample.
    pits = np.fromfile(pit_path, "<f4").reshape(-1, 4).astype(float)
    assert len(pits) * 16 == pit_path.stat().st_size
    center = cKDTree((road[:, :2] + road[:, 2:4]) * 0.5)
    lane = cKDTree(pits[:, [0, 2]])
    forest = 0
    for key, rows in transform.items():
        assert np.isfinite(rows).all() and (rows[:, 4:7] > 0).all(), (stem, key)
        if key not in ("Tuft", "Post"):
            positions = rows[:, [0, 2]].astype(float)
            assert np.min(center.query(positions)[0]) >= 29.99, stem
            assert np.min(lane.query(positions)[0]) >= 21.99, stem
            forest += len(rows)
    venue = read_glb(folder / (stem + "Venue.glb"), {"Permanent_Track_PitLane", "Permanent_Track_Aprons", "Permanent_" + stem + "_PitTunnel_Box"})
    tufts = transform.get("Tuft")
    if tufts is not None:
        xz = tufts[:, [0, 2]].astype(float)
        edges = np.stack((road[:, [0, 1]], road[:, [2, 3]]), axis=1)
        clear = strip_distance(xz, edges, True)
        inside = clear < TUFT_CLEARANCE
        assert not inside.any(), (stem, "tufts within road + %.1f m" % TUFT_CLEARANCE, int(inside.sum()), float(clear.min()))
        if "Permanent_Track_PitLane" in venue and len(venue["Permanent_Track_PitLane"][0]) >= 4:
            pit_rows = venue["Permanent_Track_PitLane"][0].reshape(-1, 2, 3)[:, :, [0, 2]]
            on_pit = strip_distance(xz, pit_rows, False) <= 0.0
            assert not on_pit.any(), (stem, "tufts on the pit lane", int(on_pit.sum()))
    if stem in ("Spafrancorchamps", "Monza"):
        assert forest > 1000 and len(transform["Tuft"]) > 1000, stem
    if paved(cid):
        assert "Tuft" not in transform, stem
    gap = validate_ground(stem, road, ground, venue, limits, deck_stations(folder, cid, len(road))) if ground is not None else None
    return forest, len(transform.get("Tuft", [])), gap


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--staged", action="store_true", help="Also check the Mac packaging manifest")
    parser.add_argument("--only", nargs="+", metavar="CID", help="Check only these circuits")
    parser.add_argument("--scratch", type=Path, metavar="DIR", help="Read DIR/StintLand and DIR/Ground.glb")
    parser.add_argument("--assets", type=Path, default=assets, metavar="DIR", help="Read DIR/<cid>/ (default unreal/Assets)")
    parser.add_argument("--no-ground", action="store_true", help="Skip the Ground.glb checks")
    parser.add_argument("--gap-limits", nargs=2, type=float, metavar=("P95", "MAX"), help="Assert the outer-edge gap")
    args = parser.parse_args()
    inventory = None
    if args.staged:
        manifest = game / "Saved/StagedBuilds/Mac/Manifest_UFSFiles_Mac.txt"
        inventory = {line.partition("\t")[0] for line in manifest.read_text().splitlines()}
        assert inventory
    art = args.scratch.resolve() if args.scratch else root / "build/cinema/art"
    land_dir = art / "StintLand" if args.scratch else game / "Content/StintLand"
    profiles = json.loads((root / "build/cinema/art/profiles.json").read_text())
    stems = [p["stem"] for p in profiles]
    if args.only:
        wanted = {c.lower() for c in args.only}
        unknown = wanted - {s.lower() for s in stems}
        assert not unknown, ("unknown circuits", sorted(unknown))
        stems = [s for s in stems if s.lower() in wanted]
    ground = None
    if not args.no_ground:
        names = {prefix + s for s in stems for prefix in ("Land_", "Shoulder_")}
        meshes = read_glb(art / "Ground.glb", names)
        ground = {s: {k: v for k, v in meshes.items() if k.endswith("_" + s)} for s in stems}
    results = []
    for stem in stems:
        forest, tufts, gap = validate(stem, inventory, land_dir, args.assets.resolve(), ground, args.gap_limits)
        results.append((forest, tufts))
        if gap is not None:
            print(f"{stem}: {forest} trees, {tufts} tufts, shoulder gap p50 {gap[0]:.3f} p95 {gap[1]:.3f} max {gap[2]:.3f} m")
    print(
        f"Validated {len(results)} circuits, {sum(r[0] for r in results)} tree instances and {sum(r[1] for r in results)} turf clusters"
    )
