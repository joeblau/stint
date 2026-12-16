# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy"]
# ///
"""Align the archived 2026 reference laps to the road without relocating the map.

The per-circuit behaviour comes from the override file circuits/<cid>.json
(unreal/Tools/circuit_builder/overrides.py), key ``film``:

    openf1_weight   blend weight of the registered OpenF1 lap profile when the
                    reference lap is accepted on a Copernicus (DSM) road (0 disables)
    clip_m          max |OpenF1 - baked| correction in metres
    keep_baked      keep the baked road heights unchanged (LiDAR/1 m DEM roads,
                    unstable Z)
    expect_reverse  absent = auto-detect the reference direction; true/false forces
                    it and raises if the data clearly contradicts it
"""
import csv
import json
import sys
from pathlib import Path
import numpy as np
from scipy.ndimage import gaussian_filter1d, median_filter
from scipy.spatial import cKDTree

root = Path(__file__).resolve().parents[5]
work = root/'build/season-film'
src = root/'telemetry/reports/season-2026'
game = root/'unreal/StintUE5'
assets = root/'unreal/Assets'

if str(root/'unreal/Tools') not in sys.path:
    sys.path.insert(0, str(root/'unreal/Tools'))
from circuit_builder import overrides  # noqa: E402  (stdlib-only loader)

def smooth(x, sigma):
    return gaussian_filter1d(x, sigma, axis=0, mode='wrap')

def loop(x):
    return abs(np.roll(x,-1)-x)

def resample(x,n=1024):
    d = np.cumsum(np.r_[0,loop(x)])
    return np.interp(np.arange(n)/n*d[-1],d,np.r_[x,x[:1]])

def fit(c,xy):
    # Closed-loop phase correlation supplies an initial rigid transformation.
    # Do not assume location axes, timing line or coordinate origin agree.
    path = c[:,0]+1j*c[:,1]
    a = resample(path)
    b = resample(xy)
    a-=a.mean()
    b-=b.mean()
    options=[]
    for flipped,q in enumerate([b,b.conj()]):
        corr=np.fft.ifft(np.fft.fft(a)*np.fft.fft(q).conj())
        j=np.argmax(abs(corr))
        options.append((abs(corr[j]),flipped,corr[j]/abs(corr[j])))
    _,flip,angle=max(options)
    source=xy.conj() if flip else xy
    guess=(source-resample(source).mean())*angle+resample(path).mean()
    tree=cKDTree(c)
    for _ in range(25):
        dist,idx=tree.query(np.c_[guess.real,guess.imag])
        ok=dist<max(np.median(dist)*2.2,9)
        ref=path[idx[ok]]
        x=source[ok]
        angle=np.vdot(x-x.mean(),ref-ref.mean())
        guess=(source-x.mean())*angle/abs(angle)+ref.mean()
    return tree.query(np.c_[guess.real,guess.imag])

def film_settings(cid):
    """The film{} override block with schema defaults filled."""
    film = overrides.load(cid).get('film') or {}
    return dict(weight=float(film.get('openf1_weight', .9)), clip=float(film.get('clip_m', 9.)),
                keep_baked=bool(film.get('keep_baked', False)), expect_reverse=film.get('expect_reverse'))

def profile(cid):
    stem=cid.capitalize()
    base=assets/cid
    film=film_settings(cid)
    road=np.fromfile(base/(stem+'Road.bin'),'<f4').reshape(-1,5).astype(float)
    center=(road[:,:2]+road[:,2:4])*.5
    manifest=json.loads((base/(cid+'-track-manifest.json')).read_text())
    old=road[:,4].copy()
    ref=next((src/'local-reference'/cid).glob('location-*.json'))
    raw=json.loads(ref.read_text())
    p=np.asarray([[t[k] for k in ('x','y','z')] for t in raw],float)/10
    xy=p[:,0]+1j*p[:,1]
    dist,idx=fit(center,xy)
    reverse = False
    expect = film['expect_reverse']
    if expect is None:
        if np.median(dist) > 7:
            other, stations = fit(center, xy[::-1])
            if np.median(other) < np.median(dist):
                dist,idx=other[::-1],stations[::-1]
                reverse = True
    else:
        other, stations = fit(center, xy[::-1])
        forward_m, backward_m = float(np.median(dist)), float(np.median(other))
        chosen, rejected = (backward_m, forward_m) if expect else (forward_m, backward_m)
        if chosen > 7 and chosen > 2*rejected:
            raise ValueError(f'{cid}.json: $.film.expect_reverse={bool(expect)} contradicts the OpenF1 reference '
                             f'(median error {chosen:.1f} m vs {rejected:.1f} m the other way)')
        if expect:
            dist,idx=other[::-1],stations[::-1]
            reverse = True
    mask=dist<14
    j=idx[mask]
    z=p[mask,2]
    n=len(road)
    key=np.unique(j)
    h=np.array([np.median(z[j==i]) for i in key])
    gap=np.diff(np.r_[key,key[0]+n]).max()*2
    y=np.interp(np.arange(n),key,h,period=n)
    y=smooth(median_filter(y,5,mode='wrap'),6)
    y+=np.median(old-y)
    reason=manifest['elevationSource']
    weight=0.
    # LiDAR, DTM and 1 m DEM roads retain their anchored height system. Only a
    # Copernicus (DSM) road takes the registered lap, at the circuit's override
    # weight (film.openf1_weight: 0 where the reference Z is incomplete or unstable).
    accepted=(mask.mean()>.91 and gap<140 and np.max(abs(np.roll(y,1)-y))<.43
              and .21<np.ptp(y)/max(.1,np.ptp(old))<2 and np.min(p[:,2])>-1000)
    if accepted and reason.startswith('Copernicus'):
        weight=film['weight']

    # Limit displacement from a single reference lap
    # near adjacent road sections. Smooth the baseline on low-resolution sites.
    anchor=smooth(old,7 if 'Copernicus' in reason and not reason.startswith('USGS') else 2)
    new=anchor+weight*np.clip(y-anchor,-film['clip'],film['clip'])
    if film['keep_baked']:
        new=old.copy()
    info=dict(source=reason,reverse=reverse,reference=ref.name,medianErrorM=round(float(np.median(dist)),2),
              p95ErrorM=round(float(np.percentile(dist,95)),2),maxGapM=int(gap),lapWeight=weight,
              referenceSpanM=round(float(np.ptp(y)),2),rawSpanM=round(float(np.ptp(old)),2),
              spanM=round(float(np.ptp(new)),2),maxAdjustmentM=round(float(np.max(abs(new-old))),2))
    if expect is not None:
        info['expectReverse']=bool(expect)
    return road,center,new-old,manifest,info

if __name__=='__main__':
    for row in csv.DictReader((src/'tracks.csv').open()):
        i=row['id']
        r,c,d,m,info=profile(i)
        print(i,*list(info.values())[2:])
