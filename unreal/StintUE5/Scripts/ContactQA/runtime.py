# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2.0"]
# ///
"""Check -StintContactLog releases against the saved clip results.

Use logs from the audit's fixed controls at the recorded tick and ±0.1s.
An omitted/ambiguous sample is reported instead of being silently dropped.
"""

import argparse
import csv
from pathlib import Path
import re
import numpy as np
from check import ROOT, OUT, CORNERS, packets, driver, write_csv


def control_row(rec, words, res):
    """Locate the audit's exact driver and time, including any missing support."""
    tick = round(float(rec["clip_s"]) * 60)
    code = int.from_bytes(rec["car"].encode(), "big")
    hits = np.flatnonzero((words[:, 0] == tick) & (words[:, 1] == code))
    if len(hits) != 1 or len(res) != len(words):
        raise ValueError(f"Expected one control pose for {rec['track']} at tick {tick}")
    index = hits[0]
    pose = res[index]
    mask = int(pose[5])
    row = dict(
        track=rec["track"],
        driver=rec["car"],
        seconds=rec["clip_s"],
        wheel=rec["wheel"],
        prior_estimate_mm=rec["max_mm"],
        mask=mask,
        host_mm=round(float(words[index, 5].view("<f4")) * 1000, 2),
        fitted_mm=round(float(pose[2]) * 1000, 2),
        floor_mm=round(float(pose[7]) * 1000, 2) if pose[6] else "",
    )
    for i, corner in enumerate(CORNERS):
        row[corner] = round(float(pose[12 + i]) * 1000, 3) if mask & (1 << i) else ""
    return row


def parse(log):
    rows = {}
    for line in log.read_text(errors="replace").splitlines():
        if "STINT_CONTACT seq=" not in line:
            continue
        record = dict(re.findall(r"(\w+)=([\dA-Fa-f.,+-]+)", line.split("STINT_CONTACT ", 1)[1]))
        code = int(record["code"], 16)
        values = np.array(
            [
                float(v)
                for k in [
                    "station",
                    "base",
                    "up",
                    "pitch",
                    "bank",
                    "mask",
                    "floorHits",
                    "floorMM",
                    "travelMM",
                    "gapMM",
                ]
                for v in record[k].split(",")
            ]
        )
        rows.setdefault(code, set()).add((float(record["host"]), *values))
    return rows


def compare(cid, mode, log, words, res, tick):
    logged = parse(log)
    if not logged:
        raise ValueError(f"No STINT_CONTACT diagnostics from {log}")
    result = []
    indices = np.flatnonzero(np.isin(words[:, 0], [tick - 6, tick, tick + 6]))
    if not len(indices) or len(words) != len(res):
        raise ValueError(f"{cid} has no matching poses at the requested clock")
    for i in indices:
        code = int(words[i, 1])
        record = dict(track=cid, mode=mode, tick=int(words[i, 0]), driver=driver(code))
        if code not in logged:
            raise ValueError(f"Missing {record}")
        candidates = np.asarray(sorted(logged[code]))
        host = words[i, 5].view("<f4")
        chosen = np.argmin(abs(candidates[:, 0] - host) + abs(candidates[:, 1] - res[i, 0]))
        actual = candidates[chosen]
        # Header retains metres and radians, wheel movement and gaps log in mm.
        expected = np.r_[host, res[i, :7], res[i, 7:16] * 1000]
        delta = np.abs(actual - expected)
        record.update(
            station_error=round(float(delta[1]), 4),
            host_mm=round(float(delta[0]) * 1000, 3),
            banked_base_mm=round(float(delta[2]) * 1000, 3),
            height_mm=round(float(delta[3]) * 1000, 3),
            max_angle_deg=round(float(np.degrees(delta[4:6].max())), 4),
            support_match=int(delta[6:8].max() == 0),
            max_contact_error_mm=round(float(delta[8:].max()), 3),
        )
        record["passed"] = int(
            record["support_match"]
            and record["station_error"] <= 0.01
            and record["host_mm"] <= 0.2
            and record["banked_base_mm"] <= 1
            and record["height_mm"] <= 1
            and record["max_angle_deg"] <= 0.05
            and record["max_contact_error_mm"] <= 1
        )
        result.append(record)
    return result


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--logs", type=Path, default=OUT.parent / "visual" / "after")
    ap.add_argument("--results", type=Path, default=OUT / "results" / "clip")
    ap.add_argument("--audit", type=Path, default=ROOT / "build/reframe-2026")
    ap.add_argument(
        "--controls-only",
        action="store_true",
        help="Tabulate the original problem frames without renderer logs",
    )
    ap.add_argument("circuits", nargs="*")
    args = ap.parse_args()
    records = {r["track"]: r for r in csv.DictReader((args.audit / "audit.csv").open())}
    all_rows = []
    circuits = args.circuits or (
        list(records) if args.controls_only else ["spielberg", "zandvoort", "spafrancorchamps"]
    )
    for cid in circuits:
        tick = round(float(records[cid]["clip_s"]) * 60)
        words, _ = packets(args.audit / "packets" / (cid + ".bin"))
        res = np.load(args.results / (cid + ".npy"))
        if args.controls_only:
            all_rows.append(control_row(records[cid], words, res))
            continue
        for mode in ("standard", "photo"):
            results = compare(cid, mode, args.logs / cid / (mode + ".log"), words, res, tick)
            for row in results:
                if row["tick"] == tick and row["driver"] == records[cid]["car"]:
                    print(row)
            all_rows.extend(results)
    if args.controls_only:
        out = args.results / "controls.csv"
        write_csv(out, all_rows)
        print(f"{len(all_rows)} control poses. See {out}.")
        return
    out = args.results / "runtime.csv"
    write_csv(out, all_rows)
    failed = sum(not r["passed"] for r in all_rows)
    print(f"{len(all_rows)} comparisons, {failed} mismatches. See {out}.")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
