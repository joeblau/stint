"""Extract the opening samples from the first OpenF1 window for a preview only."""
import sys,json,csv
from pathlib import Path
from collections import defaultdict
from datetime import datetime,timedelta
root=Path(__file__).resolve().parents[5]
cid=sys.argv[1]
race=next(r for r in csv.DictReader((root/'telemetry/reports/season-2026/tracks.csv').open()) if r['id']==cid)
directory=root/'build/season-film/responses'/cid
laps=json.loads((root/'telemetry/reports/season-2026/local-reference'/cid/'laps.json').read_bytes())
start=min(datetime.fromisoformat(l['date_start']) for l in laps if l['lap_number']==1 and l['date_start'])
for kind,ext in [('location','location'),('car_data','car')]:
    groups=defaultdict(list)
    full=sorted(p for p in directory.glob(kind+'*.json') if '-' not in p.name)
    for row in json.loads(full[0].read_bytes()):
        if datetime.fromisoformat(row['date'])<=start+timedelta(seconds=300):
            groups[row['driver_number']].append(row)
    for k,v in groups.items():
        (directory/f'opening-{k}.{ext}').write_text(json.dumps(v))

print(race['session'])
