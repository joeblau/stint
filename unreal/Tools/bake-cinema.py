# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy","scipy","pyproj","shapely"]
# ///
"""Build a thin detail layer against each venue's existing glTF, without reprojecting its roads.

    uv run unreal/Tools/bake-cinema.py [--only CID ...] [--scratch DIR]

Writes (canonical, no --scratch):
  build/cinema/art/VenueDetail.glb, CircuitBoards.png, profiles.json
  unreal/StintUE5/Source/StintUE5/CircuitStyles.inl   (format unchanged)
  unreal/StintUE5/Source/StintUE5/CircuitLook.inl     (one row per circuit, see LOOK_STRUCT)
  apple/Stint/Resources/VenueAcoustics.json

--only CID ...  regenerates the detail mesh and acoustics of those circuits only. Without
                --scratch the other circuits' Detail_ meshes and acoustics are carried over
                from the existing VenueDetail.glb / VenueAcoustics.json (merge, never drop).
                The .inl tables and profiles.json always list every circuit.
--scratch DIR   writes VenueDetail.glb (the selected circuits only), CircuitBoards.png,
                profiles.json and copies of the generated CircuitStyles.inl, CircuitLook.inl and
                VenueAcoustics.json (other circuits' entries carried over from the canonical
                file) under DIR only; nothing canonical is touched.

Acoustic covers (tunnel reverb) per circuit, in station indices [first, last]:
  override acoustics.covers > manifest tunnelSpans (W1-TRACK) > override tunnels.spans when
  tunnels.mode == 'explicit' > none.
"""
from pathlib import Path
import argparse
import json
import struct
import subprocess
import sys

import numpy as np
from scipy.spatial import cKDTree
from miami_glb import GLB
from race_detail import RaceDetail
from circuit_builder.coords import CIRCUIT_PROFILES
from circuit_builder import overrides

root = Path(__file__).resolve().parents[2]
ART = root / "build/cinema/art"
SOURCE = root / "unreal/StintUE5/Source/StintUE5"
ACOUSTICS = root / "apple/Stint/Resources/VenueAcoustics.json"
out = ART
glb = None
up = np.array([0.,1.,0.])

LOOK_STRUCT = ("struct FCircuitLook { const TCHAR* Venue; float CinemaSunScale, ExposureMinEV, ExposureMaxEV, "
               "FogDensity, ColorTemperature; bool Night; };")
LIGHTING_CLASS = {"day": "day", "miami_sun": "day", "riviera": "day", "golden": "day",
                  "overcast_day": "overcast", "dusk_night": "dusk", "night": "night", "desert_night": "night"}
EXPOSURE_EV = {"day": (10.0, 14.0), "overcast": (9.0, 13.0), "dusk": (6.0, 11.0), "night": (3.0, 8.0)}
FOG_DENSITY = {"day": 0.015, "overcast": 0.015, "dusk": 0.018, "night": 0.022}
COLOR_TEMPERATURE_K = {"day": 5120.0, "overcast": 6000.0, "dusk": 4300.0, "night": 7200.0}

class Batch:
    def __init__(self, mat):
        self.mat = mat
        self.positions, self.uv = [], []

    def quad(self, a, b, c, d, uv=((0,1),(1,1),(1,0),(0,0))):
        self.positions.extend((a,b,c,d))
        self.uv.extend(uv)

    def tube(self, a, b, radius):
        # Rectangular hollow section, with end faces omitted at welded joints.
        axis = b-a
        side = np.cross(axis, up if abs(axis[1]) < .95*np.linalg.norm(axis) else [1,0,0])
        side *= radius / max(1.e-6, np.linalg.norm(side))
        top = np.cross(axis, side)/max(1.e-6, np.linalg.norm(axis))
        for i,j in ((side,top),(top,-side),(-side,-top),(-top,side)):
            self.quad(a+i-j,b+i-j,b+i+j,a+i+j)

    def primitive(self):
        p = np.array(self.positions).reshape(-1,4,3)
        n = np.cross(p[:,1]-p[:,0],p[:,2]-p[:,0])
        n /= np.maximum(1.e-6, np.linalg.norm(n,axis=1)[:,None])
        idx = (4*np.arange(len(p))[:,None]+[0,1,2,0,2,3]).flatten()
        return glb.primitive(p.reshape(-1,3),np.repeat(n,4,axis=0),np.array(self.uv),idx,self.mat)

