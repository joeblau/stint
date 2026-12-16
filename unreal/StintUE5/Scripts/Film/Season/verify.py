"""Launch the actual Mac app and inspect the renderer protocol and its window recording."""
import csv, json, os, re, statistics, struct, subprocess, sys, time
from pathlib import Path

root=Path(__file__).resolve().parents[5]
app=root/'apple/build/Build/Products/Release/Stint.app'
work=root/'build/season-film'
review=work/'review'
review.mkdir(exist_ok=True,parents=True)
models=set(re.findall(r'Driver\(id: "(\w{3})"',(root/'apple/Stint/Models/Grid2026.swift').read_text()))
assert len(models)==22

def output(*args):
    return subprocess.check_output(args,text=True).strip()

def instances():
    return {int(line.split()[0]) for line in output('ps','-Ao','pid,comm').splitlines()
            if line.strip().endswith(str(app/'Contents/MacOS/Stint'))}

def run(cid):
    directory=work/'runs'/cid/str(time.time_ns())
    directory.mkdir(parents=True)
    raw=directory/'window.mp4'
    print('LAUNCH',cid,time.strftime('%H:%M:%S'),flush=True)
    other=instances()
    subprocess.run(['open','-n','--env','STINT_VENUE_VIEW=1','--env','STINT_CIRCUIT='+cid,
                    '--env','STINT_FILM=1','--env','STINT_RENDER_STATS=1',app,
                    '--args','-engine-sound','YES','-hud-auto-hide','YES','-onboarding-completed','YES'],check=True)
    t0=time.monotonic()
    while not (instances()-other):
        if time.monotonic()-t0>30: raise TimeoutError('launch')
        time.sleep(.1)
    pid=(instances()-other).pop()
    process=None
    samples=[]
    files={}
    try:
        with (directory/'record.log').open('w') as out:
            while time.monotonic()-t0<90:
                files={Path(x[1:]).name:Path(x[1:]) for x in output('lsof','-a','-p',str(pid),'-Fn').splitlines()
                       if x.startswith('n/') and x.endswith(('/state','/video','/cadence.csv'))}
                if len(files)==3:
                    process=subprocess.Popen([work/'window',str(pid),raw],stdout=out,stderr=out)
                    break
                time.sleep(.22)
            assert process and len(files)==3,'no Unreal bridge'
            # The host allows up to 100 s for a cold Unreal launch. Start the
            # playback watchdog only when the first shot reaches the video ring.
            deadline=time.monotonic()+105
            first=None
            last=-1
            with files['state'].open('rb') as state,files['video'].open('rb') as video:
                while time.monotonic()<deadline:
                    if process.poll() is not None: raise RuntimeError('capture stopped')
                    data=os.pread(state.fileno(),4096,0)
                    magic,frame=struct.unpack('<II',os.pread(video.fileno(),8,0))
                    seq,count=struct.unpack_from('<II',data,4)
                    shot=data[47]
                    t=struct.unpack_from('<f',data,4024)[0]
                    if frame and seq != last:
                        last=seq
                        if first is None and shot==5:
                            first=t
                            deadline=time.monotonic()+64
                        if first is not None:
                            if shot:
                                visible=[data[48+i*36:51+i*36][::-1].decode('ascii') for i in range(count)]
                                assert set(visible)<=models, ('unknown UE car',set(visible)-models)
                                assert len(set(visible))==count, ('duplicate UE car',visible)
                                assert data[44:47][::-1].decode('ascii') in visible, 'invisible subject'
                            samples.append([round(time.monotonic(),5),t,seq,frame,count,shot,
                                            data[44:47][::-1].decode('ascii'),magic])
                            if shot==0 and t-first>29.5: break
                    if first is None and frame and shot==0 and t>4: raise RuntimeError(f'no film {shot=} {t=}')
                    time.sleep(.006)
            if not samples or samples[-1][5]!=0: raise TimeoutError("No complete edit received")
            time.sleep(1.5)
            (directory/'cadence.csv').write_bytes(files['cadence.csv'].read_bytes())
    finally:
        raw.with_suffix('.mp4.stop').touch()
        if process:
            try: process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                process.terminate()
                process.wait(timeout=10)
        with (directory/'samples.csv').open('w') as f: csv.writer(f).writerows(samples)
        if pid in instances() and pid not in other: os.kill(pid,15)
    return directory

