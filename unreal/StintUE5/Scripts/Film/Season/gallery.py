"""Create a self-contained local review page beside the macOS captures."""
from array import array
import math
import csv
import json
from pathlib import Path
import struct
import subprocess
import sys

here = Path(__file__).resolve().parent
root = here.parents[4]
work = root / 'build/season-film'
review = work / 'review'
content = root / 'unreal/StintUE5/Content'
calendar = root / 'telemetry/reports/season-2026/tracks.csv'
checks = json.loads((work/'sets-imported.json').read_text())

def outline(path):
    road = list(struct.iter_unpack('<5f',path.read_bytes()))
    xy = [((x+xx)/2,(y+yy)/2) for x,y,xx,yy,z in road]
    lo = [min(t) for t in zip(*xy)]
    hi = [max(t) for t in zip(*xy)]
    scale = min(100/(hi[0]-lo[0]),60/(hi[1]-lo[1]))
    def point(i,v):
        return round((v - (lo[i]+hi[i])/2)*scale + (54 if i==0 else 34),1)
    return 'M'+' '.join(f'{point(0,x)},{point(1,y)}' for x,y in xy[::max(1,len(road)//280)])+'Z'

def sound_checks(movie):
    # Check the two decoded AAC channels in each cut. An audio track alone
    # does not guarantee that an inactive window actually provided a signal.
    pcm = array('f',subprocess.check_output(['ffmpeg','-loglevel','error','-i',movie,'-vn',
                                            '-ar','8000','-ac','2','-f','f32le','-']))
    cuts=[0,2.5,4.5,12.5,15,18.4,21.2,24.9,30]
    levels=[]
    for start,end in zip(cuts,cuts[1:]):
        segment=pcm[int(start*16000):int(end*16000)]
        channels=[]
        for side in (0,1):
            values=segment[side::2]
            power=sum(v*v for v in values)/len(values)
            assert math.isfinite(power) and power>1e-7,(movie,start,'silent audio channel')
            channels.append(round(10*math.log10(power),1))
        levels.append(channels)
    return levels

def make_entry(row):
    cid = row['id']
    source = review / (cid+'.mp4')
    record = json.loads((review/(cid+'.json')).read_text())
    assert record['circuit']==cid and record['shots']==[5,2,1,8,9,2,11,12]
    assert record['field']>0 and record['peakDB']<0 and record['maxStep']<.5
    footage = json.loads(subprocess.check_output(['ffprobe','-v','error','-of','json','-show_streams',source]))['streams']
    video = next(t for t in footage if t['codec_type']=='video')
    audio = next(t for t in footage if t['codec_type']=='audio')
    assert audio['channels']==2 and video['width']==1600
    assert all(29.8<float(t['duration'])<30.2 for t in (video,audio))
    poster = review / (cid+'-poster.jpg')
    if not poster.exists() or poster.stat().st_mtime < source.stat().st_mtime:
        subprocess.run(['ffmpeg','-v','error','-y','-ss','1.86','-i',source,'-frames:v','1','-q:v','2',poster],check=True)
    record['shotRMSdBFS']=sound_checks(source)
    directory = content / ('SpaSurvey' if cid=='spafrancorchamps' else 'FilmRoads')
    data = json.loads((directory/(cid+'-track-manifest.json')).read_text())
    library = Path.home() / 'Library/Application Support/Stint'
    race = library/'Replays'/('2026-'+cid)
    excerpt = library/'OpeningLaps'/('2026-'+cid+'.stintpack')
    pack = race.with_suffix('.stintpack')
    preview = not (pack.exists() or race.with_suffix('.json').exists()) and excerpt.exists()
    manifest = (excerpt if preview else pack) / 'manifest.json'
    if manifest.is_file():
        details = json.loads(manifest.read_bytes())
        assert details['circuitID']==cid and details['sessionKey']==int(row['session'])
        record.update(streams=details['includedStreams'],radioClips=len(details['audioChecksums']),
                      replaySHA256=details['replaySHA256'])
    profile = data.get('filmRoad',{}).copy()
    profile.pop('meshes',None)
    record.update({k:row[k] for k in ('label','event','name','date','session')})
    record.update(round=int(row['round']),length=int(row['fia_m']),preview=preview,
                  outline=outline(directory/(cid.capitalize()+'Road.bin')),
                  elevation=data.get('elevationSource'),profile=profile,meshes=checks.get(cid.capitalize()),
                  width=video['width'],height=video['height'],duration=round(float(video['duration']),3),
                  audioChannels=audio['channels'],encodedFrames=int(video['nb_frames']))
    return record

def main():
    entries=[]
    for row in csv.DictReader(calendar.open()):
        if '--partial' in sys.argv and not (review/(row['id']+'.json')).exists(): continue
        entries.append(make_entry(row))
    if '--partial' not in sys.argv:
        assert len(entries)==len({r['circuit'] for r in entries})==23
        assert len(checks)==22
    (review/'report.json').write_text(json.dumps([{k:v for k,v in row.items() if k!='outline'} for row in entries],indent=2)+'\n')
    (review/'index.html').write_text((here/'player.html').read_text().replace('__FILMS__',json.dumps(entries).replace('</','<\\/')))
    print(len(entries),'films',round(sum(r['duration'] for r in entries),1),'s',sum(checks.values()),'season-set meshes')

if __name__=='__main__': main()