def read_scene(path):
    # MeshBuf uses four unique positions per wall or seating face.
    with path.open('rb') as f:
        length = struct.unpack_from('<I',f.read(20),12)[0]
        doc = json.loads(f.read(length))
        start = f.tell()+8
        # Read the concrete decks before their spectators, independently of glTF mesh ordering.
        for m in sorted(doc['meshes'], key=lambda item: item['name'] != 'Temporary_Grandstands'):
            name = m['name']
            if name not in ('Temporary_Spectators', 'Temporary_Grandstands') and not name.endswith('yachts_Deck') and not name.endswith('Yachts_Deck') and not name.startswith("Permanent_Buildings_"):
                continue
            prim = m['primitives'][0]
            a = doc['accessors'][prim['attributes']['POSITION']]
            v = doc['bufferViews'][a['bufferView']]
            assert a['componentType']==5126 and a['count']%4==0
            f.seek(start+v.get('byteOffset',0)+a.get('byteOffset',0))
            yield name, np.fromfile(f,dtype='<f4',count=a['count']*3).reshape(-1,4,3).astype(float)

def stand_modules(faces, decks):
    """Yield contiguous rakes and their canopy undersides from the built _stand geometry."""
    if not len(faces):
        return
    # Generic tiers leave a 30 cm gap between seat strips. Tapered tiers
    # (Yas Marina) touch at the back edge and change width as they rise.
    # Test the seam at both ends without assuming a fixed advance.
    rise = np.diff(faces[:, :2, 1],axis=0)
    seam = faces[1:,:2,::2] - faces[:-1,3:1:-1,::2]
    joined = (np.abs(rise-1.45)<.01).all(axis=1) & (np.linalg.norm(seam,axis=2)<.32).all(axis=1)
    ends = [*list(np.flatnonzero(~joined)+1), len(faces)]
    roof_tree = None
    if decks is not None and len(decks):
        tops = decks[np.ptp(decks[:,:,1],axis=1) < .001]
        if len(tops):
            roof_tree = cKDTree(tops.mean(axis=1))
    start = 0
    for end in ends:
        first,last = faces[start],faces[end-1]
        # Roof slab centre is 4.2 m above the rear riser. The slab is 0.45 m thick.
        target = .5*(first.mean(axis=0)+last.mean(axis=0))
        target[1] = last[0,1] + 4.2 + .225
        covered = roof_tree is not None and roof_tree.query(target)[0] < .03
        yield start,end,covered
        start = end

