# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "scipy==1.18.1", "pillow>=11"]
# ///
"""Bake the near-camera fairing separately so there is only one high-detail cockpit."""
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.interpolate import CubicSpline

from miami_glb import GLB

root = Path(__file__).resolve().parents[2]
work = root / 'build/miami/cockpit'
work.mkdir(parents=True, exist_ok=True)
model = GLB()


def texture(name, rgb):
    path = work / (name + '.png')
    Image.fromarray(np.clip(rgb, 0, 255).astype('uint8')).save(path)
    return path


# A 2-over-2 twill. The resin is nearly smooth, with alternating fibre bundles
# affecting sheen more than colour. The pattern repeats every 96 mm.
y, x = np.indices((512, 512)) / 16
u, v = x+y, y-x
warp = (np.floor(u) - np.floor(v)) % 4 < 2
across = np.where(warp, u, v)
relief = np.sin(np.pi * (across % 1)) ** .6
fiber = np.cos(6*np.pi*across)
value = 24 + 12*warp + 10*relief + 3*fiber
rough = 84 + 22*warp + 13*relief
height = relief*.085 + .005*fiber
dx, dy = (np.roll(height, 1, axis=ax) - np.roll(height, -1, axis=ax) for ax in (1, 0))
rgb = lambda *channels: np.stack(np.broadcast_arrays(*channels), axis=-1)
model.mat('Twill', diffuse=texture('Twill', rgb(value, value+1, value+3)),
          normal=texture('Weave', rgb(128+dx*92, 128+dy*92, 255)),
          arm=texture('TwillORM', rgb(255, rough, 21)), metal=1, rough=1)
model.mat('Titanium', color=(.28, .275, .24), metal=.91, rough=.31)
model.mat('Trim', color=(.009, .011, .014), metal=.16, rough=.27)
model.mat('Seal', color=(.004, .004, .005), rough=.78)
model.mat('Index', color=(.91, .62, .052), rough=.33)
model.mat('Edge', color=(.41, .44, .47), metal=.38, rough=.26)
batches = {name: [] for name in model.materials}


def unit(v):
    return v / np.maximum(1e-12, np.linalg.norm(v, axis=-1, keepdims=True))


def surface(mat, points, uv, outward):
    """A welded grid, smooth derivative normals, a duplicated UV seam only."""
    rows, columns, _ = points.shape
    along = np.gradient(points, axis=0)
    around = np.gradient(points, axis=1)
    if np.allclose(points[:, 0], points[:, -1]):
        around[:, 0] = around[:, -1] = points[:, 1] - points[:, -2]
    normals = unit(np.cross(along, around))
    a = np.arange(rows*columns).reshape(rows, columns)[:-1, :-1].ravel()
    indices = np.vstack([rgb(a, a+columns, a+1), rgb(a+1, a+columns, a+columns+1)])
    if np.sum(normals * outward) < 0:
        normals *= -1
        indices = indices[:, ::-1]
    batches[mat].append((points.reshape(-1, 3), normals.reshape(-1, 3), uv.reshape(-1, 2), indices))


# Measured hard points on the baked tub, in metres from the car origin.
half = np.array([[0,.925,-.796],[.086,.923,-.787],[.17,.92,-.758],
                 [.251,.911,-.707],[.312,.892,-.64],[.353,.862,-.554],
                 [.368,.827,-.462],[.36,.789,-.37],[.337,.747,-.298]])
path = np.vstack((half[:0:-1]*[-1,1,1], half))
arc = np.insert(np.cumsum(np.linalg.norm(np.diff(path, axis=0), axis=1)), 0, 0)
arc -= arc[len(half)-1]
curve = CubicSpline(arc, path)


def section(s):
    direction = unit(curve(s, 1))
    inward = unit(np.cross(direction, [0,1,0]))
    top = unit(np.cross(inward, direction))
    return inward, top


def centerline(s):
    # Offset the fairing over the wider stock rails as they drop down beside
    # the helmet. Keep the nose and the highlights tangent at both transitions.
    inward, top = section(s)
    def ease(start, end):
        t = np.clip((np.abs(s)-start)/(end-start),0,1)
        return (t*t*(3-2*t))[...,None]
    return curve(s) + inward*.032*ease(.17,.35) + top*.026*ease(.22,.49)


