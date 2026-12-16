# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy", "pillow", "shapely>=2.1"]
# ///
"""Conform each film set to its own road. Keep raw venue exports intact.

    uv run unreal/StintUE5/Scripts/Film/Season/bake.py [--scratch DIR] [cid ...]

Every circuit except spafrancorchamps (Film/set.py) is baked when no cid is given.
profile.py re-heights the road (OpenF1 registration, per-circuit film{} overrides);
shift() carries that road delta onto everything within ~110 m of the track:

  * road, shoulders, terrain, barriers and other track ribbons: per vertex;
  * buildings and roofs (Permanent_Buildings_*, Permanent_Roofs): one rigid
    translation per building (welded walls + roof, plus parts that sit on it),
    the median shift() of its vertices, so walls never shear;
  * landmarks, grandstands, stadiums and overpasses: rigid per touching cluster;
  * Permanent_Water: rigid per connected body (median shift), except sea bodies
    (override water.per_body[].sea, a level equal to water.datum_m, or an area
    over 1 km^2), which keep their level;
  * Temporary_PedestrianBridges: rigid per 64-vertex deck+piers group (60 in older builds);
  * Detail_<Stem> (bake-cinema.py): each piece moves with the building or
    grandstand it is attached to, else per vertex;
  * HISM scenery (<Stem>Instances.json): shifted, then re-seated on the film
    ground (terrain, shoulder, road) under each instance;
  * StintLand instance rows, pit lane, cameras and <Stem>Bank.bin edges.

Outputs (canonical):
  build/season-film/sets/Film<Stem>.glb, Trim<Stem>.glb (only for declared
      footbridge/ad_arch overpasses), Sign<Stem>.png
  unreal/StintUE5/Content/FilmRoads/<cid>-track-manifest.json, <Stem>Road.bin,
      <Stem>Pit.bin, <Stem>Bank.bin (when the build has one), <Stem>Instances.json
  unreal/StintUE5/Content/StintLand/Film<Stem>.bin

--scratch DIR writes the same files under DIR/sets, DIR/FilmRoads and
DIR/StintLand only, and reads DIR/Ground.glb, DIR/VenueDetail.glb and
DIR/StintLand/<Stem>.bin when they exist and hold this circuit (else the
canonical build/cinema/art and Content/StintLand inputs).
"""
import argparse
import csv
import hashlib
import json
import re
import struct
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

from profile import root, src, assets, work, game, profile, overrides
sys.path.insert(0, str(root / 'unreal/Tools'))
sys.path.insert(0, str(root / 'unreal/StintUE5/Scripts/Film'))
from geometry import read_glb, conform
from contact_surface import export_contact
from signal_lenses import export_signals
from pit_merge import PitMerge
from chicane import GRADES, ChicaneGrade
from miami_glb import GLB, tangents
from circuit_builder.grid_surface import conform_grid, apply_manifest

ART = root/'build/cinema/art'
LAND = game/'Content/StintLand'
SURVEYS = game/'Content/FilmRoads'
SETS = work/'sets'

SEA_AREA_M2 = 1.0e6          # bodies larger than this keep their level
DATUM_TOL_M = 0.05           # a body at water.datum_m (+/- this) is sea
TRIM_KINDS = ('footbridge', 'ad_arch')
TRIM_MATCH_M = 25.0          # declared overpass point -> bridge deck centroid
TRIM_BELOW_M = 1.28          # bridge_trim(): lowest trim point below its centre (frame foot -1.19 - 0.09)
LAND_CLEARANCE_M = 0.104      # Film/geometry.py conform(): land this far below the asphalt probes
GROUND_PREFIXES = ('Land_', 'Shoulder_', 'Permanent_Track_Asphalt', 'Permanent_Track_PitLane',
                   'Permanent_Track_EscapeLanes', 'Permanent_Runoff_')


def unit(v):
    return v / max(1e-8,np.linalg.norm(v))


class Outputs:
    """Where a bake reads shared inputs and writes its files (canonical or --scratch)."""

    def __init__(self, scratch=None):
        self.scratch = Path(scratch).resolve() if scratch else None
        if self.scratch:
            for protected in (ART, LAND, SURVEYS, work):
                p = protected.resolve()
                if self.scratch == p or p in self.scratch.parents or self.scratch in p.parents:
                    raise SystemExit(f'--scratch {self.scratch} overlaps the canonical output {p}')
            self.sets, self.surveys, self.land = self.scratch/'sets', self.scratch/'FilmRoads', self.scratch/'StintLand'
        else:
            self.sets, self.surveys, self.land = SETS, SURVEYS, LAND

    def art(self, filename, needed):
        """Scratch copy of a shared GLB when it holds every mesh in `needed`, else the canonical one."""
        if self.scratch:
            path = self.scratch/filename
            if path.is_file() and set(needed) <= glb_mesh_names(path):
                return path
        return ART/filename

    def land_source(self, stem):
        if self.scratch and (self.scratch/'StintLand'/(stem+'.bin')).is_file():
            return self.scratch/'StintLand'/(stem+'.bin')
        return LAND/(stem+'.bin')

    def mkdirs(self):
        for path in (self.sets, self.surveys, self.land):
            path.mkdir(exist_ok=True, parents=True)