def finish(cid,directory):
    raw=directory/'window.mp4'
    cuts=[]
    samples=[]
    for row in csv.reader((directory/'samples.csv').open()):
        a,b,c,d,e,f,g,h=row
        shot=int(f)
        samples.append((float(a),float(b),int(c),int(d),int(e),shot,g,int(h)))
        if not cuts or cuts[-1]!=shot: cuts.append(shot)
    assert cuts==[5,2,1,8,9,2,11,12,0],cuts
    assert samples[0][6] in models, 'unknown UE model'
    assert all(row[6]==samples[0][6] for row in samples if row[5]), 'subject changed'
    # The first frames can use the readback path while IOSurfaces are negotiated.
    assert all(x[-1] in (0x53545631,0x53545632) for x in samples)
    assert all(x[-1]==0x53545632 for x in samples if x[1]-samples[0][1]>1), "IOSurface fallback"
    assert all(a[1]<=b[1] and b[1]-a[1]<.5 for a,b in zip(samples,samples[1:])), 'clock'
    start=round(samples[0][1])
    cadence=[list(map(float,x)) for x in csv.reader((directory/'cadence.csv').open())]
    window=[list(map(float,x)) for x in csv.reader(raw.with_suffix('.mp4.csv').open())]
    take=[x for x in cadence if start<=x[0]<start+30]
    holds=[]
    for a,b in zip(samples,samples[1:]):
        extra=(b[0]-a[0])-(b[1]-a[1])
        if extra>0.5:
            assert b[1]-a[1]<.1, 'Stalled while moving'
            holds.append((a[1]-start,extra))
    assert abs(samples[-1][0]-samples[0][0]-sum(dt for _,dt in holds)-30)<.35, 'Different playback rate'
    offsets=[x[3]-window[0][0]-(x[0]-start) for x in take
             if x[3]>0 and (not holds or x[0]<start+holds[0][0]-.1)]
    offset=statistics.median(offsets) if offsets else samples[0][0]-window[0][0]
    assert -.1<offset<window[-1][0]-window[0][0]-29.5,offset
    dest=review/(cid+'.mp4')
    # A window may lose audio focus during unattended verification. Optionally
    # render the exact same 48 kHz engine and camera mix from replay time.
    movie=directory/'movie.mp4'
    mix=os.environ.get('STINT_AUDIO')
    log=str(directory.relative_to(work))
    source=None
    if mix:
        audio=Path(mix)/f'{cid}-{samples[0][6]}-{start}.f32'
        assert audio.stat().st_size==48000*2*4*30, audio
        if movie.exists():
            source=movie
        elif dest.exists() and json.loads(dest.with_suffix('.json').read_text())['log']==log:
            source=dest
    edits=[]
    if holds:
        assert mix, 'Export paused captures with STINT_AUDIO to preserve sync'
        # Preserve the recorded positions on both sides of a pause. Drop only
        # the wall-clock interval with no replay progress.
        source=None
        filters=[]
        for t,delay in holds:
            if t<=0: raise ValueError("paused during opening frame")
            filters.extend([f"select='not(between(t,{t},{t+delay}))'",
                            f"setpts='PTS-if(gt(T,{t}),{delay}/TB,0)'"])
        edits=['-vf',','.join(filters)]
    if source is None:
        subprocess.run(['ffmpeg','-nostdin','-y','-v','error','-hwaccel','videotoolbox','-ss',str(max(0,offset+.08)),'-i',raw,
                        '-t','30','-map','0:v','-map','0:a',*edits,'-c:v','h264_videotoolbox',
                        '-q:v','75','-pix_fmt','yuv420p','-fps_mode','vfr',
                        '-c:a','aac','-b:a','256k','-movflags','+faststart',movie],check=True)
        source=movie
    if mix:
        movie=directory/'mix.mp4'
        # Match the 80 ms video presentation offset and smooth the final samples.
        subprocess.run(['ffmpeg','-nostdin','-v','error','-y','-i',source,
                        '-f','f32le','-ar','48000','-ac','2','-ss','0.08','-i',audio,
                        '-map','0:v','-map','1:a','-c:v','copy','-af','volume=-3dB,afade=t=out:st=29.88:d=0.04,apad=pad_dur=0.08',
                        '-c:a','aac','-b:a','256k','-movflags','+faststart',movie],check=True)
    streams=json.loads(output('ffprobe','-v','error','-show_streams','-of','json',movie))['streams']
    assert any(x['codec_type']=='audio' and x['channels']==2 for x in streams), 'stereo'
    assert len(streams)==2 and all(29.8<float(x['duration'])<30.2 for x in streams), 'duration'
    stats=subprocess.run(['ffmpeg','-hide_banner','-i',movie,'-vn','-af','silencedetect=noise=-64dB:d=0.4,volumedetect','-f','null','-'],capture_output=True,text=True)
    assert stats.returncode==0,stats.stderr[-300:]
    level=float(stats.stderr.split('max_volume: ')[-1].split()[0])
    assert -75<level<0,level
    assert 'silence_start:' not in stats.stderr, 'audio dropout'
    movie.replace(dest)
    info=dict(circuit=cid,hero=samples[0][6],start=start,shots=cuts[:-1],field=samples[0][4],returned=samples[-1][4],
              submissionsPerSecond=round(len(take)/30,1),maxStep=round(max(b[1]-a[1] for a,b in zip(samples,samples[1:])),3),
              peakDB=level,windowFrames=len(window),offset=offset,pausedSeconds=round(sum(v for _,v in holds),3),log=log,audioSource="replay mix" if mix else "window")
    (review/(cid+'.json')).write_text(json.dumps(info,indent=2))
    print('PASS',cid,info['hero'],info['field'],info['returned'],info['submissionsPerSecond'],flush=True)
    if source==dest and dest.with_suffix('.jpg').exists(): return
    subprocess.run(['ffmpeg','-v','error','-y','-threads','2','-i',dest,'-vf','fps=1/2.5,scale=310:-2,tile=4x3',
                    '-frames:v','1','-q:v','2',review/(cid+'.jpg')],check=True)

if __name__=='__main__':
    from concurrent.futures import ThreadPoolExecutor
    jobs={}
    failures=[]
    with ThreadPoolExecutor(1) as pool:
        keys=sys.argv[1:]
        if keys==['all']:
            keys=[r['id'] for r in csv.DictReader((root/'telemetry/reports/season-2026/tracks.csv').open())]
        for key in keys:
            try:
                if key.startswith("finish="):
                    cid=key.split("=")[1]
                    directory=sorted((work/"runs"/cid).iterdir())[-1]
                else:
                    cid=key
                    directory=run(cid)
                jobs[pool.submit(finish,cid,directory)]=cid
            except Exception as exc:
                failures.append(key)
                print('FAIL',key,repr(exc),flush=True)
        for job, cid in jobs.items():
            if job.exception():
                failures.append(cid)
                print('FAIL',cid,repr(job.exception()),flush=True)
    sys.exit(bool(failures))