def grandstand(faces, rng, fans, steel, trim, decks=None):
    modules = {start:(end,covered) for start,end,covered in stand_modules(faces,decks)}
    for idx,(a,b,c,d) in enumerate(faces):
        span = b-a
        width = np.linalg.norm(span)
        away = d-a-up*(d-a)[1]
        away /= np.linalg.norm(away)
        # Two separately offset seated rows, selected from four photographed strips.
        # The solid seat backs occupy the space below each row of heads.
        for row in range(2):
            base = a + (d-a)*(.08+row*.5)
            trim.quad(base-up*.22,base+span-up*.22,base+span+up*.48,base+up*.48)
            lo = base-up*.08-away*.025
            u = rng.uniform(0,1)
            end = u + width/rng.uniform(7.6,8.6)
            if rng.integers(2):
                u,end = end,u
            v = rng.integers(4)/4
            rise = up*rng.uniform(1.69,1.84)
            fans.quad(lo,lo+span,lo+span+rise,lo+rise,((u,v+.249),(end,v+.249),(end,v+.004),(u,v+.004)))
        if idx not in modules:
            continue
        end,covered = modules[idx]
        for z in (.52,.99):
            steel.tube(a+z*up-.22*away,b+z*up-.22*away,.027)
        for u in np.linspace(0,1,int(width/2.6)+1):
            rail=a+u*span-.22*away
            steel.tube(rail-up*.18,rail+up,.034)
        # The concrete boxes already carry the seating down to grade. Attach a
        # rear guard rail to the last tier, even on open-air grandstands.
        rear = faces[end-1,3].copy()
        rear[1] = faces[end-1,0,1]
        back = faces[end-1,2]-faces[end-1,3]
        for h in (.54,1.10):
            steel.tube(rear+h*up,rear+back+h*up,.034)
        for t in np.linspace(0,1,max(2,int(np.ceil(np.linalg.norm(back)/3.2))+1)):
            rail = rear+t*back
            steel.tube(rail-.08*up,rail+up*1.12,.039)
        if not covered:
            continue
        # Only a real canopy gets a truss. Roof depth and elevation follow
        # the measured rake, so a short open stand never grows phantom steel.
        depth = (end-idx-1)*2.1 + 2.0
        front = a-away*.83
        front[1] = rear[1]+3.91
        for h in (0,.65):
            steel.tube(front-up*h,front+span-up*h,.066)
        count = max(1,int(width/1.45))
        for k in range(count):
            steel.tube(front+span*k/count-up*(k%2)*.65,
                       front+span*(k+1)/count-up*((k+1)%2)*.65,.042)
        for u in (.0625,.5,.9375):
            beam = front+span*u
            steel.tube(beam,beam+depth*away,.13)
            steel.tube(beam+.65*depth*away,beam+depth*away-up*2.25,.09)

def architecture(faces,tree,steel,trim,stone,style,cid):
    # Restrict projecting returns to upper storeys of nearby walls.
    dist,_ = tree.query(faces[:,0,[0,2]]*.5+faces[:,1,[0,2]]*.5)
    for i in np.flatnonzero((dist>10)&(dist<90)):
        a,b,c,d = faces[i]
        span = b-a
        width = np.linalg.norm(span)
        if width<6 or width>135 or d[1]-a[1]<5:
            continue
        normal = np.cross(span,up)/width
        if np.min(tree.query(np.linspace(a,b,9)[:,[0,2]])[0])<9:
            continue
        # Real roof flashings, parapets and a cast-shadow reveal below each ledge.
        steel.quad(d,d+normal*.31,c+normal*.31,c)
        trim.quad(d+normal*.31,c+normal*.31,c+normal*.31-up*.24,d+normal*.31-up*.24)
        # Exposed floor plates and balcony returns. Keep the front face
        # inside the setback even on the bends, above the ground-floor shops.
        high = style.endswith(("Tower", "Riviera"))
        homes = high and cid in ("monaco", "baku", "singapore", "melbourne", "lasvegas", "yasmarina")
        balconies = homes and dist[i] < 78 and width > 7 and np.min(
            tree.query((np.linspace(a,b,12) + normal*1.05)[:,[0,2]])[0]) > 10
        # Broad glass office fronts use thin spandrels instead of balconies.
        step = 3.2 if balconies else 3.8
        height = d[1]-a[1]
        floors = max(1,round(height/step))
        step = height/floors
        for level in range(1,floors):
            z = level*step
            if z > 52: break
            u, v = a+up*z, b+up*z
            if not balconies:
                steel.quad(u,u+.22*normal,v+.22*normal,v)
                trim.quad(u+.22*normal,v+.22*normal,v+.22*normal-up*.12,u+.22*normal-up*.12)
                continue
            inset = span * (.38 / width)
            left, right = u+inset, v-inset
            lip = normal * (.92 if cid=="monaco" else .68)
            l, r = left+lip, right+lip
            slab = up*.19
            stone.quad(left,l,r,right)
            stone.quad(l,r,r-slab,l-slab)
            stone.quad(left,left-slab,l-slab,l)
            stone.quad(right,r,r-slab,right-slab)
            trim.quad(left-slab,right-slab,r-slab,l-slab)
            # Shaded kick rail, metal cap and dividing walls between apartments.
            trim.quad(l,l+up*.36,r+up*.36,r)
            stone.quad(l+up*.92,r+up*.92,r+up*1.01,l+up*1.01)
            for offset in np.linspace(0,1,1+max(2,round(width/3.4))):
                post = l + (r-l)*offset
                edge = span * (.055 / width)
                steel.quad(post-edge,post+edge,post+edge+up,post-edge+up)
            for offset in np.linspace(0,1,1+max(1,round(width/8.5))):
                post = l + (r-l)*offset
                stone.quad(post,post+up*1.03,post+up*1.03-lip,post-lip)

