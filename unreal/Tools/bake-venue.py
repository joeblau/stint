# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5","fast-simplification==0.2.0","scipy==1.18.1","pillow>=11"]
# ///
"""Bake a shared Y-up, metre-scale Miami scene from the track GLB, county mosaic and CC0 props."""
from collections import defaultdict
from pathlib import Path
import json
import math
import struct

from miami_glb import GLB
import fast_simplification
import numpy as np
from scipy.spatial import cKDTree
from scipy.interpolate import PchipInterpolator
from scipy.ndimage import gaussian_filter1d
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

ROOT = Path(__file__).resolve().parents[2]
VENUE = ROOT / 'unreal/Assets/miami'
TMP = ROOT / 'build/miami'
SRC = TMP / 'sources'
rng = np.random.default_rng(305)

if not (TMP / 'miami_sponsors.png').is_file() or not (TMP / 'tecpro_diffuse.jpg').is_file():
    import bake_realism_textures
    bake_realism_textures.main()


def unpack(doc, binary, index):
    a = doc['accessors'][index]
    v = doc['bufferViews'][a['bufferView']]
    n = {'VEC3': 3, 'VEC2': 2, 'VEC4': 4, 'SCALAR': 1}[a['type']]
    dt = {5123: '<u2', 5125: '<u4', 5126: '<f4'}[a['componentType']]
    return np.frombuffer(binary, dt, a['count'] * n, v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(-1, n).copy()


world = GLB()
track = (VENUE/'miami-track.glb').read_bytes()
length = struct.unpack_from('<I', track, 12)[0]
doc = json.loads(track[20:20+length])
binary = track[28+length:]
manifest = json.loads((VENUE/'miami-track-manifest.json').read_text())
county = json.loads((ROOT/'telemetry/geometry/reference/miami-county-imagery-source.json').read_text())
origin = manifest['origin']
px = ((180+origin['longitude'])/360 * 2**27 - county['originPx'][0])
pz = ((1-math.asinh(math.tan(math.radians(origin['latitude'])))/math.pi)*2**26 - county['originPx'][1])
pitch = county['nativeMetersPerPixel']
for mesh in doc['meshes']:
    name = mesh['name']
    if name in ('Miami_StadiumRoof', 'Miami_HardRockStadium', 'Miami_MarinaYachts'):
        continue
    prim = mesh['primitives'][0]
    attr = {k: unpack(doc, binary, v) for k, v in prim['attributes'].items()}
    p, uv = attr['POSITION'], attr['TEXCOORD_0']
    rgba = attr.get('COLOR_0')
    indices = unpack(doc, binary, prim['indices'])
    if name == 'Track_Asphalt':
        rows = p.reshape(-1, 5, 3)[:-1]
        road = rows[:, 2]
        spatial = cKDTree(road[:, [0, 2]])
        # Five samples across each road section give the car solver its crown and edges.
        station = np.column_stack([rows[:, 0, 0], rows[:, 0, 2], rows[:, 4, 0], rows[:, 4, 2], road[:, 1]])
        (VENUE/'MiamiRoad.bin').write_bytes(station.astype('<f4').tobytes())
        # Approximate pit entry, speed-limited lane and exit from repeated
        # offsets along the saved Miami race. Interpolate across the timing line.
        profile = np.array([[-218,5],[-195,15],[-178,28],[-151,34.6],[-132,32],
                            [-120,22],[-110,15.8],[-91,15.2],[-72,14.9],[0,14.6],
                            [72,14.5],[90,15],[106,19],[123,21],[146,18],[159,6]])
        along = np.arange(profile[0,0],profile[-1,0]+1,dtype=int)
        delta = rows[along,4] - rows[along,0]
        pit = road[along] + delta/np.linalg.norm(delta,axis=1)[:,None]*PchipInterpolator(*profile.T)(along)[:,None]
        pit = gaussian_filter1d(pit,2,axis=0,mode='nearest')
        pit[:,1] -= .098
        pit_tree = cKDTree(pit[:,[0,2]])
        np.column_stack([pit,along%len(road)]).astype('<f4').tofile(VENUE/'MiamiPit.bin')
        asphalt = SRC/'clean_asphalt'
        world.mat(name, diffuse=asphalt/'Diffuse.jpg', normal=asphalt/'nor_gl.jpg', arm=asphalt/'arm.jpg', rough=1)
        uv *= [2.4, 1.6]
        strip = np.tile([.78, .56, .74, .56, .78], len(rows)+1)
        rgba = np.column_stack([strip, strip, strip, np.ones(len(strip))])
    elif name == 'Track_CatchFences':
        world.mat(name, diffuse=TMP/'net.png', mask=True)
        wall_edges = p.reshape(2, len(road), 4, 3)[:, :, 0, :].astype(float)
        uv *= [2, 3]
    elif name == 'Track_Barriers':
        concrete = SRC/'precast_concrete_wall'
        world.mat(name, diffuse=concrete/'Diffuse.jpg', normal=concrete/'nor_gl.jpg')
        uv = uv[:, ::-1] * [0.89, 0.30]
    elif name == 'Terrain_Ground':
        uv[:, 0] = (px + p[:, 0]/pitch)/county['size'][0]
        uv[:, 1] = (pz + p[:, 2]/pitch)/county['size'][1]
        np.clip(uv, .001, .999, out=uv)
        world.mat(name, diffuse=TMP/'county.jpg')
    elif name == 'Miami_MarinaWater':
        p[:,1] = .48
        uv = p[:,[0,2]] / 10
        world.mat(name, (.015, .23, .28), rough=.15, metal=.24)
    elif name == 'Track_TurquoiseAprons':
        world.mat(name, (.005, .29, .34), normal=SRC/'asphalt_track/nor_gl.jpg')
        uv *= [1.4, 2.8]
    elif name == 'Track_Kerbs':
        world.mat(name, normal=SRC/'precast_concrete_wall/nor_gl.jpg')
        rgba[rgba[:, 1] < .35, :3] = [1, .17, .018]
    else:
        world.mat(name, doc['materials'][prim['material']]['pbrMetallicRoughness']['baseColorFactor'][:3])
    if name in ('Track_CatchFences','Track_Barriers'):
        # Open the wall where the service road leaves and rejoins the track.
        faces = indices.reshape(-1,3)
        distance = pit_tree.query(p[faces].mean(axis=1)[:,[0,2]])[0]
        indices = faces[distance>3.5]
    world.mesh(name, [world.primitive(p, attr['NORMAL'], uv, indices, name, rgba)])

# The road strip and car poses use exactly the same pit centerline.
direction = np.gradient(pit,axis=0)
right = np.column_stack([-direction[:,2],np.zeros(len(pit)),direction[:,0]])
right /= np.linalg.norm(right,axis=1)[:,None]
distance = np.cumsum(np.linalg.norm(direction,axis=1))
def pit_strip(a,b,h,material):
    p = np.stack([pit+a*right,pit+b*right],axis=1).reshape(-1,3)
    p[:,1] += h
    uv = np.column_stack([np.tile([0,1],len(pit)),distance.repeat(2)/5])
    tri = np.arange(len(pit)-1)[:,None]*2+np.array([0,2,1,1,2,3])
    return world.primitive(p,np.tile([0,1,0],(len(p),1)),uv,tri,material)

world.mesh('PitLane',[pit_strip(-3.6,4.8,0,'Track_Asphalt'),pit_strip(2.4,2.55,.008,'Track_WhiteLines'),
                      pit_strip(-2.38,-2.25,.008,'Track_WhiteLines')])

# Batch all authored geometry by surface finish. Local axes run along the
# straight, up, and away from the track. Positions are in metres.
batches = defaultdict(list)
for key, color in dict(Canopy=(.92,.93,.96), Steel=(.38,.43,.49), Chrome=(.76,.79,.82), Shade=(.075,.092,.114),
                       Glass=(.038,.10,.15), Teal=(.01,.43,.46), Pink=(.94,.065,.21), NavyHull=(.05,.12,.24),
                       PalmBark=(.31,.215,.12), Deck=(.48,.31,.15),
                       Turf=(.055,.29,.10), Concrete=(.51,.52,.54), Sun=(1,.34,.042)).items():
    world.mat(key, color,
              metal=.82 if key == 'Chrome' else (.5 if key in ('Steel','Glass') else 0),
              rough=.12 if key in ('Glass','Chrome') else .73)
world.mat('Welcome', diffuse=TMP/'sign.png', rough=.45)
world.mat('MiamiSponsors', diffuse=TMP/'miami_sponsors.png', rough=.45)
world.mat('BrakeBoards', diffuse=TMP/'brake_boards.png', rough=.42)
world.mat('Tecpro', diffuse=TMP/'tecpro_diffuse.jpg', normal=TMP/'tecpro_normal.jpg',
          arm=TMP/'tecpro_arm.jpg', rough=1, metal=1)
world.mat('Leaf', diffuse=TMP/'palm.png', mask=True)


def quad(key, a, b, c, d, repeat=1):
    batches[key].append(([a,b,c,d], [[0,1],[repeat,1],[repeat,0],[0,0]]))


def uv_quad(key, a, b, c, d, u0, u1, v0, v1):
    batches[key].append(([a,b,c,d], [[u0,v1],[u1,v1],[u1,v0],[u0,v0]]))


def axis(yaw):
    return np.array([math.cos(yaw),0,math.sin(yaw)]), np.array([-math.sin(yaw),0,math.cos(yaw)])


Y = np.array([0.,1.,0.])


def beam(key, a, b, width, depth=None):
    delta = b-a
    direction = delta / np.linalg.norm(delta)
    side = np.cross(direction, Y if abs(direction[1]) < .99 else [1,0,0])
    side /= np.linalg.norm(side)
    prism(key, (a+b)/2, delta/2, np.cross(side, direction)*(depth or width)/2, side*width/2)


def prism(key, center, x, y, z):
    for i, (u,v,w) in enumerate(((x,y,z),(y,z,x),(z,x,y))):
        for s in [-1,1]:
            a = center+s*w
            quad(key,a-s*u-v,a+s*u-v,a+s*u+v,a-s*u+v)


def box(key, center, size, yaw=0):
    x,z = axis(yaw)
    prism(key, np.array(center), x*size[0]/2, Y*size[1]/2, z*size[2]/2)


def frame(i):
    c = road[i%len(road)].astype(float)
    delta = road[(i+2)%len(road)]-road[(i-2)%len(road)]
    return c, math.atan2(delta[2],delta[0])


def check_clearance(label, center, along, away, half, front, back):
    # Test the full oriented footprint against every road station. A support
    # clear of its own bend can still cut across another part of the lap.
    def clearance(points):
        delta = points-center
        u, v = delta@along, delta@away
        return np.hypot(np.maximum(0,abs(u)-half), np.maximum(0,np.maximum(front-v,v-back)))
    road_gap = clearance(road) - np.linalg.norm(rows[:,4]-rows[:,0],axis=1)*.5
    if road_gap.min() < 2 or clearance(pit).min() < 5:
        raise ValueError(f'{label} obstructs road at station {road_gap.argmin()} or pit lane')


from race_detail import RaceDetail

detail = RaceDetail(world, box, beam, quad, uv_quad, axis)


def stand(i, side, width, setback, pits=False):
    center,yaw = frame(i)
    f,r = axis(yaw)
    r *= side
    o = center + r*setback
    check_clearance(f'Stand {i}', o, f, r, width/2 + .5, -1, 16 if pits else 13.2)
    if pits:
        detail.pit(o, f, r, width, yaw, 3)
        # Garage bays, service openings and three stepped hospitality terraces.
        box('Concrete',o+r*8+Y*5,(width,12,16),yaw)
        for k in range(3):
            box('Glass',o+r*(k*.35)+Y*(1.7+3.6*k),(width,3.1,1.2),yaw)
            box('Canopy',o+r*6+Y*(3.48+3.6*k),(width+1,.4,17),yaw)
        for j in np.arange(-width/2,width/2,6):
            box('Steel',o+f*j+Y*5,(.23,11,1.5),yaw)
            box('Teal' if j%3 else 'Pink',o+f*(j+3)+Y*3.1-r*.73,(5.8,.42,.25),yaw)
            box('Shade',o+f*(j+3)+Y*1.25-r*.65,(5.24,2.9,.18),yaw)
        return
    for j in range(14):
        box('Shade',o+r*(.92*j)+Y*(.54*j+.8),(width,.58,1),yaw)
    # Tiered rows and aisles preserve parallax from the trackside cameras.
    sections = round(width/16)
    for k in range(sections):
        left = width*(k/sections-.5)+.55
        right = width*((k+1)/sections-.5)-.55
        for j in range(14):
            a = o+r*(.92*j-.12)+Y*(.54*j+1.05)
            detail.spectators(a, f, r, left, right)
        for end in [left,right]:
            beam('Steel',o+f*end+Y*2,o+f*end+r*12+Y*9,.06)
    for u in np.linspace(-width/2,width/2,int(width/9)+1):
        p = o+f*u
        beam('Steel',p+r*12-Y,p+r*13+Y*14,.25)
        beam('Steel',p+r*13+Y*13,p-r*2+Y*11,.22)
        beam('Steel',p+r*13+Y*10,p+r*5+Y*12,.16)
    box('Canopy',o+r*6+Y*13.2,(width+1,.28,17),yaw)
    box('Teal',o-r*2.45+Y*13.48,(width+1,.63,.17),yaw)


for j in [-72,-28,16,60]:
    stand(j, -1, 86, 16)
for j in [-66,-24,18]:
    stand(j, 1, 82, 23, True)
for j,s in [(180,1),(320,1),(510,1),(662,1),(884,-1),(1010,-1),(1190,1),(1450,1),
            (1590,-1),(1830,-1),(2080,-1),(2250,1),(2470,-1)]:
    stand(j,s,62,21)

for j in [65,258,461,635,832,1100,1290,1485,1695,1970,2215,2545]:
    c,yaw=frame(j)
    f,r=axis(yaw)
    for s in [-1,1]:
        support = c+s*r*(20.5 if s==1 and j==65 else 13)
        check_clearance(f'Gantry {j}',support,f,r,.375,-.375,.375)
        box('Steel',support+Y*3.9,(.75,10,.75),yaw)
        if s==1 and j==65:
            box('Steel',c+r*17+Y*7.2,(.65,.65,7),yaw)
    box('Shade', c+Y*7.2, (3.6,2.45,29),yaw)
    for s in [-1,1]:
        a = c+f*s*1.84+Y*6
        quad('Welcome',a+s*r*14,a-s*r*14,a-s*r*14+Y*2.4,a+s*r*14+Y*2.4)

# Multi-sponsor Miami GP race-weekend board runs & FIA red/white Tecpro impact barriers along outer walls
miami_tecpro_ranges = [
    # (start_idx, end_idx, side_idx: 0=left, 1=right) at heavy-braking corner exits & chicanes
    (200, 265, 0),    # Turn 1 outside impact wall
    (1165, 1235, 1),  # Turn 11 hairpin impact wall
    (1585, 1665, 0),  # Turns 14-15 chicane left wall
    (1610, 1675, 1),  # Turns 15-16 chicane right wall
    (2275, 2360, 1),  # Turn 17 back-straight heavy-braking hairpin wall
]
miami_tecpro_set = set()
for s0, s1, side_idx in miami_tecpro_ranges:
    for idx_t in range(s0, s1):
        miami_tecpro_set.add((idx_t % len(road), side_idx))

for side, edge in enumerate(wall_edges):
    inward = road - edge
    inward[:, 1] = 0
    inward_u = inward / np.maximum(1e-5, np.linalg.norm(inward, axis=1))[:, None]
    top = edge + .25 * inward_u - Y * .034
    for i in range(len(road)):
        if side and pit_tree.query(top[i, [0, 2]])[0] < 4:
            continue
        a, b = top[i], top[(i + 1) % len(road)]
        if (i, side) in miami_tecpro_set:
            # 3D chunky red/white FIA Tecpro block run hugging inner face of concrete wall
            f_a = a + inward_u[i] * .58
            f_b = b + inward_u[(i + 1) % len(road)] * .58
            u0, u1 = (i % 4) * .5, (i % 4 + 1) * .5
            if side:
                uv_quad('Tecpro', f_b - Y * 1.06, f_a - Y * 1.06, f_a, f_b, u0, u1, 0.0, 1.0)
            else:
                uv_quad('Tecpro', f_a - Y * 1.06, f_b - Y * 1.06, f_b, f_a, u0, u1, 0.0, 1.0)
            uv_quad('Tecpro', f_a, f_b, b, a, u0, u1, 0.0, 0.14)
            continue
        section = (i // 48 + side * 2) % 6
        if section >= 4:
            continue
        if side:
            a, b = b, a
        u = (i % 8 if not side else 7 - i % 8) / 8.0
        v0 = section * 0.25 + 0.004
        v1 = (section + 1) * 0.25 - 0.004
        batches['MiamiSponsors'].append(([a - Y * 1.06, b - Y * 1.06, b, a],
                                         [[u, v1], [u + 1.0 / 8.0, v1], [u + 1.0 / 8.0, v0], [u, v0]]))

# FIA 150 / 100 / 50 m braking marker boards approaching Miami T1, T11, and T17
for apex_i, side_s in ((196, -1), (1160, 1), (2272, 1)):
    for panel_idx, back_stations in enumerate((75, 50, 25)):
        bi = (apex_i - back_stations) % len(road)
        c, yaw = frame(bi)
        f_b, r_b = axis(yaw)
        hw = np.linalg.norm(rows[bi, 4] - rows[bi, 0]) * .5
        p = c + r_b * side_s * (hw + 4.8)
        if pit_tree.query(p[[0, 2]])[0] < 4.5:
            continue
        box('Steel', p + Y * 1.45, (.09, 2.9, .09), yaw)
        box('Shade', p + Y * 2.4 + f_b * .04, (.06, 1.02, 1.18), yaw)
        u0, u1 = panel_idx / 3.0 + 0.005, (panel_idx + 1) / 3.0 - 0.005
        fc = p + Y * 2.4 - f_b * .02
        uv_quad('BrakeBoards', fc - r_b * .56 - Y * .48, fc + r_b * .56 - Y * .48,
                fc + r_b * .56 + Y * .48, fc - r_b * .56 + Y * .48, u0, u1, 0.02, 0.98)

# Rectangular bowl, four open corners, roof ribs, towers and suspension cables.
center = np.array([-150.,0,131.])
yaw = .548
f,r = axis(yaw)
box('Turf',center+Y*.2,(121,.7,62),yaw)
for j in range(-50,51,10):
    box('Canopy',center+f*j+Y*.56,(.25,.02,54),yaw)
for x,z,half,span,rotation in [(f,r,88,250,yaw),(r,f,112,186,yaw+math.pi/2)]:
    for s in (-1,1):
        c = center+z*half*s
        box('Concrete',c+Y*13,(span,28,21),rotation)
        for k in range(4):
            box('Glass',c+Y*(7+k*5.2)+z*11*s,(span,3.7,.8),rotation)
            box('Canopy',c+Y*(9+k*5.2)+z*11*s,(span,.4,2),rotation)
        for u in np.arange(-span/2,span/2,7.5):
            box('Steel',c+x*u+Y*13+z*11*s,(.5,28,1),rotation)
            beam('Steel',c+x*u+Y*26+z*8*s,c+x*u+Y*38-z*31*s,.5)
        box('Canopy',c-z*s*10+Y*38,(span+4,1.7,69),rotation)
        for u in np.arange(-span/2+6,span/2,12):
            a = c+x*u+z*11.7*s
            beam('Canopy',a+Y*3,a+x*5+Y*26,.38)
            beam('Canopy',a+Y*3,a-x*5+Y*26,.38)
            beam('Steel',a+Y*39+z*12*s,a+Y*39-z*54*s,.26)
        for k in range(11):
            box('Teal',c-z*s*(10+k*2.47)+Y*(26-k*2.15),(span-37,2.2,2.55),rotation)
for x in [-1,1]:
    for z in [-1,1]:
        c = center+f*x*99+r*z*68
        box('Canopy',c+Y*29,(3.7,62,3.7),yaw)
        for t in [-1,1]:
            beam('Steel',c+Y*59,c+f*t*68+Y*39,.55)
            beam('Steel',c+Y*59,c+r*t*39+Y*39,.55)

# Five-deck MSC Yacht Club in the marina between turns 5 and 9.
water = np.array([-625., .48, 255.])
f, r = axis(0)
for k in range(5):
    h = k * 3.03
    length, width = 80.5-6*k, 29.2-2.6*k
    p = water+Y*h+f*(k*1.7)
    box('NavyHull' if k == 0 else 'Pilothouse',p+Y*1.25,(length-14,2.6,width-7))
    box('Gelcoat',p+Y*2.79,(length-9,.52,width))
    for side in [-1,1]:
        out = side*r
        front = p + out*(width*.5-.55)
        for j in np.arange(-length/2+6,length/2-4,4):
            a = front+f*j
            beam('Gelcoat',a-out*1.22,a-out*2.42+Y*3.04,.18)
            beam('Chrome',a+Y*3,a+Y*4.11,.062)
        box('Chrome',front+Y*4.1,(length-9,.07,.07))
        detail.spectators(front+Y*3.06-out*.44,f,-out,-length*.5+5,length*.5-5)
        # Bow flares out from the dark hull to the deck lip.
        a = p-f*(length*.5-4.5)
        b = a+out*(width*.5)
        tip = a-f*5.4
        quad('Gelcoat',b+f*1.1-out*2.6,tip+f*4,tip+Y*2.85,b+Y*2.85)
        quad('Gelcoat',a+Y*3.05,b+Y*3.05,tip+Y*3.05,tip+Y*3.05-f*.1)
for j in range(5):
    detail.yacht(water + [18*(j-2),0,20.1], 0, 15, j)
for side in [-1,1]:
    box('Deck',water+r*side*25,(97,.55,2.2))
    box('Deck',water+f*side*47,(2.2,.55,50))
for j in range(-3,4):
    o = water+f*(8*j+6)+Y*15.2
    beam('Steel',o,o+Y*2.61,.11)
    for k in range(8):
        a,b = [axis(t*math.pi/4)[0] for t in [k,k+1]]
        quad('Canopy',o+a*3.5+Y*2.22,o+b*3.5+Y*2.22,o+b*.14+Y*2.73,o+a*.14+Y*2.73)

# Two elevated carriageways to the east of the paddock.
for x in [777,814]:
    box('Concrete',[x,9,110],(20,1.6,1180),-.04)
    for j in range(-490,640,54):
        pier = np.array([x+(j-110)*.04,3.5,j])
        check_clearance(f'Overpass {j}',pier,*axis(0),2,-2,2)
        box('Concrete',pier,(4,11,4))
        box('Concrete',pier+Y*4,(18,1.6,3.4),-.04)
        for side in [-1,1]:
            a = pier+Y*7+np.array([side*9.55,0,0])
            beam('Steel',a,a+Y*8,.15)
            beam('Steel',a+Y*8,a+Y*8.45-np.array([side*2.,0,0]),.18)
    for side in [-1,1]:
        box('Concrete',[x+side*9.84,10.24,110],(.39,.98,1180),-.04)
    for dx in range(-8,9,4):
        box('Steel',[x+dx,7.8,110],(.42,1.,1180),-.04)

# Place low-detail props as repeated scene nodes. Keep them clear of track
# loops that come close together and keep the stadium interior clear.
placements = defaultdict(list)
def place(key,p,yaw=0,scale=1):
    placements[key].append([round(float(v),4) for v in (*p,yaw,scale)])


for i in range(0,len(road),7):
    c,yaw = frame(i)
    _,right = axis(yaw)
    sign = -1 if i%2 else 1
    p = c+right*sign*rng.uniform(29,53)
    p[1] -= .86
    if np.linalg.norm(p-water) < 56 or spatial.query(p[[0,2]])[0] < 23 or np.linalg.norm(p-center)<129 or pit_tree.query(p[[0,2]])[0]<7:
        continue
    if i%3 == 0:
        place('Island',p,yaw,rng.uniform(1.5,2.75))
    else:
        # Date palms with bowed fronds and a ring of older leaves below.
        h = rng.uniform(7,14)
        tip = p+Y*h+right*rng.uniform(-1.1,1.1)
        beam('PalmBark',p-Y,tip,.38)
        for j in range(11):
            a,b = axis(j*2.4+yaw)
            reach = rng.uniform(2.5,4.6)
            def frond(t):
                return tip+a*t*reach+Y*(math.sin(t*math.pi)*1.42+t*(j%3-1)*1.47)
            for k in range(4):
                v = frond(k/4)
                w = frond((k+1)/4)
                d = .62
                batches['Leaf'].append(([v-b*d,v+b*d,w+b*d,w-b*d],
                                         [[0,1-k/4],[1,1-k/4],[1,.75-k/4],[0,.75-k/4]]))
    if i%4==0:
        place('Hedge',p+right*4+Y*.25,yaw,2.4)

for i in range(0,len(road),62):
    c,yaw=frame(i)
    _,right=axis(yaw)
    p=c+right*15
    if spatial.query(p[[0,2]])[0] > 12 and pit_tree.query(p[[0,2]])[0]>6:
        place('Lamp',p-Y*.66,yaw,1.91)

# Service tents and vegetation behind the barriers. The repeated canopy and
# frames are batched by material like the rest of the buildings.
for i in range(0,len(road),41):
    c,yaw = frame(i)
    f,r = axis(yaw)
    r *= 1 if i%2 else -1
    p = c+r*52-Y*.6
    if np.linalg.norm(p-water) < 62 or spatial.query(p[[0,2]])[0] < 39 or np.linalg.norm(p-center)<170 or pit_tree.query(p[[0,2]])[0]<16:
        continue
    for j in range(-2,3):
        tree = p+f*j*7+r*rng.uniform(15,30)
        if spatial.query(tree[[0,2]])[0]>32:
            place('Island',tree,rng.uniform(-3,3),rng.uniform(2.4,4.3))
    if i%3==0:
        continue
    for j in [-1,0,1]:
        o = p+f*j*8
        apex = o+Y*6
        corners = [o+f*4*u+r*4*v+Y*3.2 for u,v in [(1,1),(-1,1),(-1,-1),(1,-1)]]
        for k,a in enumerate(corners):
            b = corners[(k+1)%4]
            beam('Steel',a-Y*4,a,.11)
            quad('Canopy',a,b,apex+(b-o)*.04,apex+(a-o)*.04)
            quad('Canopy',a-Y*.48,b-Y*.48,b,a)
for i in [14, 48, 172, 966, 1224, 1398, 1920, 2136, 2560]:
    c,yaw=frame(i)
    f,r=axis(yaw)
    for j in [-1,0,1]:
        place('Blocks',c+f*j*2.4-r*14-Y*.3,yaw,1.5)
    place('PaddockFence',c-r*16-Y*.4,yaw,1.4)

# Break up the flat skyline with the perimeter tree belts. Keep the
# marina, stadium, turn-off loops and carriageways clear.
for j in range(0,len(road),12):
    c,yaw = frame(j)
    f,r = axis(yaw)
    for side in [-1,1]:
        p = c + side*r*rng.uniform(76,145)
        if (np.linalg.norm(p-center)<166 or np.linalg.norm(p-water)<59
                or spatial.query(p[[0,2]])[0]<46 or 757<p[0]<839):
            continue
        p[1] = -1.2
        place('Island',p,rng.uniform(-3,3),rng.uniform(2.8,4.7))

# Glazed hospitality suites, trackside balconies and sail awnings.
for j, side in [(283,-1),(435,1),(545,1),(850,-1),(944,-1),(1160,-1),
                (1330,-1),(1520,-1),(1810,1),(2160,1),(2400,1)]:
    c,yaw = frame(j)
    f,r = axis(yaw)
    r *= side
    o = c + r*36
    if (spatial.query(o[[0,2]])[0]<32 or np.linalg.norm(o-center)<165
            or np.linalg.norm(o-water)<85 or 720<o[0]<859):
        continue
    box('Pilothouse',o+r*8+Y*3.9,(49,9,12),yaw)
    for level in range(3):
        a = o+Y*(.54+4.05*level)
        box('Canopy',a+r*6,(51,.42,17),yaw)
        detail.spectators(a+Y*.23-r,f,r,-24,24)
        box('Steel',a+Y*1.24-2*r,(50,.065,.065),yaw)
    for u in range(-24,25,6):
        a = o+u*f
        beam('Canopy',a-Y,a+Y*9,.24)
        beam('Steel',a+Y*6,a+Y*8.5-r*2.45,.14)

# Tree belts around the campus. Overlapping strips at different depths
# complement individual trees, which retain close-up parallax.
world.mat('PerimeterTrees',diffuse=Path(__file__).parent/'Venue/Textures/Florida.png',mask=True)
for a,b in [((-972,-339),(905,-312)),((-976,556),(914,633)),
            ((-867,-348),(-881,522)),((901,-303),(910,662)),
            ((-775,-264),(743,-232)),((-782,441),(72,534)),
            ((-815,-284),(-800,420)),((419,474),(891,237)),
            ((-637,69),(-320,80)),((242,56),(637,97))]:
    start = np.array([a[0],-2.7,a[1]])
    end = np.array([b[0],-2.7,b[1]])
    count = max(2,int(np.linalg.norm(end-start)/61))
    for j in range(count):
        u = (end-start)/count
        p = start+u*(j-.04)
        q = p+u*1.08
        if min(spatial.query(t[[0,2]])[0] for t in [p,(p+q)*.5,q]) < 42:
            continue
        h = Y*rng.uniform(17,25)
        if j%2:
            p,q = q,p
        quad('PerimeterTrees',p,q,q+h,p+h)

# Blue hull stripe below the public deck.
for x in [-1,1]:
    o = water+np.array([x*33.,0,0.])
    for z in [-1,1]:
        a = o+np.array([0,5.57,z*13.5])
        b = a-np.array([x*33,0,0])
        quad('NavyHull',a,b,b+Y*.57,a+Y*.57)
# Spectator banks and hospitality kiosks beyond the high-speed approach.
for j,side in [(95,-1),(391,-1),(605,1),(717,1),(799,1),(949,-1),(1060,-1),
               (1230,-1),(1350,1),(1885,-1),(1977,-1),(2192,-1),(2308,-1),(2390,-1)]:
    c,yaw = frame(j)
    f,r = axis(yaw)
    r *= side
    p = c+r*28
    if (np.linalg.norm(p-center)<162 or np.linalg.norm(p-water)<63
            or spatial.query(p[[0,2]])[0]<25 or pit_tree.query(p[[0,2]])[0]<12):
        continue
    for k in range(7):
        a = p+r*(k*.88)+Y*(1.4+k*.55)
        box('Shade',a-Y*.4,(34,.64,1),yaw)
        detail.spectators(a,f,r,-16.5,16.5)
    for k in range(-16,17,8):
        a = p+f*k+r*6
        beam('Steel',a-Y*2,a+Y*9.25,.22)
        beam('Steel',a+Y*7.25,a+Y*9-r*6,.15)
    box('Canopy',p+r*3+Y*9.25,(35,.31,10),yaw)
    box('Teal',p-r*2+Y*9.25,(35,.64,.17),yaw)

# Basis locators allow Unreal's importer to detect the active glTF axis conversion.
for key,p in [('BasisEast',[10,0,0]),('BasisSouth',[0,0,10])]:
    world.mat(key)
    box(key,p,(.1,.1,.1))

for key,quads in batches.items():
    pos,uv=map(np.array,zip(*quads))
    n=np.cross(pos[:,1]-pos[:,0],pos[:,2]-pos[:,0])
    n/=np.maximum(1e-8,np.linalg.norm(n,axis=1)[:,None])
    indices=np.arange(len(quads))[:,None]*4+np.array([0,1,2,0,2,3])
    world.mesh(key,[world.primitive(pos.reshape(-1,3),n.repeat(4,axis=0),uv.reshape(-1,2),indices,key)])


def scenery(key,slug,mesh_index,limits):
    folder = SRC/slug
    source=json.loads((folder/(slug+'.gltf')).read_text())
    buf=(folder/source['buffers'][0]['uri']).read_bytes()
    pieces=[]
    for j,pr in enumerate(source['meshes'][mesh_index]['primitives']):
        mat=source['materials'][pr['material']]
        def texture(entry):
            if not entry:
                return None
            return folder/source['images'][source['textures'][entry['index']]['source']]['uri']
        base=texture(mat['pbrMetallicRoughness'].get('baseColorTexture'))
        mid=key+str(j)
        world.mat(mid,diffuse=base,normal=texture(mat.get('normalTexture')) if key in ('Blocks','Lamp') else None)
        pos,norm,uv=[unpack(source,buf,pr['attributes'][k]) for k in ('POSITION','NORMAL','TEXCOORD_0')]
        tri=unpack(source,buf,pr['indices']).reshape(-1,3)
        limit=limits[min(j,len(limits)-1)]
        if key == 'Island' and j == 1:
            # Edge collapse leaves isolated foliage almost invisible. Sample
            # complete leaves and enlarge them to retain projected canopy area.
            graph = coo_matrix((np.ones(tri.size), (tri.flatten(),tri[:,[1,2,0]].flatten())),
                               shape=(len(pos),len(pos)))
            count,labels = connected_components(graph,directed=False)
            group = labels[tri[:,0]]
            sizes = np.bincount(group,minlength=count)
            order = rng.permutation(count)
            keep = order[np.cumsum(sizes[order]) <= limit]
            selected = tri[np.isin(group,keep)]
            ids,tri = np.unique(selected.flatten(),return_inverse=True)
            pos,norm,uv = pos[ids],norm[ids],uv[ids]
            labels = labels[ids]
            sums = np.zeros((count,3))
            np.add.at(sums,labels,pos)
            centers = sums[labels]/np.bincount(labels)[labels,None]
            pos = centers+(pos-centers)*min(12, math.sqrt(len(group)/len(selected)))
        elif len(tri)>limit:
            points,faces=fast_simplification.simplify(pos,tri,target_count=limit)
            if len(faces) > limit*2:
                # Disconnected leaves cannot be reduced by edge collapse.
                # Keep intact clusters at a deterministic density instead.
                chunks = rng.choice(len(tri)//8,limit//8,replace=False)
                tri=tri[(chunks[:,None]*8+np.arange(8)).flatten()]
                ids,tri=np.unique(tri.flatten(),return_inverse=True)
                pos,norm,uv=pos[ids],norm[ids],uv[ids]
            else:
                ids=cKDTree(pos).query(points)[1]
                pos,norm,uv,tri=points,norm[ids],uv[ids],faces
        pieces.append(world.primitive(pos,norm,uv,tri,mid))
    world.mesh(key,pieces)


scenery('Lamp','street_lamp_01',0,[1350,300])
scenery('Blocks','concrete_road_barrier',0,[1100])
scenery('PaddockFence','modular_chainlink_fence',13,[1400])
scenery('Island','island_tree_02',0,[1150,3100,1150])
scenery('Hedge','shrub_01',0,[1300])
(VENUE/'MiamiInstances.json').write_text(json.dumps(placements,indent=1)+'\n')
world.write(VENUE/'MiamiVenue.glb')

# The chassis and wheels have different motion vectors. Keep the wheel
# vertices in axle space so every car can instance the same two meshes.
from miami_wheels import bake_materials, wheel
fleet = GLB()
bake_materials(fleet, TMP)
front = wheel(fleet,.326)
fleet.mesh('Wheel_Front',[front])
fleet.mesh('Wheel_Rear',[wheel(fleet,.405)])
# Hidden templates keep both speed-filtered material instances in the cook.
for name in ('Rolling','Racing'):
    fleet.mesh('Wheel_'+name,[dict(front,material=fleet.materials[name])])
fleet.mat('TailLED',color=(.8,.025,.012),rough=.23)
fleet.doc['materials'][-1]['emissiveFactor'] = [1,.025,.004]
car = (ROOT/'apple/Stint/Resources/Car/car-detail.meshbin').read_bytes()
assert car[:4]==b'CAR1'
cursor = 4
parts=[]
for i,offset in enumerate([(0,0,0),(0,.922,2.181)]):
    n,k=struct.unpack_from('<II',car,cursor)
    cursor+=8
    vertices=np.frombuffer(car,'<f4',n*12,cursor).reshape(-1,12)
    cursor+=48*n
    indices=np.frombuffer(car,'<u2',k,cursor).reshape(-1,3)
    cursor+=2*k
    if i==0:
        # Replace the white bars on the rain light with individual lenses.
        centers = vertices[indices,:3].mean(axis=1)
        indices = indices[~((centers[:,2]>2.404)&(np.abs(centers[:,0])<.05))]
    parts.append(fleet.primitive(vertices[:,:3]+offset,vertices[:,3:6],vertices[:,6:8],indices,'Slick',vertices[:,8:]))

def rain_light():
    pos, norm, uv, indices = [], [], [], []
    for row in range(5):
        for col in range(3):
            center = np.array([.031*(col-1), .283+.037*row, 2.406])
            for i in range(10):
                a = i*math.pi/5
                c,s = math.cos(a),math.sin(a)
                k = len(pos)
                pos.append(center+[.012*c,.014*s,0])
                norm.append([.28*c,.28*s,.96])
                uv.append([.5+.5*c,.5+.5*s])
                if i>=2:
                    indices.append([k-i,k-1,k])
    return fleet.primitive(np.array(pos),np.array(norm),np.array(uv),np.array(indices),'TailLED')

from fleet_detail import hardware
parts.append(hardware(fleet))
led = rain_light()
# Vary the surface response independently of paint colour. Match the material
# swatches used in the native livery atlas, including the polished exhaust.
from PIL import Image
orm=np.full((512,512,3),[255,77,59],dtype=np.uint8)
for j,(rough,metal) in enumerate([(75,60),(88,52),(70,66),(132,26),(161,12),(69,232),(82,40),(54,28),(54,68),(26,188),(84,38)]):
    orm[448:,j*32:j*32+32,1:]=[rough,metal]
Image.fromarray(orm).save(TMP/'PaintORM.png')
for atlas in sorted(TMP.glob('[A-Z][A-Z][A-Z].png')):
    key=atlas.stem
    fleet.mat(key,diffuse=atlas,metal=1,rough=1,arm=TMP/'PaintORM.png')
    fleet.mesh('Car_'+key,[dict(part,material=fleet.materials[key]) for part in parts]+[led])
assert len(fleet.doc['meshes'])==26
fleet.write(VENUE/'MiamiFleet.glb')
