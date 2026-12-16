# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy>=2.0","scipy","shapely"]
# ///
"""Classify wheel-lift samples independently using the local supporting triangles.

This measures proximity of the fitted floor and tyre contact points to each
surface. The category describes local geometry, not a claim about tyre forces.
"""

from pathlib import Path
import argparse
import hashlib
import json
import re
import sys

import numpy as np

from check import OUT, ROOT, UE, SOURCE, TOL_MM, CORNERS, packets, paths, write_csv, driver

sys.path.insert(0, str(ROOT / "unreal/Tools/circuit_builder/qa"))
from qa_geometry import TriSampler  # noqa: E402


def transform(xyz, heading, pitch, bank):
    """Rotate local coordinates to UE east, south, up."""
    x, y, z = xyz.transpose(2, 0, 1)
    across = np.cos(bank) * x - np.sin(bank) * z
    height = np.sin(bank) * x + np.cos(bank) * z
    along = np.cos(pitch) * y + np.sin(pitch) * height
    return np.stack(
        (
            np.cos(heading) * across - np.sin(heading) * along,
            np.sin(heading) * across + np.cos(heading) * along,
            np.cos(pitch) * height - np.sin(pitch) * y,
        ),
        axis=2,
    )


def fitted_points(words, results):
    data = words.view("<f4")
    x = np.array([-0.807, 0.807, -0.773, 0.773])
    y = np.array([-1.691, -1.691, 1.714, 1.714])
    radius = np.array([0.117, 0.117, 0.1565, 0.1565])
    steer = np.tan(data[:, 9, None].astype(float))
    turns = np.arctan(steer / (1.0 - x * steer / 3.405))
    turns[:, 2:] = 0.0
    tread = []
    for side in [-1, 0, 1]:
        tread.append(
            np.stack(
                (
                    x + np.cos(turns) * radius * side,
                    y + np.sin(turns) * radius * side,
                    results[:, 8:12],
                ),
                axis=2,
            )
        )
    # Reuse the floor landmarks from the solver so a new probe is never missed.
    code = (
        (SOURCE / "StintContact.h")
        .read_text()
        .split("Point floorPoints[] = {", 1)[1]
        .split("};", 1)[0]
    )
    floor = np.array(
        [[float(v) for v in row.split(",")] for row in re.findall(r"\{([^{}]+)\}", code)], float
    )
    assert floor.ndim == 2 and floor.shape[1] == 3
    floor = transform(
        floor[None, :, :], 0.0, -0.0085 * data[:, 11, None], 0.011 * data[:, 12, None]
    )
    floor[:, :, 2] -= 0.0079 * np.clip(data[:, 10, None] / 93.0, 0.0, 1.0) ** 2
    model = np.concatenate(tread + [floor], axis=1)
    world = transform(model, data[:, 7, None], results[:, 3, None], results[:, 4, None])
    world += np.column_stack((data[:, 4], data[:, 6], results[:, 2]))[:, None, :]
    return world