def quay(road, trim):
    # Continue the harbour-side pavement down to the water. A clearance mask
    # only describes where barriers stop, so never extrude a wall above the road.
    wall = Batch("Quayside")
    a,b = road[:,:2].astype(float),road[:,2:4].astype(float)
    direction = (a-b)/np.maximum(np.linalg.norm(a-b,axis=1)[:,None],.01)
    for edge in (a+2.6*direction,b-2.6*direction):
        run = np.column_stack((edge[:,0],road[:,4]-.034,edge[:,1]))
        for i,(v,w) in enumerate(zip(run,run[1:])):
            if max(v[1],w[1]) > 5.4 or not -275 < v[2] < 215 or v[0]<32:
                continue
            floor_v, floor_w = v.copy(),w.copy()
            floor_v[1]=floor_w[1]=-.8
            wall.quad(floor_v,floor_w,w,v)
            if i%5 == 0:
                trim.tube(floor_v,v-up*.08,.048)
    return wall

def refit(faces, fans, steel, trim, *, hercule=False):
    # Preserve each original berth, beam and waterline. The five deck segments
    # encode a stern-to-bow centreline which also fixes the direction of the vessel.
    def axes(angle):
        return np.array([np.cos(angle),0,np.sin(angle)]), np.array([-np.sin(angle),0,np.cos(angle)])
    def prism(mat,c,size,angle):
        f,r=axes(angle)
        x,y,z = f*size[0]/2, up*size[1]/2, r*size[2]/2
        for i,j,k in [(x,y,z),(y,z,x),(z,x,y)]:
            for side in [-1,1]:
                p=c+k*side
                batches[mat].quad(p-i-j,p+i-j,p+i+j,p-i+j)
    def tube(mat,a,b,width,depth=None):
        batches[mat].tube(a,b,width*.5)
    def face(mat,a,b,c,d):
        batches[mat].quad(a,b,c,d)
    def row(mat,a,b,c,d,u,v,y,z):
        fans.quad(a,b,c,d,((u,z),(v,z),(v,y),(u,y)))
    boats=RaceDetail(glb,prism,tube,face,row,axes)
    batches={'Shade':trim,'NavyHull':trim,'Spectators':fans,'Steel':steel,'Canopy':steel,'Chrome':steel}
    batches.update({k:Batch(k) for k in ['Gelcoat','Canvas','Pilothouse','Iroko']})
    if hercule:
        from circuit_builder.venues.monaco_harbour import ROWS, gangway, pontoons
        pontoons(prism,tube)
        fingers = [row for row in ROWS if row.width]
    for i,v in enumerate(faces.reshape(-1,5,4,3)):
        a=v[0,[0,3]].mean(0)
        b=v[-1,[1,2]].mean(0)
        length=np.linalg.norm((b-a)[[0,2]])
        center=(a+b)/2
        center[1]=a[1]-.85*max(1.4,length*.065)
        angle=np.arctan2(b[2]-a[2],b[0]-a[0])
        if not hercule:
            boats.yacht(center,angle,length*.90,i)
            continue
        # The source's sailboat beam is 24% of LOA, versus 20% for motor
        # yachts. Preserve that rig type through RaceDetail's index selector.
        sail = np.linalg.norm(v[2,0]-v[2,3]) > length*.22
        variant = i + (2-i)%7 if sail else i+int(i%7==2)
        boats.yacht(center,angle,length*.96,variant)
        f,r=axes(angle)
        stern=center-f*length*.5
        floating=False
        for row in fingers:
            start=np.array(row.start)
            axis=np.array(row.end)-start
            rel=stern[::2]-start
            distance=np.linalg.norm(rel-axis*np.clip((rel@axis)/(axis@axis),0.,1.))
            if distance < row.width/2+2.6:
                floating=True
                break
        gangway(stern,f,r,length,floating,tube,face)
    return [batches[k] for k in ('Gelcoat','Canvas','Pilothouse','Iroko')]

