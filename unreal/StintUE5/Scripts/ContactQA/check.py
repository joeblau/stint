# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2.0"]
# ///
"""Exercise the renderer's C++ contact solver using the Swift recording path.

Run export.sh before --mode session. For --mode clip, --input points to a
folder of raw 4096-byte Stint bridge packet streams, one <circuit>.bin each.
"""

import argparse
import csv
import ctypes
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import os
import hashlib
import subprocess
import time
import numpy as np

HERE = Path(__file__).resolve().parent
UE = HERE.parents[1]
ROOT = UE.parents[1]
OUT = ROOT / "build/fix-audit/dynamics"
SOURCE = UE / "Source/StintUE5"
CORNERS = ("FL", "FR", "RL", "RR")
TOL_MM = 10.0


def compile_solver(out):
    interface = HERE / "sweep.cpp"
    digest = hashlib.sha256(
        interface.read_bytes() + (SOURCE / "StintContact.h").read_bytes()
    ).hexdigest()
    libpath = out / ("solver-" + digest[:12] + ".dylib")
    if not libpath.exists():
        subprocess.run(
            [
                "clang++",
                "-std=c++17",
                "-O3",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-dynamiclib",
                "-I" + str(SOURCE),
                str(interface),
                "-o",
                str(libpath),
            ],
            check=True,
        )
    return ctypes.CDLL(str(libpath)), digest


def paths(content, cid):
    return content / ("SpaSurvey" if cid == "spafrancorchamps" else "FilmRoads") / cid.capitalize()


def packets(path):
    raw = np.fromfile(path, "<u4").reshape(-1, 1024)
    if not len(raw) or (raw[:, 0] != 0x53544E32).any() or (raw[:, 2] > 24).any():
        raise ValueError(f"Bad bridge packets in {path}")
    ticks, slot = np.where(np.arange(24) < raw[:, 2, None])
    cars = raw[:, 12:228].reshape(-1, 24, 9)[ticks, slot]
    forces = raw[ticks, 1010 + slot // 2] >> ((slot % 2).astype(np.uint32) * 16)
    words = np.zeros((len(cars), 13), "<u4")
    words[:, 0], words[:, 1] = ticks, cars[:, 0]
    words[:, 4:9] = cars[:, 1:6]
    words[:, 9:11] = cars[:, 7:9]
    words.view("<f4")[:, 11:] = forces.astype("<u2").view("i1").reshape(-1, 2) / 127.0
    return words, dict(frames=len(raw), hz=60, source="Bridge QA", seconds=len(raw) / 60)


def evaluate(path, words, lib, hz):
    result = np.empty((len(words), 18), "<f4")
    status = lib.evaluate(
        os.fsencode(path),
        ctypes.c_void_p(words.ctypes.data),
        ctypes.c_void_p(result.ctypes.data),
        ctypes.c_size_t(len(words)),
        ctypes.c_uint(max(1, hz * 2)),
    )
    if status or not np.all(np.isfinite(result)):
        raise ValueError(f"Failed to fit {path}")
    return result


def driver(code):
    return int(code).to_bytes(4, "big").strip(b"\x00").decode()


def write_csv(file, rows, columns=None):
    with file.open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=columns or rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)


