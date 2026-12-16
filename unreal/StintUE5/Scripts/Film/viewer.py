"""Offline viewer. Its playhead is the actual decoded media time."""

import csv
import json
from pathlib import Path

work = Path(__file__).resolve().parents[4] / "build/raidillon"
review = work / "review"
review.mkdir(exist_ok=True)
cuts = json.loads((work / "cuts.json").read_text())["cuts"]
with (work / "telemetry.csv").open() as stream:
    source = list(csv.DictReader(stream))[600:4200:2]
assert len(source) == 1800 and float(source[0]["time"]) == 14
rows = [[round(float(row[k])) for k in ("speed", "gear", "rpm")] for row in source]
html = (
    Path(__file__)
    .with_name("review.html")
    .read_text()
    .replace("/*DATA*/null", json.dumps(rows, separators=(",", ":")))
    .replace("/*CUTS*/null", json.dumps(cuts))
)
(review / "Spa.html").write_text(html)