labels=['MELBOURNE','SHANGHAI','SUZUKA','MIAMI','MONTRÉAL','MONTE CARLO','BARCELONA','SPIELBERG',
        'SILVERSTONE','SPA','BUDAPEST','ZANDVOORT','MONZA','MADRID','BAKU','SEPANG','SINGAPORE',
        'AUSTIN','MÉXICO','SÃO PAULO','LAS VEGAS','LUSAIL','YAS MARINA']
# Each circuit gets its own row of original race signage. Mip-safe borders between adjacent rows.
def boards(order):
    panels = []
    for i,label in enumerate(order):
        y=i*128
        for j, (color,ink,copy) in enumerate([('#053733','#f8e5ac',label),('#131f34','#faf8e9','STINT  /  26'),('#ae1924','#fffaf1',label)]):
            panels.append(f'''<g transform="translate({j*1024} {y})">
            <rect width="1024" height="128" fill="{color}"/>
            <path d="M0 10H1024M0 118H1024" stroke="{ink}" opacity=".76" stroke-width="3"/>
            <g transform="translate(56 33) skewX(-25)" fill="{ink}">
              <rect width="16" height="62"/><rect x="25" width="16" height="62"/><rect x="50" width="16" height="62"/>
            </g>
            <text x="534" y="90" font-family="Arial Black,Arial" letter-spacing="3" font-size="72"
              text-anchor="middle" font-weight="900" fill="{ink}">{copy}</text>
            <text x="940" y="84" font-family="Arial" font-size="52" font-weight="bold" fill="{ink}">{i+1:02}</text>
            </g>''')
    svg='<svg xmlns="http://www.w3.org/2000/svg" width="3072" height="4096">'+''.join(panels)+'</svg>'
    subprocess.run(['rsvg-convert','-w','4096','-h','4096','--output',str(out/'CircuitBoards.png')],input=svg.encode(),check=True)

def station_s(road, manifest):
    """Arc length of each station in the builder's s domain (edge midline rescaled to the lap)."""
    center = (road[:,:2]+road[:,2:4]).astype(float)*.5
    seg = np.hypot(*(np.roll(center,-1,axis=0)-center).T)
    s = np.r_[0.,np.cumsum(seg[:-1])]
    lap = float(manifest.get('lapLengthMeters') or seg.sum())
    return center, s*(lap/max(seg.sum(),1e-6)), lap

def manifest_span(span, s, lap):
    """(s0, s1) metres from a manifest tunnelSpans entry ({s0,s1} metres, or station indices)."""
    n = len(s)
    def wrap(v):
        v = float(v)
        return v if 0 <= v <= lap else v % lap
    if isinstance(span, dict):
        for a, b in (('s0','s1'),('fromM','toM'),('startM','endM'),('from','to')):
            if isinstance(span.get(a),(int,float)) and isinstance(span.get(b),(int,float)):
                return wrap(span[a]), wrap(span[b])
        for a, b in (('i0','i1'),('station0','station1'),('startStation','endStation'),('first','last')):
            if isinstance(span.get(a),int) and isinstance(span.get(b),int):
                return float(s[span[a] % n]), float(s[span[b] % n])
    if isinstance(span,(list,tuple)) and len(span)==2 and all(isinstance(v,(int,float)) for v in span):
        return wrap(span[0]), wrap(span[1])
    raise ValueError(f'unrecognised tunnelSpans entry {span!r}')