def stats(cid, words, meta, res, out, mode, prefix):
    hz = meta["hz"]
    ticks, codes, pit = words[:, :3].T
    raw = words.view("<f4")
    mask = res[:, 5].astype(np.uint8)
    valid = ((mask[:, None] >> np.arange(4)) & 1) > 0
    floor_valid = res[:, 6] > 0
    mm = np.column_stack((res[:, 12:16], res[:, 7])) * 1000.0
    mm[~np.column_stack((valid, floor_valid))] = np.nan
    wheel = mm[:, :4][valid]
    floor = mm[:, 4][floor_valid]
    if not len(wheel) or not len(floor):
        raise ValueError(f"No valid support for {cid}")

    def q(a):
        return round(float(a), 3)

    def count(a):
        return int(np.count_nonzero(a))

    def signed(values):
        return [q(v) for v in np.percentile(values, [0, 1, 50, 99, 100])]

    seek = res[:, 16] >= 0.0
    seekHeight = res[seek, 16] * 1000.0
    seekAngle = np.degrees(res[seek, 17])
    selected = np.abs(mm[:, :4]) > TOL_MM
    # The raw pose should be close to its own station height before bank lift.
    # The separately surveyed pit lane has a different elevation reference.
    reference = np.fromfile(str(prefix) + "Road.bin", "<f4").reshape(-1, 5)[:, 4]
    measured = np.empty(0)
    if mode == "session":
        measured = np.abs(raw[:, 5] - reference[words[:, 3]])[pit == 0]
    row = dict(
        track=cid,
        source=meta["source"],
        hz=hz,
        duration_s=q(meta["seconds"]),
        drivers=len(np.unique(codes)),
        recorded_drivers=len(meta.get("drivers", [])) if mode == "session" else "",
        poses=len(words),
        wheels=len(wheel),
        missing_wheels=count(~valid),
        no_support=count(mask == 0),
        below10=count(wheel < -TOL_MM),
        above10=count(wheel > TOL_MM),
        below50=count(wheel < -50.0),
        above50=count(wheel > 50.0),
        wheel_min_mm=q(np.min(wheel)),
        wheel_max_mm=q(np.max(wheel)),
        p99_abs_mm=q(np.percentile(np.abs(wheel), 99.0)),
        floor_min_mm=q(np.min(floor)),
        floor_below=count(floor < 0),
        floor_below10=count(floor < -TOL_MM),
        no_floor=count(~floor_valid),
        pit_poses=count(pit),
        pit_wheels=count(valid[pit > 0]),
        pit_gt10=count(selected[pit > 0]),
        recorded_stops=meta.get("pitStopsRecorded", ""),
        swift_seeks=meta.get("seekPairs", ""),
        swift_max_mm=meta.get("maxSeekMM", ""),
        seek_tests=count(seek),
        seek_max_mm=q(np.max(seekHeight, initial=0.0)),
        seek_max_deg=q(np.max(seekAngle, initial=0.0)),
        different_seeks=count((seekHeight > 1.0) | (seekAngle > 0.05)),
        host_off_1m=count(measured > 1.0) if len(measured) else "",
        host_off_1800mm=count(measured > 1.8) if len(measured) else "",
        host_max_mm=q(1000 * np.max(measured)) if len(measured) else "",
    )
    detail = dict(
        row=row, telemetry=meta, signed_wheel_mm=signed(wheel), signed_floor_mm=signed(floor)
    )
    events = []
    cols = [
        "driver",
        "pit",
        "point",
        "event",
        "first_s",
        "last_s",
        "duration_s",
        "peak_s",
        "gap_mm",
        "east",
        "south",
        "station",
    ]

    # Count whole runs, avoiding a long incident appearing as multiple failures.
    def runs(indices, point, kind, values=None):
        if len(indices) == 0:
            return
        indices = indices[np.lexsort((ticks[indices], codes[indices]))]
        split = (
            np.nonzero(
                (np.diff(ticks[indices]) != 1)
                | (np.diff(codes[indices]) != 0)
                | (np.diff(pit[indices]) != 0)
            )[0]
            + 1
        )
        for run in np.split(indices, split):
            i = run[np.argmax(np.abs(values[run]))] if values is not None else run[0]
            events.append(
                [
                    driver(codes[i]),
                    int(pit[i]) if mode == "session" else "",
                    point,
                    kind,
                    q(ticks[run[0]] / hz),
                    q(ticks[run[-1]] / hz),
                    q(len(run) / hz),
                    q(ticks[i] / hz),
                    q(values[i]) if values is not None else "",
                    q(raw[i, 4]),
                    q(raw[i, 6]),
                    q(res[i, 0]),
                ]
            )

    for i, point in enumerate((*CORNERS, "floor")):
        vals = mm[:, i]
        runs(np.flatnonzero(np.isnan(vals)), point, "unsupported")
        runs(np.flatnonzero(vals < (0 if i == 4 else -TOL_MM)), point, "below", vals)
        if i < 4:
            runs(np.flatnonzero(vals > TOL_MM), point, "above", vals)
    row["longest_below_s"] = max((r[6] for r in events if r[3] == "below"), default=0.0)
    row["longest_above_s"] = max((r[6] for r in events if r[3] == "above"), default=0.0)
    row["pit_visits"] = 0
    if mode == "session":
        before = len(events)
        runs(np.flatnonzero(pit), "car", "pit")
        row["pit_visits"] = len(events) - before
    with (out / (cid + "-events.csv")).open("w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(cols)
        writer.writerows(events)
    (out / (cid + ".json")).write_text(json.dumps(detail, indent=2))
    print(
        cid,
        len(words),
        len(wheel),
        "below/above10",
        row["below10"],
        row["above10"],
        "floor<0",
        row["floor_below"],
        "max seek mm",
        row["seek_max_mm"],
        flush=True,
    )
    return row


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--mode", choices=["session", "clip"], default="session")
    ap.add_argument("--input", type=Path)
    ap.add_argument("--out", type=Path, default=OUT)
    ap.add_argument("--content", type=Path, default=UE / "Content")
    ap.add_argument("--jobs", type=int, default=1)
    ap.add_argument(
        "--resume",
        action="store_true",
        help="Reuse a report only if host poses, survey, solver and geometry match",
    )
    ap.add_argument(
        "--follow",
        type=float,
        default=0,
        metavar="MINUTES",
        help="Allow an in-progress Swift exporter to finish",
    )
    ap.add_argument("--retain", action="store_true", help="Save signed per-pose result arrays")
    ap.add_argument("circuits", nargs="*")
    args = ap.parse_args()
    folder = args.input or (
        OUT / "session" if args.mode == "session" else ROOT / "build/reframe-2026/packets"
    )
    out = args.out / "results" / args.mode
    out.mkdir(exist_ok=True, parents=True)
    lib, digest = compile_solver(args.out)
    circuits = args.circuits or sorted(
        f.name.removesuffix("Contact.bin").lower()
        for folder in ["FilmRoads", "SpaSurvey"]
        for f in (args.content / folder).glob("*Contact.bin")
    )
    if not args.circuits and len(set(circuits)) != 23:
        raise RuntimeError("Expected all 23 contact files")
    deadline = time.monotonic() + 60 * args.follow

    def run(cid):
        if args.mode == "session":
            while time.monotonic() < deadline and not (folder / (cid + ".json")).is_file():
                time.sleep(2)
            words = np.fromfile(folder / (cid + ".poses"), "<u4").reshape(-1, 13)
            meta = json.loads((folder / (cid + ".json")).read_text())
            assert len(words) == meta["onTrack"] and meta["track"] == cid
        else:
            words, meta = packets(folder / (cid + ".bin"))
        prefix = paths(args.content, cid)
        meta["solverSHA256"] = digest
        meta["poseSHA256"] = hashlib.sha256(words).hexdigest()
        meta["bankSHA256"] = hashlib.sha256(Path(str(prefix) + "Bank.bin").read_bytes()).hexdigest()
        meta["roadSHA256"] = hashlib.sha256(Path(str(prefix) + "Road.bin").read_bytes()).hexdigest()
        meta["surfaceSHA256"] = hashlib.sha256(
            Path(str(prefix) + "Contact.bin").read_bytes()
        ).hexdigest()
        prior = out / (cid + ".json")
        if args.resume and prior.exists() and (not args.retain or (out / (cid + ".npy")).exists()):
            prev = json.loads(prior.read_text())
            if prev["telemetry"] == meta and (out / (cid + "-events.csv")).exists():
                return prev["row"]
        res = evaluate(prefix, words, lib, meta["hz"])
        if args.retain:
            np.save(out / (cid + ".npy"), res)
        return stats(cid, words, meta, res, out, args.mode, prefix)

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        rows = []
        for row in pool.map(run, circuits):
            rows.append(row)
            write_csv(out / "summary.csv.tmp", rows)
            (out / "summary.csv.tmp").replace(out / "summary.csv")


if __name__ == "__main__":
    main()