def analyse(cid, mode, source, content, output):
    meta = json.loads((output / (cid + ".json")).read_text())["telemetry"]
    survey = Path(str(paths(content, cid)) + "Contact.bin")
    if hashlib.sha256(survey.read_bytes()).hexdigest() != meta["surfaceSHA256"]:
        raise ValueError(f"{cid}: geometry changed since sweep")
    results = np.load(output / (cid + ".npy"), mmap_mode="r")
    if mode == "clip":
        raw, _ = packets(source / (cid + ".bin"))
    else:
        raw = np.memmap(source / (cid + ".poses"), mode="r", dtype="<u4").reshape(-1, 13)
    if len(raw) != len(results) or hashlib.sha256(raw).hexdigest() != meta["poseSHA256"]:
        raise ValueError(f"{cid}: poses changed since sweep")
    ii, jj = np.nonzero(
        (results[:, 12:16] > TOL_MM / 1000)
        & ((results[:, 5].astype(int)[:, None] >> np.arange(4)) & 1).astype(bool)
    )
    tags = ["kerb_support", "pit_support", "partial", "paved"]
    summary = dict(
        track=cid,
        raised=len(ii),
        **{name: 0 for name in tags},
        all_four_gt10=0,
        all_four_gt50=0,
        all_four_peak_mm=0.0,
    )
    if not len(ii):
        return summary, []
    words = raw[ii]
    res = results[ii]
    # All-four lift is counted per pose, not once per raised tyre.
    minimum = np.min(res[:, 12:16], axis=1) * 1000.0
    complete = res[:, 5] == 15
    simultaneous = complete & np.r_[True, np.diff(ii) != 0] & (minimum > TOL_MM)
    summary["all_four_gt10"] = int(np.count_nonzero(simultaneous))
    summary["all_four_gt50"] = int(np.count_nonzero(simultaneous & (minimum > 50)))
    summary["all_four_peak_mm"] = round(float(np.max(minimum[simultaneous], initial=0)), 3)
    probes = fitted_points(words, res)
    x, y, z = probes.reshape(-1, 3).T
    faces = np.fromfile(survey, "<f4", offset=16).reshape(-1, 10)
    layer = faces[:, 9].copy().view("<u4")
    heights = []
    for mask in [layer < 2, layer == 2, layer == 3]:
        vertices = faces[mask, :9].astype(float).reshape(-1, 3)
        idx = np.arange(len(vertices)).reshape(-1, 3)
        triangulation = TriSampler(vertices, idx)
        heights.append(triangulation.sample(x, y, z, mode="closest"))
    heights = np.vstack(heights)
    # Require an actual top surface within 12 mm of a bottom probe. When a
    # pit apron overlaps the main road, compare nearest decks before labelling.
    heights[np.abs(heights - z) > 0.24] = np.nan
    highest = np.max(np.where(np.isnan(heights), -np.inf, heights), axis=0)
    contact = (np.abs(heights - z) <= 0.012) & (heights >= highest - 0.001)
    support = np.any(contact.reshape(3, len(ii), -1), axis=2)
    near = ((np.isfinite(heights)).reshape(3, len(ii), -1)).any(axis=2)
    category = np.select([support[2], support[1], res[:, 5] < 15], tags[:3], default=tags[3])
    for name in tags:
        summary[name] = int(np.count_nonzero(category == name))
    rows = []
    for k, idx in enumerate(ii):
        rows.append(
            dict(
                track=cid,
                driver=driver(words[k, 1]),
                wheel=CORNERS[jj[k]],
                second=round(float(words[k, 0]) / meta["hz"], 3),
                station=round(float(res[k, 0]), 2),
                lift_mm=round(1000 * float(res[k, 12 + jj[k]]), 3),
                context=category[k],
                support_mask=int(res[k, 5]),
                lowest_wheel_mm=round(float(minimum[k]), 3) if complete[k] else "",
                floor_gap_mm=round(float(res[k, 7]) * 1000, 3) if res[k, 6] else "",
                kerb_near=int(near[2, k]),
                pit_near=int(near[1, k]),
            )
        )
    return summary, rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=["clip", "session"], default="session")
    parser.add_argument("--out", type=Path, default=OUT)
    parser.add_argument("--content", type=Path, default=UE / "Content")
    parser.add_argument("--input", type=Path)
    parser.add_argument("circuits", nargs="*")
    args = parser.parse_args()
    folder = args.out / "results" / args.mode
    source = args.input or (
        ROOT / "build/reframe-2026/packets" if args.mode == "clip" else OUT / "session"
    )
    circuits = args.circuits or [p.stem for p in sorted(folder.glob("*.npy"))]
    if not circuits:
        raise RuntimeError("Run check.py with --retain first")
    rows = []
    summary = []
    for cid in circuits:
        counts, events = analyse(cid, args.mode, source, args.content, folder)
        summary.append(counts)
        rows.extend(events)
        print(counts, flush=True)
    write_csv(folder / "lifts.csv", summary)
    write_csv(
        folder / "lift-samples.csv",
        rows,
        [
            "track",
            "driver",
            "wheel",
            "second",
            "station",
            "lift_mm",
            "context",
            "support_mask",
            "lowest_wheel_mm",
            "floor_gap_mm",
            "kerb_near",
            "pit_near",
        ],
    )


if __name__ == "__main__":
    main()
