# /// script
# requires-python = ">=3.11"
# dependencies = ["orjson"]
# ///
"""Prefetch full 2026 sessions for Stint's pack builder. No requests for installed races."""
from pathlib import Path
import csv, time, hashlib, subprocess, threading, datetime as dt, sys
from concurrent.futures import ThreadPoolExecutor
import orjson as js
from collections import defaultdict

root = Path(__file__).resolve().parents[5]
work = root / 'build/season-film'
cache = work / 'responses'
cache.mkdir(exist_ok=True, parents=True)
ref = root / 'telemetry/reports/season-2026'
library = Path.home() / 'Library/Application Support/Stint/Replays'
pool = ThreadPoolExecutor(4)
gate = threading.Lock()
next_request = 0.0
base = "https://api.openf1.org/v1/"

def cached(directory, endpoint, query):
    return directory / (hashlib.sha256(f'{base}{endpoint}?{query}'.encode()).hexdigest()+'.json')

def fetch(endpoint, query, target):
    global next_request
    if target.exists(): return
    for attempt in range(5):
        with gate:
            time.sleep(max(0, next_request - time.monotonic()))
            next_request = time.monotonic()+2.12
        tmp = target.with_suffix('.part')
        status = subprocess.run(['curl','--compressed','--max-time','110','-sSL','-w','%{http_code}',
                                 '-o',str(tmp),f'{base}{endpoint}?{query}'],capture_output=True).stdout
        if status==b'200' and tmp.exists() and tmp.open('rb').read(1)==b'[':
            tmp.replace(target)
            return
        if status==b'404' and b'No results found.' in tmp.read_bytes():
            target.write_bytes(b'[]')
            return
        if status==b'429':
            with gate: next_request=max(next_request,time.monotonic()+62)
        print('retry',endpoint,query,status,flush=True)
        if status==b'422' and '&date%3E=' in query:
            key, period = query.split('&date%3E=')
            a,b = [dt.datetime.fromisoformat(x) for x in period.split('&date%3C=')]
            if (b-a).total_seconds()<120: break
            mid = (a+(b-a)/2).replace(microsecond=0)
            parts=[]
            for i,(lo,hi) in enumerate(((a,mid),(mid,b))):
                piece=target.with_name(target.stem+'-'+str(i)+'.json')
                fetch(endpoint, key+f'&date%3E={lo.isoformat()}&date%3C={hi.isoformat()}',piece)
                parts.extend(js.loads(piece.read_bytes()))
            target.write_bytes(js.dumps(parts))
            return
        if status==b'422': break
        time.sleep(2**attempt)
    raise ValueError((endpoint,query,status))

def season():
    fetch("sessions","session_name=Race&year=2026",cache/"sessions.json")
    for race in csv.DictReader((ref/'tracks.csv').open()):
        name = race['id']
        if len(sys.argv)>1 and name not in sys.argv[1:]: continue
        if any((library/f'2026-{name}.{ext}').exists() for ext in ['json','stintpack']): continue
        if (cache/name/'ready').exists(): continue
        print(name,dt.datetime.now(),flush=True)
        session='session_key='+race['session']
        folder=cache/name
        folder.mkdir(exist_ok=True)
        # Isolate the SDK's bounded response cache from the season index and other events.
        responses=folder/'cache'
        responses.mkdir(exist_ok=True)
        laps=(ref/'local-reference'/name/'laps.json').read_bytes()
        cached(responses,'laps',session).write_bytes(laps)
        timed = [(dt.datetime.fromisoformat(t['date_start']),t['lap_duration'] or 90) for t in js.loads(laps) if t['date_start']]
        begin=min(a for a,b in timed)-dt.timedelta(seconds=10)
        finish=max(a+dt.timedelta(seconds=b) for a,b in timed)+dt.timedelta(seconds=40)
        tasks=[]
        for key in ['drivers','position','intervals','stints','pit','starting_grid','race_control','weather','overtakes','session_result','team_radio']:
            tasks.append(pool.submit(fetch,key,session,cached(responses,key,session)))
        pieces=defaultdict(list)
        while begin<finish:
            end=min(finish,begin+dt.timedelta(minutes=20 if name in ['barcelona','monaco','spielberg'] else 17))
            stamp=lambda t: t.strftime('%Y-%m-%dT%H:%M:%S')
            for key in ['location','car_data']:
                part=folder/(key+begin.strftime('%H%M%S')+'.json')
                tasks.append(pool.submit(fetch,key,session+f'&date%3E={stamp(begin)}&date%3C={stamp(end)}',part))
                pieces[key].append(part)
            begin=end
        try:
            for task in tasks: task.result()
            field=js.loads(cached(responses,'drivers',session).read_bytes())
            for key,files in pieces.items():
                groups=defaultdict(dict)
                for part in files:
                    for row in js.loads(part.read_bytes()): groups[row['driver_number']][row['date']]=row
                for drv in field:
                    number=drv['driver_number']
                    rows=groups[number]
                    cached(responses,key,f'driver_number={number}&'+session).write_bytes(js.dumps([rows[d] for d in sorted(rows)]))
                print(name,key,len(groups),sum(len(x) for x in groups.values()),flush=True)
            (folder/'ready').write_text('complete\n')
        except ValueError as exc: print('failed',name,exc,flush=True)

if __name__=="__main__": season()
