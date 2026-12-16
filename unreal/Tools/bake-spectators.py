# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy", "scipy"]
# ///
"""Bake reusable spectator poses and exact seating rows from the final conformed sets."""
from pathlib import Path
import struct
import sys

import numpy as np
from scipy.spatial import cKDTree

from miami_glb import GLB

ROOT = Path(__file__).resolve().parents[2]
GAME = ROOT / "unreal/StintUE5"
sys.path.insert(0, str(GAME / "Scripts/Film"))
from geometry import read_glb


def spectator(glb, pose):
    # Local +Z faces the track. Vertex colours encode garment, skin and
    # accessory masks. The instance material chooses the individual palette.
    points, normals, faces, masks = [], [], [], []
    shirt, skin, jeans, hair, white = (1,0,0), (0,1,0), (0,0,.08), (0,0,.026), (0,0,.81)

    def taper(start, end, width, radius, mask, sides=6):
        a, b = np.asarray(start), np.asarray(end)
        axis = (b-a)/np.linalg.norm(b-a)
        x = np.cross(axis, (0,0,1) if abs(axis[2]) < .9 else (0,1,0))
        x /= np.linalg.norm(x)
        y = np.cross(axis, x)
        base = len(points)
        for k in range(sides):
            theta = 2*np.pi*k/sides
            normal = x*np.cos(theta) + y*np.sin(theta)
            for pos, r in ((a,width), (b,radius)):
                points.append(pos + r*normal)
                normals.append(normal)
                masks.append(mask)
            i, j = base+k*2, base+((k+1)%sides)*2
            faces.extend(((i,j,i+1), (j,j+1,i+1)))
        for k in range(1,sides-1):
            faces.extend(((base,base+2*k+2,base+2*k), (base+1,base+2*k+1,base+2*k+3)))

    lean = [.04,.1,.02][pose]
    taper((0,.51,0),(0,1.04,lean),.16,.205,shirt,8)
    taper((0,1.02,lean),(0,1.18,lean),.088,.065,skin)
    taper((0,1.12,lean+.024),(0,1.33,lean+.03),.085,.112,skin,8)
    taper((0,1.27,lean),(0,1.384,lean),.124,.083,hair if pose==1 else shirt,8)
    if pose != 1:
        taper((0,1.293,lean+.078),(0,1.314,lean+.078),.126,.121,shirt)
    for side in (-1,1):
        hip = side*.097
        knee = (hip,.52,.30)
        ankle = (hip,.105,.32)
        taper((hip,.51,0),knee,.093,.079,jeans)
        taper(knee,ankle,.079,.05,jeans)
        taper(ankle,(hip,.08,.46),.068,.055,white)
        elbow = (side*.245,.79,lean+.18)
        hand = (side*.12,.68,.34)
        if pose==1:
            hand = (side*.097,1.22,lean+.19)
        elif pose==2 and side==1:
            elbow,hand = (.29,1.18,.12),(.31,1.49,.06)
        taper((side*.155,.97,lean),elbow,.08,.061,shirt)
        taper(elbow,hand,.061,.043,skin)
        taper(hand,np.asarray(hand)+(0,.068,.027),.051,.045,skin)
    glb.mesh(f"Spectator{pose}", [glb.primitive(np.array(points), np.array(normals),
             np.zeros((len(points),2)), np.array(faces), "Spectator", np.array(masks))])


def rows(stem, source):
    # Slot zero is the photographed crowd. Use its bottom edges after film
    # elevation correction, including the clipped and reseated Ardennes rows.
    strips = next(groups[0] for name, groups in read_glb(source,stem) if name == "Detail_"+stem)
    triangles, attrs = strips
    assert len(triangles) % 2 == 0
    p = attrs["POSITION"][triangles[::2,:2]]
    road = np.fromfile(ROOT/f"unreal/Assets/{stem.lower()}/{stem}Road.bin", "<f4").reshape(-1,5)
    centre = (road[:,:2] + road[:,2:4])*.5
    mid = p.mean(axis=1)[:,::2]
    _, nearest = cKDTree(centre).query(mid)
    line = p[:,1,::2] - p[:,0,::2]
    heading = np.arctan2(line[:,1],line[:,0])
    front = np.stack((-line[:,1],line[:,0]),axis=1)
    heading += np.pi * (np.sum((centre[nearest]-mid)*front,axis=1)<0)
    packed = np.column_stack((p.reshape(-1,6), heading)).astype("<f4")
    assert np.isfinite(packed).all() and 0 < len(packed) < 20000
    path = GAME/f"Content/StintLand/{stem}Seats.bin"
    path.write_bytes(struct.pack("<4sI",b"SR01",len(packed))+packed.tobytes())
    print(stem,len(packed),"rows")


if __name__ == "__main__":
    model = GLB()
    model.mat("Spectator")
    for variant in range(3):
        spectator(model, variant)
    model.write(ROOT/"build/cinema/art/Grandstand.glb")
    for manifest in sorted((GAME/"Content/FilmRoads").glob("*-track-manifest.json")):
        name = manifest.name.split("-")[0].capitalize()
        rows(name, ROOT/f"build/season-film/sets/Film{name}.glb")
    rows("Spafrancorchamps", ROOT/"build/raidillon/live/Ardennes.glb")
