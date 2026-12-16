# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2.0"]
# ///
"""Inspect changes in fitted height across consecutive samples of one car.

Large XY jumps are reported separately because the source may contain cuts.
A car can touch all four wheels on two different decks in consecutive frames.
"""

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

from check import driver, OUT, ROOT, packets, write_csv


FIELDS = [
    "track",
    "event",
    "driver",
    "tick",
    "second",
    "from_station",
    "to_station",
    "from_pit",
    "to_pit",
    "from_mask",
    "to_mask",
    "horizontal_m",
    "height_m",
    "excess_m",
]


def analyse(cid, mode, source, output):
    meta = json.loads((output / (cid + ".json")).read_text())["telemetry"]
    if mode == "clip":
        words, _ = packets(source / (cid + ".bin"))
    else:
        words = np.memmap(source / (cid + ".poses"), mode="r", dtype="<u4").reshape(-1, 13)
    result = np.load(output / (cid + ".npy"), mmap_mode="r")
    if len(words) != len(result) or hashlib.sha256(words).hexdigest() != meta["poseSHA256"]:
        raise ValueError(f"{cid}: input poses changed since sweep")
    hz = int(meta["hz"])
    order = np.lexsort((words[:, 0], words[:, 1]))
    i, j = order[:-1], order[1:]
    adjacent = (words[i, 1] == words[j, 1]) & (words[j, 0] == words[i, 0] + 1)
    i, j = i[adjacent], j[adjacent]
    x, z = words[:, 4].view("<f4"), words[:, 6].view("<f4")
    horizontal = np.hypot(x[j] - x[i], z[j] - z[i])
    height = result[j, 2] - result[i, 2]
    # Allow for survey noise, kerbs and chassis travel on top of a steep slope.
    # This is an inspection threshold, not a limit imposed on the game.
    cut = horizontal >= 150 / hz
    excess = np.abs(height) - 0.20 * horizontal
    step = ~cut & (excess > 0.35)
    rows = []
    for index in np.flatnonzero(step | cut):
        a, b = i[index], j[index]
        rows.append(
            dict(
                track=cid,
                event="cut" if cut[index] else "step",
                driver=driver(words[a, 1]),
                tick=int(words[a, 0]),
                second=round(float(words[a, 0]) / hz, 3),
                from_station=round(float(result[a, 0]), 3),
                to_station=round(float(result[b, 0]), 3),
                from_pit=int(words[a, 2]) if mode == "session" else "",
                to_pit=int(words[b, 2]) if mode == "session" else "",
                from_mask=int(result[a, 5]),
                to_mask=int(result[b, 5]),
                horizontal_m=round(float(horizontal[index]), 3),
                height_m=round(float(height[index]), 3),
                excess_m=round(float(excess[index]), 3),
            )
        )
    return dict(
        track=cid,
        hz=hz,
        adjacent=len(i),
        cuts=int(cut.sum()),
        steps=int(step.sum()),
        worst_excess_m=round(float(np.max(excess[~cut], initial=0.0)), 3),
    ), rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=["session", "clip"], default="session")
    parser.add_argument("--input", type=Path)
    parser.add_argument("--out", type=Path, default=OUT)
    parser.add_argument("circuits", nargs="*")
    args = parser.parse_args()
    folder = args.out / "results" / args.mode
    source = args.input or (
        ROOT / "build/reframe-2026/packets" if args.mode == "clip" else OUT / "session"
    )
    circuits = args.circuits or [p.stem for p in sorted(folder.glob("*.npy"))]
    if not circuits:
        raise RuntimeError("Run check.py with --retain first")
    summary, events = [], []
    for cid in circuits:
        row, rows = analyse(cid, args.mode, source, folder)
        summary.append(row)
        events.extend(rows)
        print(row, flush=True)
    write_csv(folder / "transitions.csv", summary)
    write_csv(folder / "transition-events.csv", events, FIELDS)


if __name__ == "__main__":
    main()