def cover_spans(cid, manifest, road):
    """Covered sections as (s0, s1) metres, plus the source used."""
    center, s, lap = station_s(road, manifest)
    doc = overrides.load(cid)
    frame = None
    def resolve(rng):
        nonlocal frame
        if frame is None:
            o = manifest['origin']
            frame = overrides.ManifestFrame(cid, o['latitude'], o['longitude'], o['latMetersPerDeg'], o['lonMetersPerDeg'])
        return overrides.resolve_range(rng, frame, center, s, lap)
    covers = overrides.get(doc, 'acoustics.covers')
    if covers:
        return [resolve(r) for r in covers], 'override acoustics.covers', s, lap
    if isinstance(manifest.get('tunnelSpans'), list):
        return [manifest_span(t, s, lap) for t in manifest['tunnelSpans']], 'manifest tunnelSpans', s, lap
    if overrides.get(doc, 'tunnels.mode') == 'explicit':
        return [resolve(r) for r in overrides.get(doc, 'tunnels.spans', [])], 'override tunnels.spans', s, lap
    return [], 'none', s, lap

def cover_zones(spans, s):
    """[first, last] station runs (non-wrapping) for MiamiReplay.Acoustics.covers."""
    n = len(s)
    zones = []
    for s0, s1 in spans:
        i0, i1 = overrides.station_at(s0, s), overrides.station_at(s1, s)
        if s0 <= s1:
            zones.append([i0, i1])
        else:
            zones += [[i0, n-1], [0, i1]]
    return sorted([a, b] for a, b in zones if b > a)

def acoustics(road, fans, zones):
    # Distance attenuation from the actual stepped crowd geometry, sampled at
    # ~10 m. Use elevation too, so a flyover doesn't sound like the stands below.
    points = np.column_stack(((road[:,0]+road[:,2])*.5, road[:,4], (road[:,1]+road[:,3])*.5))
    seats = np.array(fans).reshape(-1,4,3)
    a,b = seats[:,0],seats[:,1]
    rows = a[:,None]+(b-a)[:,None]*np.linspace(0,1,17)[None,:,None]
    d = cKDTree(rows.reshape(-1,3)).query(points[::5])[0]
    gain = np.rint(255*(.08+.92/(1+(d/45)**2))).astype(int)
    return dict(stations=len(road),crowd=gain.tolist(),covers=zones)

def copy_meshes(path, names, target):
    """Append meshes from an existing GLB written by miami_glb.GLB, remapping materials by name."""
    with path.open('rb') as f:
        n = struct.unpack_from('<I', f.read(20), 12)[0]
        doc = json.loads(f.read(n))
        buf = f.read()[8:]
    def view(i):
        v = doc['bufferViews'][i]
        o = v.get('byteOffset', 0)
        return bytes(buf[o:o+v['byteLength']])
    def accessor(i):
        a = dict(doc['accessors'][i])
        a['bufferView'] = target.blob(view(a['bufferView']))
        target.doc['accessors'].append(a)
        return len(target.doc['accessors'])-1
    textures = {}
    def texture(ref):
        old = ref['index']
        if old not in textures:
            image = dict(doc['images'][doc['textures'][old]['source']])
            image['bufferView'] = target.blob(view(image['bufferView']))
            target.doc['images'].append(image)
            target.doc['textures'].append(dict(source=len(target.doc['images'])-1))
            textures[old] = len(target.doc['textures'])-1
        return dict(ref, index=textures[old])
    def material(i):
        m = json.loads(json.dumps(doc['materials'][i]))
        key = m.get('name', '')[2:] if m.get('name', '').startswith('M_') else m.get('name', '')
        if key in target.materials:
            return target.materials[key]
        pbr = m.get('pbrMetallicRoughness', {})
        for k in ('baseColorTexture', 'metallicRoughnessTexture'):
            if k in pbr:
                pbr[k] = texture(pbr[k])
        for k in ('normalTexture', 'occlusionTexture', 'emissiveTexture'):
            if k in m:
                m[k] = texture(m[k])
        target.materials[key] = len(target.doc['materials'])
        target.doc['materials'].append(m)
        return target.materials[key]
    found = set()
    for mesh in doc['meshes']:
        if mesh['name'] not in names:
            continue
        prims = []
        for p in mesh['primitives']:
            q = dict(p, attributes={k: accessor(v) for k, v in p['attributes'].items()}, indices=accessor(p['indices']))
            if 'material' in p:
                q['material'] = material(p['material'])
            prims.append(q)
        target.mesh(mesh['name'], prims)
        found.add(mesh['name'])
    return found

