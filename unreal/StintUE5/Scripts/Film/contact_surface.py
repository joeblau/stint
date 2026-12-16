# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy"]
# ///
"""Export the very same triangles sent to the renderer, after film elevation and surfacing.

Stint reads this narrow binary alongside the corresponding survey at run time.
Each GLB comes from miami_glb.GLB with world-space metre vertices and no transforms.
"""
from __future__ import annotations

import argparse
from pathlib import Path
import struct

import numpy as np

from geometry import read_glb

LAYERS = {
    "Permanent_Track_Asphalt": 0,
    "Permanent_Track_Asphalt_Resurfaced": 1,
    "Permanent_Track_PitLane": 2,
}
RECORD = np.dtype([("triangle", "<f4", (3, 3)), ("layer", "<u4")])
HEADER = struct.Struct("<4sIII")


def triangles(path: Path, stem: str) -> np.ndarray:
    batches = []
    for name, groups in read_glb(path, stem):
        layer = 3 if name.startswith("Permanent_Track_Kerbs_") else LAYERS.get(name)
        if layer is None:
            continue
        for indices, attributes in groups:
            faces = attributes["POSITION"][indices]
            if not np.isfinite(faces).all():
                raise ValueError(f"Non-finite {name} vertices in {path}")
            a, b, c = faces.astype(np.float64).transpose(1, 0, 2)
            normal = np.cross(b - a, c - a)
            # The asphalt and pit ribbons are one-sided surfaces. Some kerbs
            # have skirts, so reject their side walls and any downward caps.
            dy = normal[:, 1]
            keep = np.abs(dy) > 1.e-8
            if layer == 3:
                keep &= dy > 0.4 * np.linalg.norm(normal, axis=1)
            batch = np.empty(int(keep.sum()), dtype=RECORD)
            batch["triangle"] = faces[keep]
            batch["layer"] = layer
            batches.append(batch)
    if not batches:
        raise ValueError(f"No road geometry found in {path}")
    result = np.concatenate(batches)
    if not np.any(result["layer"] == 0):
        raise ValueError(f"No usable asphalt in {path}")
    if not np.any(result["layer"] == 2):
        raise ValueError(f"No usable pit lane in {path}")
    return result


def export_contact(source: Path, survey_dir: Path, stem: str, *, check: bool = False) -> None:
    data = triangles(source, stem)
    target = survey_dir / f"{stem}Contact.bin"
    payload = HEADER.pack(b"STRD", 1, len(data), 0) + data.tobytes()
    if check:
        if target.read_bytes() != payload:
            raise ValueError(f"Stale contact surface for {stem} in {target}")
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        scratch = target.with_suffix(".bin.tmp")
        scratch.write_bytes(payload)
        scratch.replace(target)
    counts = np.bincount(data["layer"].astype(int), minlength=4)
    print(f"Contact {stem} · asphalt, resurfacing, pit, kerb triangles {counts.tolist()}")


if __name__ == "__main__":
    from signal_lenses import export_signals
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("circuits", nargs="*")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--content", type=Path, help="Staged or local Content directory")
    args = parser.parse_args()
    game = Path(__file__).resolve().parents[2]
    build = game.parents[1] / "build"
    content = args.content or game / "Content"
    sets = build / "season-film/sets"
    names = args.circuits or [p.name[4:-4].lower() for p in sorted(sets.glob("Film*.glb"))] + ["spafrancorchamps"]
    for cid in names:
        spa = cid == "spafrancorchamps"
        src = build / "raidillon/live/Ardennes.glb" if spa else sets / f"Film{cid.capitalize()}.glb"
        folder = content / ("SpaSurvey" if spa else "FilmRoads")
        stem = cid.capitalize()
        export_contact(src, folder, stem, check=args.check)
        road = np.fromfile(folder / (stem + "Road.bin"), "<f4").reshape(-1, 5)
        export_signals(src, folder, stem, road, check=args.check)
