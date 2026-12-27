"""Prepare Stint's optional local maps without network access.

python3 packages/scene/map/export.py
    Expand the small map extracts. Include georeferenced imagery when available.
python3 packages/scene/map/export.py --calibration
    Record the local survey bounds for the portable venue textures.
uv run --with pyarrow --with shapely --with numpy packages/scene/map/export.py --rebuild
    Recreate the extracts from the local season survey. No private paths are copied.

See atlas/README.md for source IDs, attribution and the coordinate format.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import shutil

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
ATLAS = HERE / "atlas"
SURVEY = ROOT / "telemetry/reports/season-2026/data"
CONTENT = ROOT / "unreal/StintUE5/Content"
MAPS = ROOT / "workers/public/data/maps"


def archive_survey(circuit: str):
    track = json.loads((MAPS.parent / "tracks" / f"{circuit}.json").read_text())
    o = track["origin"]
    origin = dict(latitude=o["lat"], longitude=o["lon"],
                  latMetersPerDeg=o["latMetersPerDeg"], lonMetersPerDeg=o["lonMetersPerDeg"])
    bounds = {fn.__name__: [fn(row[k] for row in track["points"]) for k in "xyz"] for fn in [min, max]}
    return dict(origin=origin, boundsMeters=bounds)


def canonical(circuit: str):
    path = CONTENT / ("SpaSurvey" if circuit == "spafrancorchamps" else "FilmRoads")
    return json.loads((path / f"{circuit}-track-manifest.json").read_text())


def dumps(value) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def calibration(circuit: str):
    """Store stable coordinates and credits without paths into the build cache."""
    folder = ROOT / "build/geospatial" / circuit
    spa = circuit == "spafrancorchamps"
    # fetch-spa.py resamples the SPW ortho into the 2048 survey's UV domain.
    sizes = (2048,) if spa else (4096, 2048)
    picture = next(folder / f"ortho_{size}_v1.jpg" for size in sizes
                   if (folder / f"ortho_{size}_v1.jpg").is_file())
    meta = json.loads(picture.with_suffix(".json").read_text())
    origin = canonical(circuit)["origin"]
    if spa:
        sources = ROOT / "unreal/Tools/circuit_builder/circuits/spafrancorchamps.json"
        spw = next(s for s in json.loads(sources.read_text())["sources"] if s["key"] == "spw-ortho-2024")
        meta.update(source_desc="Service public de Wallonie (SPW) · Orthophotos 2024", license=spw["licence"])
    return dict(latitude=origin["latitude"], longitude=origin["longitude"],
                x0=meta["x_min"], z0=meta["z_min"], x1=meta["x_max"], z1=meta["z_max"],
                source=meta["source_desc"], license=meta["license"])


def imagery(circuit: str, target: Path):
    folder = ROOT / "build/geospatial" / circuit
    for size in (4096, 2048):
        picture = folder / f"ortho_{size}_v1.jpg"
        metadata = picture.with_suffix(".json")
        if not picture.is_file() or not metadata.is_file():
            continue
        meta = json.loads(metadata.read_text())
        # The unmodified file is shared with the venue renderer.
        if not target.exists() or target.stat().st_mtime_ns != picture.stat().st_mtime_ns:
            shutil.copy2(picture, target)
        return dict(x0=meta["x_min"], z0=meta["z_min"], x1=meta["x_max"], z1=meta["z_max"],
                    source=meta["source_desc"], license=meta["license"],
                    sha256=hashlib.sha256(picture.read_bytes()).hexdigest(),
                    bytes=picture.stat().st_size)


def build(circuit: str, survey: dict) -> dict:
    import numpy as np
    import pyarrow.parquet as pq
    import shapely as shape

    origin = survey["origin"]
    coord = np.array([origin["longitude"], origin["latitude"]])
    scale = np.array([origin["lonMetersPerDeg"], -origin["latMetersPerDeg"]])
    layers = dict(parks=[], blocks=[], trees=[], water=[], rivers=[], paths=[], streets=[],
                  avenues=[], rail=[], buildings=[])
    xmin, _, zmin = survey["boundsMeters"]["min"]
    xmax, _, zmax = survey["boundsMeters"]["max"]
    limit = shape.box(xmin-1300, zmin-1300, xmax+1300, zmax+1300)
    clip = shape.transform(limit, lambda p: p/scale + coord)
    sources = set()

    def paths(g):
        if g.geom_type in ("Polygon", "LineString"):
            yield g
        elif hasattr(g, "geoms"):
            for child in g.geoms:
                yield from paths(child)

    def pack(points):
        # Decimeters. Delta coding keeps small courtyards and long roads compact.
        pts = np.rint(np.asarray(points)[:, :2] * 10).astype(np.int32)
        pts[1:] = np.diff(pts, axis=0)
        return pts.ravel().tolist()

    for theme in ("land_use", "land", "water", "segment", "building"):
        file = SURVEY / circuit / (theme + ".parquet")
        columns = ["geometry", "class", "sources"]
        if theme == "building":
            columns += ["height", "num_floors", "is_underground"]
        for row in pq.read_table(file, columns=columns).to_pylist():
            kind = row["class"]
            if theme == "land" and kind not in {"forest", "wood", "scrub", "grassland", "grass", "wetland"}:
                continue
            if theme == "building" and row["is_underground"]:
                continue
            g = shape.from_wkb(row["geometry"])
            if g.is_empty or not g.intersects(clip):
                continue
            # Clip large continental and ocean rings before local projection.
            g = shape.clip_by_rect(g, *clip.bounds)
            g = shape.transform(g, lambda p: (p - coord)*scale)
            if not g.is_valid:
                g = g.buffer(0)
            g = g.simplify(0.8 if theme in {"building", "segment"} else 2)
            for piece in paths(g):
                if piece.geom_type == "LineString":
                    if piece.length < 5:
                        continue
                    if theme == "water":
                        key = "rivers"
                    elif theme != "segment":
                        continue
                    elif kind in {"primary", "secondary", "tertiary", "trunk", "motorway"}:
                        key = "avenues"
                    elif kind in {"standard_gauge", "light_rail", "monorail", "tram"}:
                        key = "rail"
                    elif kind in {"footway", "cycleway", "path", "pedestrian", "steps", "track"}:
                        key = "paths"
                    else:
                        key = "streets"
                    layers[key].append(pack(piece.coords))
                elif piece.area >= (25 if theme == "building" else 160):
                    rings = [pack(piece.exterior.coords)] + [
                        pack(r.coords) for r in piece.interiors if shape.Polygon(r).area >= 60]
                    if theme == "building":
                        h = row["height"] or (row["num_floors"] or 2) * 3.2
                        layers["buildings"].append([round(max(2, min(h, 110))), *rings])
                    elif theme == "water":
                        layers["water"].append(rings)
                    elif theme == "land":
                        layers["trees"].append(rings)
                    elif kind in {"residential", "commercial", "industrial", "retail"}:
                        layers["blocks"].append(rings)
                    elif kind in {"meadow", "park", "garden", "grass", "green", "fairway", "pitch", "playground"}:
                        layers["parks"].append(rings)
                    else:
                        continue
                else:
                    continue
                for item in row["sources"] or []:
                    sources.add((item["dataset"], item["license"]))
    return dict(version=1, id=circuit, origin=origin, sources=sorted(sources), **layers)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rebuild", action="store_true")
    parser.add_argument("--calibration", action="store_true")
    parser.add_argument("--target", type=Path, default=MAPS)
    parser.add_argument("--vectors-only", action="store_true")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--all-40", action="store_true")
    modes.add_argument("--archive", action="store_true")
    args = parser.parse_args()
    args.target.mkdir(parents=True, exist_ok=True)
    ids = sorted(p.name.split("-")[0] for p in CONTENT.glob("*/[a-z]*-track-manifest.json")
                 if p.parent.name in {"FilmRoads", "SpaSurvey"})
    if len(ids) != 23 or len(set(ids)) != 23:
        raise RuntimeError("Expected the 23 canonical venue IDs")
    if args.calibration:
        table = {cid: calibration(cid) for cid in ids}
        (ATLAS / "imagery.json").write_text(json.dumps(table, ensure_ascii=False, indent=2) + "\n")
        print(f"Maps · {len(table)} aerial calibrations")
        return
    archives = []
    if args.archive or args.all_40:
        catalog = json.loads((ROOT / "packages/replay-core/catalog.generated.json").read_text())
        archives = [c["id"] for c in catalog["circuits"] if not c["round"]]
        if len(archives) != 17:
            raise RuntimeError("Expected 17 archive circuits")
        ids = archives if args.archive else ids + archives
    photos = 0
    for cid in ids:
        survey = archive_survey(cid) if cid in archives else canonical(cid)
        src = ATLAS / f"{cid}.json.gz"
        if args.rebuild:
            if cid in archives and not (SURVEY / cid).is_dir():
                raise RuntimeError("To rebuild archive extracts run uv run packages/scene/map/archive.py --force")
            doc = build(cid, survey)
            ATLAS.mkdir(parents=True, exist_ok=True)
            src.write_bytes(gzip.compress(dumps(doc), compresslevel=9, mtime=0))
        doc = json.loads(gzip.decompress(src.read_bytes()))
        if doc["origin"] != survey["origin"] or doc["id"] != cid or doc["version"] != 1:
            raise RuntimeError(f"Map for {cid} needs rebuilding against its survey")
        if not args.vectors_only:
            if cid in archives:
                picture = ATLAS / f"{cid}.jpg"
                aerial = json.loads(picture.with_suffix(".json").read_text())
                if hashlib.sha256(picture.read_bytes()).hexdigest() != aerial["sha256"]:
                    raise RuntimeError(f"Damaged Copernicus underlay for {cid}")
                shutil.copy2(picture, args.target / f"{cid}.jpg")
            else:
                aerial = imagery(cid, args.target / f"{cid}.jpg")
            if aerial:
                photos += 1
                doc["ortho"] = aerial
        target = args.target / f"{cid}.json"
        payload = dumps(doc)
        if not target.exists() or target.read_bytes() != payload:
            target.write_bytes(payload)
    print(f"Maps · {len(ids)} circuit extracts, {photos} aerial underlays")


if __name__ == "__main__":
    main()