def look_row(stem, prof):
    klass = prof.get('lighting_class') or LIGHTING_CLASS.get(prof.get('lighting', 'day'), 'day')
    lo, hi = EXPOSURE_EV[klass]
    return '    {TEXT("%s"), %.3ff, %.1ff, %.1ff, %.4ff, %.1ff, %s},' % (
        stem, float(prof.get('cinema_sun_scale', .76)), float(prof.get('exposure_min_ev', lo)),
        float(prof.get('exposure_max_ev', hi)), float(prof.get('fog_density', FOG_DENSITY[klass])),
        float(prof.get('color_temperature_k', COLOR_TEMPERATURE_K[klass])), 'true' if prof.get('night') else 'false')

# C++ uses this table at map load, with no filesystem access per frame.
def color(v):
    return 'FLinearColor(' + ','.join(f'{c:.4f}f' for c in v)+')'

def main(argv=None):
    global glb, out
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--only', nargs='+', metavar='CID', help='circuits whose detail mesh and acoustics are rebuilt')
    ap.add_argument('--scratch', metavar='DIR', help='write every output under DIR only')
    args = ap.parse_args(argv)
    ids = list(CIRCUIT_PROFILES)
    unknown = sorted(set(args.only or []) - set(ids))
    if unknown:
        ap.error('unknown circuit id(s): ' + ', '.join(unknown))
    selected = [c for c in ids if not args.only or c in args.only]
    scratch = Path(args.scratch).resolve() if args.scratch else None
    if scratch:
        for protected in (ART, SOURCE, ACOUSTICS.parent):
            p = protected.resolve()
            if scratch == p or p in scratch.parents:
                raise SystemExit(f'--scratch {scratch} lies inside the canonical output {p}')
        scratch.mkdir(parents=True, exist_ok=True)
        out = scratch
    else:
        out = ART
    out.mkdir(parents=True, exist_ok=True)
    previous = ART/'VenueDetail.glb'
    carry = bool(args.only) and not scratch
    if carry and not previous.is_file():
        raise SystemExit(f'--only without --scratch merges into {previous}, which does not exist; run without --only first')
    glb = GLB()
    glb.mat("Fans", diffuse=Path(__file__).parent / "Venue/Textures/Tribune.png", rough=.85, mask=True)
    glb.mat("Alloy", color=(.38,.41,.44), rough=.36, metal=.62)
    glb.mat("Quayside", color=(.42,.405,.37), rough=.84)
    glb.mat("Limestone", color=(.72,.675,.57), rough=.73)
    glb.mat("Seat", color=(.064,.088,.124), rough=.7)

    # --only keeps the other circuits' acoustics (read-only from the canonical file, also in --scratch).
    sound = json.loads(ACOUSTICS.read_text()) if args.only and ACOUSTICS.is_file() else {}
    records = []
    for cid in ids:
        stem = cid.capitalize()
        path = root/'unreal/Assets'/cid
        try:
            manifest = json.loads((path/f"{cid}-track-manifest.json").read_text())
            prof = CIRCUIT_PROFILES[cid]
            record = dict(stem=stem, round=manifest['round'], profile=dict(prof), vspan=manifest["lapLengthMeters"])
        except (OSError, ValueError, KeyError) as e:
            if scratch and cid not in selected:   # another circuit mid-rebuild must not block a scratch run
                print(f'[bake-cinema] skipping {cid} in the scratch tables: {e}', file=sys.stderr)
                continue
            raise
        records.append(record)
        if cid not in selected:
            if carry:
                if copy_meshes(previous, {'Detail_'+stem}, glb) != {'Detail_'+stem}:
                    raise SystemExit(f'{previous} has no Detail_{stem} to carry over; rebuild it with --only {cid}')
                print(stem, 'carried over from', previous.name)
            continue
        road = np.fromfile(path/f"{stem}Road.bin",dtype='<f4').reshape(-1,5)
        if len(road) != manifest['stationCount']:
            raise ValueError(f'{stem}Road.bin has {len(road)} stations, manifest stationCount {manifest["stationCount"]}')
        tree=cKDTree((road[:,:2]+road[:,2:4])*.5)
        fans,steel,trim=Batch("Fans"),Batch("Alloy"),Batch("Seat")
        stone = Batch("Limestone")
        grandstand_rows = 0
        boats=[]
        decks = None
        for name,faces in read_scene(path/f"{stem}Venue.glb"):
            if name=='Temporary_Grandstands':
                decks = faces
            elif name=='Temporary_Spectators':
                grandstand(faces,np.random.default_rng(manifest["round"]),fans,steel,trim,decks)
                grandstand_rows = len(fans.positions)
            elif name.endswith("_Deck"):
                boats=refit(faces,fans,steel,trim,hercule=cid=='monaco')
            else:
                architecture(faces,tree,steel,trim,stone,name,cid)
        if cid == "monaco":
            boats.append(quay(road,trim))
        primitives=[b.primitive() for b in (fans,steel,trim,*boats,stone) if b.positions]
        if not fans.positions or not primitives:
            raise ValueError(f"No grandstand anchor for {cid}")
        spans, source, s, _ = cover_spans(cid, manifest, road)
        sound[cid]=acoustics(road,fans.positions[:grandstand_rows],cover_zones(spans, s))
        glb.mesh('Detail_'+stem, primitives)
        print(stem,len(fans.uv)//4,'spectator strips',len(steel.uv)//4,'metal faces',
              'covers',sound[cid]['covers'],'('+source+')')
    sound = {cid: sound[cid] for cid in ids if cid in sound}
    glb.write(out/'VenueDetail.glb')
    boards(labels)
    (out/'profiles.json').write_text(json.dumps(records,indent=2))

    styles = ["// Generated by unreal/Tools/bake-cinema.py from the baked track manifests."]
    look = ["// Generated by unreal/Tools/bake-cinema.py from circuits/<cid>.json (overrides.profile, coords.CIRCUIT_PROFILES).",
            "// Row: {Venue, CinemaSunScale, ExposureMinEV, ExposureMaxEV, FogDensity, ColorTemperature, Night}",
            "// " + LOOK_STRUCT]
    for record in records:
        v=record["profile"]
        styles.append('    {TEXT("%s"), %d, %.3ff, %.1ff, %.1ff, %s, %s, %s},' % (
            record["stem"],record["round"]-1,record["vspan"],v['sun_pitch'],v['sun_yaw'],
            color(v['kerb_a']),color(v['kerb_b']),color(v['apron'])))
        look.append(look_row(record["stem"], v))
    targets = {'CircuitStyles.inl': SOURCE/'CircuitStyles.inl', 'CircuitLook.inl': SOURCE/'CircuitLook.inl',
               'VenueAcoustics.json': ACOUSTICS}
    if scratch:
        targets = {k: scratch/k for k in targets}
    targets['CircuitStyles.inl'].write_text('\n'.join(styles)+'\n')
    targets['CircuitLook.inl'].write_text('\n'.join(look)+'\n')
    targets['VenueAcoustics.json'].write_text(json.dumps(sound,separators=(',',':'))+'\n')
    print('wrote', ', '.join(str(p.relative_to(root)) if p.is_relative_to(root) else str(p) for p in targets.values()))

if __name__ == '__main__':
    main()