def glb_mesh_names(path):
    with path.open('rb') as f:
        n = struct.unpack_from('<I', f.read(20), 12)[0]
        return {m.get('name') for m in json.loads(f.read(n)).get('meshes', [])}


# ---------------------------------------------------------------------------
# Connectivity
# ---------------------------------------------------------------------------

def weld_labels(p, tri):
    """Connected-component label per vertex; coincident positions (1 mm) count as joined."""
    if not len(p):
        return np.zeros(0, int)
    key = np.round(np.asarray(p, float)*1e3).astype(np.int64)
    _, inv = np.unique(key, axis=0, return_inverse=True)
    inv = inv.ravel()
    t = inv[np.asarray(tri).reshape(-1, 3)]
    m = int(inv.max())+1
    g = coo_matrix((np.ones(t.size, np.int8), (t.ravel(), np.roll(t, 1, axis=1).ravel())), shape=(m, m))
    return connected_components(g, directed=False)[1][inv]


def boxes_of(p, labels, k):
    lo = np.full((k, 3), np.inf)
    hi = np.full((k, 3), -np.inf)
    np.minimum.at(lo, labels, p)
    np.maximum.at(hi, labels, p)
    return lo, hi


def merge_touching(lo, hi, margin):
    """Cluster boxes that overlap or touch (within margin)."""
    a, b = lo-margin, hi+margin
    k = len(lo)
    rows, cols = [], []
    for s in range(0, k, 512):
        ov = np.all((a[s:s+512, None] <= b[None]) & (a[None] <= b[s:s+512, None]), axis=2)
        r, c = np.nonzero(ov)
        rows.append(r+s)
        cols.append(c)
    r, c = np.concatenate(rows), np.concatenate(cols)
    return connected_components(coo_matrix((np.ones(len(r), np.int8), (r, c)), shape=(k, k)), directed=False)[1]


def attach_contained(lo, hi, margin=.5):
    """Attach each box to the smallest larger box that contains it in XZ and touches it in Y."""
    k = len(lo)
    area = np.prod((hi-lo)[:, [0, 2]], axis=1)
    parent = np.arange(k)
    for s in range(0, k, 512):
        a_lo, a_hi = lo[s:s+512, None], hi[s:s+512, None]
        inside = ((a_lo[..., 0] >= lo[None, :, 0]-margin) & (a_hi[..., 0] <= hi[None, :, 0]+margin) &
                  (a_lo[..., 2] >= lo[None, :, 2]-margin) & (a_hi[..., 2] <= hi[None, :, 2]+margin) &
                  (a_lo[..., 1] <= hi[None, :, 1]+margin) & (a_hi[..., 1] >= lo[None, :, 1]-margin) &
                  (area[s:s+512, None] < area[None]))
        cand = np.where(inside, area[None], np.inf)
        best = np.argmin(cand, axis=1)
        has = np.isfinite(cand[np.arange(len(best)), best])
        parent[s:s+512][has] = best[has]
    return connected_components(coo_matrix((np.ones(k, np.int8), (np.arange(k), parent)), shape=(k, k)),
                                directed=False)[1]


def group_median(values, labels, k):
    order = np.argsort(labels, kind='stable')
    cuts = np.searchsorted(labels[order], np.arange(k+1))
    out = np.zeros(k)
    for i in range(k):
        if cuts[i+1] > cuts[i]:
            out[i] = np.median(values[order[cuts[i]:cuts[i+1]]])
    return out