def sweep(mat, s, theta, extra=0, lip=False):
    inward, top = section(s)
    if lip:
        center = centerline(s) + top*.039 - inward*.019
        width, height = .057, .0048
    else:
        center = centerline(s)
        width, height = .078, .041
    horizontal = inward * (width + extra)
    vertical = top * (height + extra)
    offset = horizontal[:,None]*np.cos(theta)[:,None] + vertical[:,None]*np.sin(theta)[:,None]
    uv = rgb(s[:,None], theta[None,:]*.055) / .096
    surface(mat, center[:,None]+offset, uv, offset)


ring = np.linspace(0, 2*np.pi, 41)
sweep('Twill', np.linspace(*arc[[0,-1]], 141), ring)
sweep('Trim', np.linspace(-.285,.285,91), np.linspace(0,2*np.pi,17), lip=True)
sweep('Index', np.linspace(-.007,.007,5), ring, .0011)
sweep('Index', np.linspace(-.007,.007,5), np.linspace(0,2*np.pi,17), .0008, lip=True)
for sign in [-1, 1]:
    for at, span, mat, radius in [(.012,.002,'Edge',.001), (.168,.004,'Seal',.0012),
                                   (.191,.040,'Trim',.0016), (.214,.003,'Titanium',.0012)]:
        sweep(mat, sign*np.linspace(at-span/2, at+span/2, 9), ring, radius)
    # Countersunk titanium fasteners with a recessed hex socket.
    for s in [.18,.202]:
        inward, top = section(sign*s)
        tangent = unit(curve(sign*s, 1))
        theta = .69
        axis = unit(np.cos(theta)*inward/.0796 + np.sin(theta)*top/.0426)
        side = np.cross(axis, tangent)
        origin = centerline(sign*s) + np.cos(theta)*inward*.0796 + np.sin(theta)*top*.0426
        for name, r1, r2, depth, sides in [('Seal',.0058,.0049,.0004,24),
                                          ('Titanium',.0049,.0023,.001,24),('Seal',.0024,.0001,.0011,6)]:
            a = np.linspace(0, 2*np.pi, sides+1)
            disk = np.cos(a)[:,None]*side + np.sin(a)[:,None]*tangent
            grid = origin + np.array([r1,r2])[:,None,None]*disk + depth*axis
            surface(name, grid, grid[:,:,:2], axis)

# The centre stanchion widens into the hoop and bolts into the monocoque.
profiles = np.array([[.69,-1.10,.035,.083],[.734,-1.067,.024,.092],
                     [.80,-.993,.018,.098],[.85,-.921,.021,.112],
                     [.882,-.865,.03,.127],[.922,-.828,.066,.099]])
h = np.linspace(.69,.922,42)
z, w, r = CubicSpline(profiles[:,0], profiles[:,1:])(h).T
a = np.linspace(0, 2*np.pi, 33)
offset = rgb(w[:,None]*np.cos(a), 0, r[:,None]*np.sin(a))
surface('Twill', rgb(0,h,z)[:,None]+offset, rgb(h[:,None], a[None,:]*.05)/.096, offset)

# Airfoil mirror stays run from the tub to the underside of each mirror.
for sign in [-1,1]:
    t = np.linspace(0,1,32)
    offset = rgb(0, .009*np.sin(a), .044*np.cos(a))
    mount = rgb(sign*(.254+.402*t), .717+.025*t+.033*t**5, -.844+.024*t)
    surface('Twill', mount[:,None]+offset, rgb(t[:,None]*.4, a[None,:]*.032)/.096, offset)

parts = []
for name, grids in batches.items():
    start, faces = 0, []
    for positions, _, _, triangles in grids:
        faces.append(triangles+start)
        start += len(positions)
    attrs = [np.concatenate(items) for items in list(zip(*grids))[:3]]
    parts.append(model.primitive(*attrs, np.concatenate(faces), name))
model.mesh('MiamiCockpit', parts)
model.write(root/'unreal/Assets/miami/MiamiCockpit.glb')
