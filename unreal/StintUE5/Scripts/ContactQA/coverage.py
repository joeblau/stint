# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2.0"]
# ///
"""Identify unmeasured stretches by driver and separate pit flags from stops."""

import argparse
import hashlib
import json
from pathlib import Path
import numpy as np
from check import driver, OUT, ROOT, packets, write_csv


def analyse(cid, mode, source, output):
    doc = json.loads((output / (cid + ".json")).read_text())
    meta = doc["telemetry"]
    if mode == "clip":
        words, _ = packets(source / (cid + ".bin"))
    else:
        words = np.memmap(source / (cid + ".poses"), mode="r", dtype="<u4").reshape(-1, 13)
    result = np.load(output / (cid + ".npy"), mmap_mode="r")
    if len(words) != len(result) or hashlib.sha256(words).hexdigest() != meta["poseSHA256"]:
        raise ValueError(f"{cid}: input poses changed since sweep")
    hz = meta["hz"]
    ticks, codes, pit = words[:, :3].T
    speed = words[:, 10].view("<f4") * 3.6
    mask = result[:, 5].astype("u1")
    floor = result[:, 6] == 0

    def runs(selected):
        idx = np.flatnonzero(selected)
        if not len(idx):
            return []
        idx = idx[np.lexsort((ticks[idx], codes[idx]))]
        ends = np.flatnonzero((np.diff(ticks[idx]) != 1) | (np.diff(codes[idx]) != 0)) + 1
        return np.split(idx, ends)

    summary = dict(track=cid, hz=hz)
    highlights = []
    for category, selected in [
        ("partial_or_none", mask != 15),
        ("no_wheel", mask == 0),
        ("no_floor", floor),
        ("neither", floor & (mask == 0)),
        ("moving_neither", floor & (mask == 0) & (speed > 10)),
    ]:
        stretches = runs(selected)
        worst = max(stretches, key=len, default=[])
        summary[category + "_s"] = round(len(worst) / hz, 3)
        if not len(worst):
            continue
        first = worst[0]
        highlights.append(
            dict(
                track=cid,
                category=category,
                driver=driver(codes[first]),
                start_s=round(float(ticks[first]) / hz, 3),
                end_s=round(float(ticks[worst[-1]]) / hz, 3),
                duration_s=round(len(worst) / hz, 3),
                samples=len(worst),
                station=round(float(result[first, 0]), 2),
                min_kph=round(float(speed[worst].min()), 1),
                max_kph=round(float(speed[worst].max()), 1),
                pit_samples=int(pit[worst].sum()),
            )
        )
    if mode == "session":
        stretches = runs(pit == 1)
        short = [indices for indices in stretches if len(indices) < hz]
        short_idx = np.concatenate(short) if short else np.empty(0, dtype=int)
        summary.update(
            recorded_stops=meta["pitStopsRecorded"],
            pit_flags=int(pit.sum()),
            pit_runs=len(stretches),
            pit_runs_lt1s=len(short),
            pit_runs_ge5s=sum(len(v) >= 5 * hz for v in stretches),
            pit_runs_lt10kph=sum(int(np.min(speed[v]) < 10) for v in stretches),
            pit_samples_gt160kph=int(np.count_nonzero((pit > 0) & (speed > 160))),
            short_flags=len(short_idx),
            short_samples_no_wheel=int((mask[short_idx] == 0).sum()),
            short_samples_no_floor=int(floor[short_idx].sum()),
        )
        assert summary["pit_runs"] == doc["row"]["pit_visits"]
    return summary, highlights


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
    write_csv(folder / "coverage.csv", summary)
    write_csv(
        folder / "longest-unsupported.csv",
        events,
        [
            "track",
            "category",
            "driver",
            "start_s",
            "end_s",
            "duration_s",
            "samples",
            "station",
            "min_kph",
            "max_kph",
            "pit_samples",
        ],
    )


if __name__ == "__main__":
    main()