class Drape:
    """Heights of a set of (mostly horizontal) triangle meshes under XZ points."""

    def __init__(self, cell=8.):
        self.cell = cell
        self.parts = []

    def add(self, p, tri):
        self.parts.append(np.asarray(p, float)[np.asarray(tri).reshape(-1, 3)])

    def build(self):
        t = np.concatenate(self.parts) if self.parts else np.zeros((0, 3, 3))
        xz = t[:, :, ::2]
        det = ((xz[:, 1, 0]-xz[:, 0, 0])*(xz[:, 2, 1]-xz[:, 0, 1]) -
               (xz[:, 2, 0]-xz[:, 0, 0])*(xz[:, 1, 1]-xz[:, 0, 1]))
        lo = np.floor(xz.min(1)/self.cell).astype(np.int64)
        hi = np.floor(xz.max(1)/self.cell).astype(np.int64)
        span = hi-lo+1
        cnt = span[:, 0]*span[:, 1]
        keep = (np.abs(det) > 1e-9) & (cnt <= 4096)
        self.t, lo, span, cnt = t[keep], lo[keep], span[keep], cnt[keep]
        tid = np.repeat(np.arange(len(self.t)), cnt)
        local = np.arange(int(cnt.sum()))-np.repeat(np.cumsum(cnt)-cnt, cnt)
        key = self._key(lo[tid, 0]+local % span[tid, 0], lo[tid, 1]+local//span[tid, 0])
        order = np.argsort(key, kind='stable')
        self.key, self.tid = key[order], tid[order]
        return self

    @staticmethod
    def _key(ix, iz):
        return (ix+(1 << 24))*(1 << 26)+(iz+(1 << 24))

    def hits(self, xz):
        """(query index, height) for every triangle under each XZ point."""
        xz = np.asarray(xz, float).reshape(-1, 2)
        c = np.floor(xz/self.cell).astype(np.int64)
        k = self._key(c[:, 0], c[:, 1])
        lo = np.searchsorted(self.key, k, 'left')
        cnt = np.searchsorted(self.key, k, 'right')-lo
        q = np.repeat(np.arange(len(xz)), cnt)
        j = self.tid[np.repeat(lo, cnt)+np.arange(int(cnt.sum()))-np.repeat(np.cumsum(cnt)-cnt, cnt)]
        t = self.t[j]
        a = t[:, 0, ::2]
        v0, v1, v2 = t[:, 1, ::2]-a, t[:, 2, ::2]-a, xz[q]-a
        det = v0[:, 0]*v1[:, 1]-v1[:, 0]*v0[:, 1]
        u = (v2[:, 0]*v1[:, 1]-v1[:, 0]*v2[:, 1])/det
        v = (v0[:, 0]*v2[:, 1]-v2[:, 0]*v0[:, 1])/det
        ok = (u >= -1e-7) & (v >= -1e-7) & (u+v <= 1+1e-7)
        y = t[:, 0, 1]+u*(t[:, 1, 1]-t[:, 0, 1])+v*(t[:, 2, 1]-t[:, 0, 1])
        return q[ok], y[ok]

    def seat(self, xz, expected, layer=1.5):
        """Visible surface under each point (NaN where nothing is under it).

        Takes the surface closest to `expected`, then the highest surface at most
        `layer` metres above it: a road or shoulder lying on the terrain wins over
        the terrain below it, but a deck or overpass far above never does.
        """
        q, y = self.hits(xz)
        out = np.full(len(expected), np.nan)
        if len(q):
            order = np.lexsort((np.abs(y-expected[q]), q))
            qs, ys = q[order], y[order]
            first = np.r_[True, qs[1:] != qs[:-1]]
            out[qs[first]] = ys[first]
            ok = y <= out[q]+layer
            np.fmax.at(out, q[ok], y[ok])
        return out


# ---------------------------------------------------------------------------
# Overrides / manifest helpers
# ---------------------------------------------------------------------------

def manifest_frame(cid, manifest):
    o = manifest.get('origin') or {}
    return overrides.ManifestFrame(cid, o['latitude'], o['longitude'], o['latMetersPerDeg'], o['lonMetersPerDeg'])


def station_s(center, manifest):
    seg = np.hypot(*(np.roll(center, -1, axis=0)-center).T)
    s = np.r_[0., np.cumsum(seg[:-1])]
    lap = float(manifest.get('lapLengthMeters') or seg.sum())
    return s*(lap/max(seg.sum(), 1e-6))


def overpass_point(o, cid, manifest, center):
    """Local XZ of a manifest overpass record, whatever form W1-TRACK wrote it in."""
    for k in ('xz', 'local', 'localXZ'):
        v = o.get(k)
        if isinstance(v, (list, tuple)) and len(v) == 2:
            return np.array(v, float)
    for k in ('gltfPositionMeters', 'position', 'positionM'):
        v = o.get(k)
        if isinstance(v, (list, tuple)) and len(v) == 3:
            return np.array([v[0], v[2]], float)
    for k in ('station', 'stationIndex', 'i'):
        v = o.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return center[int(round(v)) % len(center)]
    for k in ('s', 'sM', 's_m', 'at', 'distanceM'):
        v = o.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            s = station_s(center, manifest)
            return center[overrides.station_at(float(v) % float(manifest.get('lapLengthMeters') or s[-1]), s)]
    for k in ('ll', 'lonlat', 'lonLat'):
        v = o.get(k)
        if isinstance(v, (list, tuple)) and len(v) == 2:
            return np.array(manifest_frame(cid, manifest).lonlat_to_xz(float(v[0]), float(v[1])), float)
    if isinstance(o.get('lon'), (int, float)) and isinstance(o.get('lat'), (int, float)):
        return np.array(manifest_frame(cid, manifest).lonlat_to_xz(float(o['lon']), float(o['lat'])), float)
    return None


def declared_trim_points(cid, manifest, center):
    points = []
    for o in manifest.get('overpasses') or []:
        if not isinstance(o, dict) or str(o.get('kind', '')).lower() not in TRIM_KINDS or o.get('confirmed') is False:
            continue
        xz = overpass_point(o, cid, manifest, center)
        if xz is not None:
            points.append(xz)
    return np.array(points, float).reshape(-1, 2)


def sea_points(cid, manifest, doc):
    frame = None
    out = []
    for body in overrides.get(doc, 'water.per_body', []) or []:
        if body.get('sea') and body.get('ll'):
            frame = frame or manifest_frame(cid, manifest)
            out.append(frame.lonlat_to_xz(float(body['ll'][0]), float(body['ll'][1])))
    return np.array(out, float).reshape(-1, 2)


# ---------------------------------------------------------------------------
# Trim (signage) for declared footbridges / ad arches
# ---------------------------------------------------------------------------

def bridge_trim(stem, blocks, title, sets, palette=None):
    """Use only existing overhead decks. Match their actual yaw, height and span."""
    target = sets/('Trim'+stem+'.glb')
    pts=defaultdict(list)
    normals=defaultdict(list)
    up=np.array([0.,1.,0.])
    def quad(key,a,b,c,d):
        pts[key].extend([a,b,c,d])
        normals[key].extend([unit(np.cross(b-a,c-a))]*4)
    def box(key,o,a,b,c):
        for x,y,z in [(a,b,c),(b,c,a),(c,a,b)]:
            quad(key,o-x-y+z,o+x-y+z,o+x+y+z,o-x+y+z)
            quad(key,o+x-y-z,o-x-y-z,o-x+y-z,o+x+y-z)
    count=0
    for deck in blocks:
        origin=deck.mean(0)
        _,_,axis=np.linalg.svd(deck-origin,full_matrices=False)
        x=unit(axis[0]*[1,0,1])
        z=np.cross(x,up)
        half=np.ptp((deck-origin)@x)*.5
        depth=np.ptp((deck-origin)@z)*.5
        if half<6 or depth<.6: continue
        count+=1
        # The fascia reaches TRIM_BELOW_M below its centre. Never let it hang below the deck underside: on any deck
        # shallower than ~2.6 m a centroid-centred board entered the declared clearance (Barcelona, Miami,
        # Montreal, Monaco, Monza, Interlagos, Yas Marina, Austin, Zandvoort, Spielberg). Lift the whole trim so
        # its lowest point sits exactly on the underside; it then grows upward past the deck as a banner.
        origin=origin+up*max(0.,float(deck[:,1].min())+TRIM_BELOW_M-float(origin[1]))
        for side in [-1,1]:
            r=x*side
            f=z*side
            o=origin+f*(depth+.11)
            box('FilmFrame',o,r*(half+.05),up*1.19,f*.09)
            mid=o+f*.105
            quad('Display'+stem,mid-r*half+up,mid+r*half+up,mid+r*half-up,mid-r*half-up)
            for dy in [-1.09,1.09,1.65,2.08]:
                box('Aluminium',o+up*dy,r*half,up*.032,f*.045)
            for dx in np.linspace(-half,half,18):
                box('Aluminium',o+r*dx+up*1.59,r*.034,up*.5,f*.045)
                box('FilmFrame',o+r*dx-up*1.19,r*.14,up*.09,f*.20)
        for dx in np.linspace(-half,half,12):
            box('Aluminium',origin+dx*x-up*1.17,x*.058,up*.075,z*depth)
    if not count:
        target.unlink(missing_ok=True)   # no stale signage on removed or undeclared bridges
        return count
    from dressing import badge           # lazily: only when there is something to dress
    g=GLB()
    g.mat('FilmFrame',(.08,.11,.15),rough=.35,metal=.68)
    g.mat('Aluminium',(.41,.45,.52),rough=.4,metal=.73)
    g.mat('Display'+stem,diffuse=badge(sets,title.upper(),11,'Sign'+stem,palette=palette),rough=.6)
    prim=[]
    for k,points in pts.items():
        n=len(points)//4
        uv=np.tile([[0.,0.],[1.,0.],[1.,1.],[0.,1.]],(n,1))
        tri=np.arange(n)[:,None]*4+[[0,1,2,0,2,3]]
        prim.append(g.primitive(np.asarray(points),np.asarray(normals[k]),uv,tri,k))
    g.mesh('Trim'+stem,prim)
    g.write(target)
    return count


# ---------------------------------------------------------------------------
# Bake
# ---------------------------------------------------------------------------

def rigid_kind(name):
    if name.startswith('Permanent_Buildings_') or name == 'Permanent_Roofs':
        return 'building'
    if name.startswith(('Permanent_Track_', 'Land_', 'Shoulder_')):
        return None
    if re.search(r'Landmark|Grandstand|Overpass|Stadium|CurvedCanopies', name):
        return 'structure'
    return None


def bake(cid, out, instance_mode='ground'):
    stem=cid.capitalize()
    doc=overrides.load(cid)
    road,center,delta,manifest,info=profile(cid)
    base=assets/cid
    road[:,4]+=delta
    n=len(road)
    tree=cKDTree(center)
    def shift(p):
        pos=p[:,::2]
        d,j=tree.query(pos)
        v=center[(j+1)%n]-center[j-1]
        projected=2*((pos-center[j])*v).sum(1)/np.maximum(.01,(v*v).sum(1))
        t=j+np.clip(projected,-.6,.6)
        k=np.clip((110-d)/84,0,1)
        return np.interp(t,np.arange(n),delta,period=n)*k*k*(3-2*k)
    def shift_xz(xz):
        xz=np.asarray(xz,float).reshape(-1,2)
        return shift(np.c_[xz[:,0],np.zeros(len(xz)),xz[:,1]])
    lane=np.fromfile(base/(stem+'Pit.bin'),'<f4')
    assert lane.size%4==0
    lane=lane.reshape(-1,4)
    lane[:,1]+=shift(lane[:,:3])
    merge=PitMerge(cid,n,lane)
    chicane = ChicaneGrade(road, *GRADES[cid]) if cid in GRADES else None
    for cam in manifest['cameras']:
        for label in ['Position','Target']:
            pos=cam.get('gltf'+label+'Meters')
            if pos and cam['id']!='cam-heli':
                pos[1]+=float(shift(np.array([pos]))[0])
                cam['ue5'+label+'Cm']=[100*pos[k] for k in (0,2,1)]

    # Read every source mesh first: rigid groups need all their parts at once.
    sources=[base/(stem+'Venue.glb'),
             out.art('Ground.glb',['Land_'+stem,'Shoulder_'+stem]),
             out.art('VenueDetail.glb',['Detail_'+stem])]
    meshes=[]
    for source in sources:
        for name,groups in read_glb(source,stem):
            if name=='Permanent_Track_EscapeRoads': continue
            meshes.append((name,[(tri,attrs) for tri,attrs in groups]))
    offsets={}   # (mesh index, slot) -> per-vertex Y offset (rigid kinds)

    # Buildings: welded walls + roof per building, plus boxes standing on it.
    # Landmarks/grandstands/stadiums/overpasses: rigid per touching cluster.
    clusters={}
    for kind in ('building','structure'):
        parts=[(i,s,attrs['POSITION'].astype(float),tri) for i,(name,groups) in enumerate(meshes)
               if rigid_kind(name)==kind for s,(tri,attrs) in enumerate(groups)]
        if not parts: continue
        p=np.vstack([q for _,_,q,_ in parts])
        start=np.cumsum([0]+[len(q) for _,_,q,_ in parts])
        tri=np.vstack([t.reshape(-1,3)+o for (_,_,_,t),o in zip(parts,start)])
        lab=weld_labels(p,tri)
        lo,hi=boxes_of(p,lab,lab.max()+1)
        group=attach_contained(lo,hi) if kind=='building' else merge_touching(lo,hi,.3)
        lab=group[lab]
        k=lab.max()+1
        value=group_median(shift(p),lab,k)
        lo,hi=boxes_of(p,lab,k)
        clusters[kind]=dict(count=int(k),lo=lo,hi=hi,value=value,
                            extentM=float(np.max(np.ptp(np.stack([lo,hi]),axis=0)[:,[0,2]])) if k else 0.)
        for (i,s,q,_),a,b in zip(parts,start[:-1],start[1:]):
            offsets[i,s]=value[lab[a:b]]
    rigid_lo=np.vstack([c['lo'] for c in clusters.values()]) if clusters else np.zeros((0,3))
    rigid_hi=np.vstack([c['hi'] for c in clusters.values()]) if clusters else np.zeros((0,3))
    rigid_val=np.concatenate([c['value'] for c in clusters.values()]) if clusters else np.zeros(0)

    sea=sea_points(cid,manifest,doc)
    datum=overrides.get(doc,'water.datum_m')
    water=dict(bodies=0,shifted=0,kept=0,levels=[])
    detail=dict(pieces=0,attached=0)
    g=GLB()
    for i in range(16): g.mat('Slot'+str(i))
    probes=[]
    paved=Drape(cell=4.)
    blocks=[]
    names=[]
    ground=Drape()
    for mi,(name,groups) in enumerate(meshes):
        items=[]
        for slot,(tri,attrs) in enumerate(groups):
            p=attrs['POSITION'].astype(float)
            if name=='Temporary_PedestrianBridges' and (len(p)%64==0 or len(p)%60==0):
                # Three cuboids per existing bridge, grouped as deck (24 vertices with its
                # soffit; 20 in pre-soffit builds), left pier and right pier (20 each).
                # Translate the frame rigidly.
                size=64 if len(p)%64==0 else 60
                dk=size-40
                for block in p.reshape(-1,size,3):
                    block[:,1]+=shift(block[:dk].mean(0,keepdims=True))[0]
                    blocks.append(block[:dk].copy())
            elif (mi,slot) in offsets:
                p[:,1]+=offsets[mi,slot]
            elif name=='Permanent_Water':
                lab=weld_labels(p,tri)
                for c in range(lab.max()+1 if len(lab) else 0):
                    on=lab==c
                    t=tri.reshape(-1,3)[on[tri.reshape(-1,3)[:,0]]]
                    xz=p[:,::2][t]
                    e1,e2=xz[:,1]-xz[:,0],xz[:,2]-xz[:,0]
                    area=.5*np.abs(e1[:,0]*e2[:,1]-e1[:,1]*e2[:,0]).sum()
                    level=float(np.median(p[on,1]))
                    keep=area>SEA_AREA_M2 or (datum is not None and abs(level-float(datum))<=DATUM_TOL_M)
                    if not keep and len(sea) and len(t):
                        body=Drape()
                        body.add(p,t)
                        keep=len(body.build().hits(sea)[0])>0
                    dy=0. if keep else float(np.median(shift(p[on])))
                    p[on,1]+=dy
                    water['bodies']+=1
                    water['kept' if keep else 'shifted']+=1
                    water['levels'].append(round(level+dy,3))
            elif name.startswith('Detail_') and len(rigid_val):
                lab=weld_labels(p,tri)
                k=lab.max()+1
                cent=np.zeros((k,3))
                np.add.at(cent,lab,p)
                cent/=np.bincount(lab,minlength=k)[:,None]
                owner=np.full(k,-1)
                vol=np.prod(rigid_hi-rigid_lo+3.,axis=1)
                for s0 in range(0,k,2048):
                    c=cent[s0:s0+2048,None]
                    inside=np.all((c>=rigid_lo[None]-1.5)&(c<=rigid_hi[None]+1.5),axis=2)
                    cand=np.where(inside,vol[None],np.inf)
                    best=np.argmin(cand,axis=1)
                    owner[s0:s0+2048]=np.where(np.isfinite(cand[np.arange(len(best)),best]),best,-1)
                per_vertex=shift(p)
                owned=owner[lab]>=0
                p[:,1]+=np.where(owned,rigid_val[np.maximum(owner[lab],0)],per_vertex)
                detail['pieces']+=int(k)
                detail['attached']+=int((owner>=0).sum())
            else:
                p[:,1]+=shift(p)
            if chicane is not None:
                chicane.update(name, p, attrs['TEXCOORD_0'])
            merge.update(name,p,tri)
            normals=attrs['NORMAL']
            uv=attrs['TEXCOORD_0']
            if name=='Permanent_Track_Asphalt_Resurfaced':
                # resurfaced 2026 sections are a separate ribbon: probe its vertices and keep land under it too
                probes.append(p)
                paved.add(p,tri)
            if name in ['Permanent_Track_Asphalt','Permanent_Track_PitLane','Shoulder_'+stem]:
                # Shoulder_: probe only the inner-edge column (uv.u = metres from the road edge == 0). The ground
                # bake already holds Land_ 0.04 m under the shoulder and 0.02 m under its draped outer edge, and
                # shift() moves both together; probing every shoulder vertex (outer edge, skirts 0.15 m below the
                # land) would push Land_ 0.104 m under them and reopen the gap (~0.06-0.25 m).
                probes.append(p[uv[:,0]<1e-3] if name.startswith('Shoulder') else p)
                if not name.startswith('Shoulder'):
                    paved.add(p,tri)
                    lines=p.reshape(-1,8 if name.endswith('Asphalt') else 2,3)
                    t=np.linspace(0,1,14)[None,:,None]
                    probes.append(((1-t)*lines[:,0,None]+t*lines[:,-1,None]).reshape(-1,3))
                    if name.endswith('PitLane') and ((manifest.get('pit') or {}).get('tunnelSamples')
                                                      or merge.repaired_sections is not None):
                        # Keep terrain out of the half-metre margin on ramps.
                        # At Interlagos restrict this to the repaired ramp.
                        pad=0.65/manifest['pit']['widthM']
                        margin=np.array([-pad,1+pad])[None,:,None]
                        sides=(1-margin)*lines[:,0,None]+margin*lines[:,1,None]
                        affected=merge.repaired_sections
                        if affected is None:
                            affected=np.ones(len(sides),bool)
                        probes.append(sides[affected].reshape(-1,3))
                        for alpha in np.arange(1,6)/6:
                            between=(1-alpha)*sides[:-1]+alpha*sides[1:]
                            probes.append(between[affected[:-1] | affected[1:]].reshape(-1,3))
            if name.startswith('Land_'):
                conform(p,tri,np.vstack(probes))
                # conform() only sees probe points; also keep every land VERTEX that lies under the race or
                # pit asphalt (within 1 m below to anywhere above it) LAND_CLEARANCE_M below that surface.
                q,y=paved.build().hits(p[:,::2])
                if len(q):
                    near=y>p[q,1]-1.0
                    cap=np.full(len(p),np.inf)
                    np.minimum.at(cap,q[near],y[near]-LAND_CLEARANCE_M)
                    low=p[:,1]>cap
                    p[low,1]=cap[low]
                    info['landVertexFixes']=int(low.sum())
            if name.startswith(('Permanent_Track_','Land_','Shoulder_')):
                a,b,c=p[tri].transpose(1,0,2)
                normal=np.zeros_like(p)
                for idx in tri.T: np.add.at(normal,idx,np.cross(b-a,c-a))
                normal[(normals*normal).sum(1)<0]*=-1
                lengths=np.linalg.norm(normal,axis=1)
                good=lengths>1.e-8
                normals[good]=normal[good]/lengths[good,None]
            if name.startswith(GROUND_PREFIXES):
                ground.add(p,tri)
            assert np.isfinite(p).all() and len(tri)>0
            prim=g.primitive(p,normals,uv,tri,'Slot'+str(slot),attrs.get('COLOR_0'))
            if 'TANGENT' in attrs:
                prim['attributes']['TANGENT']=g.accessor(tangents(p,normals,uv,tri))
            items.append(prim)
        g.mesh(name,items)
        names.append(name)
    assert {'Permanent_Track_Asphalt','Land_'+stem,'Shoulder_'+stem,'Detail_'+stem}.issubset(names)
    out.mkdirs()
    info['meshes']=names
    info['pitMerge']=merge.report
    trim_at=declared_trim_points(cid,manifest,center)
    declared=[blk for blk in blocks if len(trim_at) and
              np.min(np.linalg.norm(trim_at-blk.mean(0)[::2],axis=1))<=TRIM_MATCH_M]
    info['bridges']=bridge_trim(stem,declared,manifest['displayName'],out.sets,
                                palette=overrides.get(doc,'profile.signage'))   # per-venue board colours
    g.write(out.sets/('Film'+stem+'.glb'))
    grid = conform_grid(out.sets/('Film'+stem+'.glb'), road, source=sources[0], cid=cid, origin=manifest['origin'])
    apply_manifest(manifest, grid)
    ground.build()

    # HISM scenery spawned by import_venue.py: shift, then seat on the film ground.
    src_inst=base/(stem+'Instances.json')
    dst_inst=out.surveys/(stem+'Instances.json')
    hism=dict(count=0)
    if src_inst.is_file():
        raw=src_inst.read_bytes()
        species=json.loads(raw)
        film_inst={}
        moved=[]
        seated=0
        for key,rows in species.items():
            film_inst[key]=[list(r) for r in rows]
            good=[r for r in film_inst[key] if len(r)==5]
            if not good: continue
            a=np.array(good,float)
            y=a[:,1]+shift(a[:,:3])
            if instance_mode=='ground':
                seat=ground.seat(a[:,[0,2]],y)
                seated+=int(np.isfinite(seat).sum())
                y=np.where(np.isfinite(seat),seat,y)
            moved.append(y-a[:,1])
            for r,v in zip(good,y):
                r[1]=round(float(v),3)
        dy=np.concatenate(moved) if moved else np.zeros(0)
        hism=dict(count=int(len(dy)),mode=instance_mode,seated=seated,
                  maxAdjustmentM=round(float(np.abs(dy).max()),3) if len(dy) else 0.,
                  sourceSHA256=hashlib.sha256(raw).hexdigest())
        dst_inst.write_text(json.dumps(film_inst,indent=1),encoding='utf-8')
    else:
        dst_inst.unlink(missing_ok=True)

    # Bank.bin (W1-TRACK): leftY, rightY, bank_rad per station; edges follow the road.
    bank_src=base/(stem+'Bank.bin')
    bank_dst=out.surveys/(stem+'Bank.bin')
    if bank_src.is_file():
        bank=np.fromfile(bank_src,'<f4').astype(float)
        if bank.size!=3*n:
            raise ValueError(f'{bank_src.name}: {bank.size*4} bytes, expected {n}*12 for {n} stations')
        bank=bank.reshape(-1,3)
        bank[:,0]+=shift_xz(road[:,0:2])
        bank[:,1]+=shift_xz(road[:,2:4])
        if chicane is not None:
            info['chicaneGrade'] = chicane.bank(bank)
        bank.astype('<f4').tofile(bank_dst)
    else:
        bank_dst.unlink(missing_ok=True)

    instances=bytearray(out.land_source(stem).read_bytes())
    assert instances[:4]==b'SL01'
    offset=4
    info['instances']=0
    while offset<len(instances):
        name,count=struct.unpack_from('<16sI',instances,offset)
        offset+=20
        rows=np.frombuffer(instances,'<f4',count*8,offset).reshape(-1,8)
        rows[:,1]+=shift(rows[:,:3])
        info['instances']+=count
        offset+=32*count
    assert offset==len(instances)
    (out.land/('Film'+stem+'.bin')).write_bytes(instances)
    info['hism']=hism
    info['water']=dict(bodies=water['bodies'],shifted=water['shifted'],kept=water['kept'])
    info['rigid']={k:dict(clusters=v['count'],maxExtentM=round(v['extentM'],1)) for k,v in clusters.items()}
    info['detail']=detail
    info['bank']=bank_src.is_file()
    manifest['filmRoad']=info
    if info['lapWeight']>0: manifest['elevationSource']+=' + registered OpenF1 2026 relative heights'
    (out.surveys/(cid+'-track-manifest.json')).write_text(json.dumps(manifest,indent=2)+'\n')
    lane.astype('<f4').tofile(out.surveys/(stem+'Pit.bin'))
    road.astype('<f4').tofile(out.surveys/(stem+'Road.bin'))
    export_contact(out.sets/('Film'+stem+'.glb'), out.surveys, stem)
    export_signals(out.sets/('Film'+stem+'.glb'), out.surveys, stem, road.astype('<f4'))
    print(cid,len(names),info['bridges'],info['instances'],info['spanM'],
          'water',water['shifted'],'/',water['bodies'],'rigid',{k:v['count'] for k,v in clusters.items()},
          'hism',hism.get('count',0),'max',hism.get('maxAdjustmentM',0),flush=True)


def main(argv=None):
    ap=argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('circuits',nargs='*',help='circuit ids (default: every circuit except spafrancorchamps)')
    ap.add_argument('--scratch',metavar='DIR',help='write sets/, FilmRoads/ and StintLand/ under DIR only')
    ap.add_argument('--instances',choices=('ground','shift'),default='ground',
                    help='HISM Y: shift() then seat on the film ground (default), or shift() only')
    args=ap.parse_args(argv)
    ids=[row['id'] for row in csv.DictReader((src/'tracks.csv').open())]
    unknown=sorted(set(args.circuits)-set(ids))
    if unknown:
        ap.error('unknown circuit id(s): '+', '.join(unknown))
    out=Outputs(args.scratch)
    for cid in ids:
        if cid!='spafrancorchamps' and (not args.circuits or cid in args.circuits):
            bake(cid,out,args.instances)


if __name__=='__main__':
    main()
