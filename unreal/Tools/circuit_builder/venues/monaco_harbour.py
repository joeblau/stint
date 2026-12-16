"""Port Hercule berths, in metres east and south in the pinned Monaco frame.

The 2024 IGN ORTHO THR 06 (EPSG:2154) gives the fixed quays and pontoons.
The Monaco Ports 2026 Grand Prix brochure, page 3, supplies the event access
lanes, the tender finger and the floating lounge. Control points are the two
ends of the central mole and its junction with the north quay, the yacht club
wall and the eastern breakwater. The 13-point affine fit to the plan has
3.7 m RMS error. At page height 1790 px cropped 272 px from the top,
x = .40133 u - .01456 v + 233.99 and z = .02764 u + .39538 v - 356.16.
Use the mapped shoreline to refine the fit. The length mix is representative.
There is no manifest of individual vessels in either source.

https://www.ports-monaco.com/monacoportslounge-zonesud-en/Brochure_MPL_Avant_Commission_2026.pdf
https://www.ports-monaco.com/wp-content/uploads/2022/12/livret-ports-monaco-hercule.pdf
https://www.yacht.de/en/yachts/superyachts/harbour-scene-in-a-class-of-its-own-the-most-spectacular-superyachts-at-the-monaco-formula-1-grand-prix/
"""
from __future__ import annotations

from dataclasses import dataclass
import math

import numpy as np
import shapely as sh


@dataclass(frozen=True)
class Mooring:
    name: str
    start: tuple[float, float]
    end: tuple[float, float]
    lengths: tuple[int, ...]
    # Positive turns from the quay direction towards increasing south.
    side: int = 1
    width: float = 0.0  # Floating finger width. Zero denotes a masonry wall.
    sailing: tuple[int, ...] = ()


# Lines on a quay trace the water edge. Lines on a finger trace its centre.
# Lengths in metres run along each line in order. The basin between the east
# and west moles stays clear, as does the route from it to the port entrance.
ROWS = (
    Mooring("Etats-Unis", (83,-205), (267,-231.8),
            (35,39,31,41,44,37,34,45,33,42,49,39,46,61,47)),
    Mooring("Tabac", (78.9,-204.3), (59.6,-167.5), (32,40,34), -1),
    Mooring("Grandstand K", (59.6,-167.5), (48.4,-122), (31,28,30,22), -1),
    Mooring("Grandstand K south", (47.5,-119), (47.5,-77), (28,30,23,24), -1),
    Mooring("Lounge", (269,-232), (286.7,-115.9), (37,33,39,44,46,41,45), -1, 5),
    Mooring("Tender", (350,-232.3), (358.2,-179.5), (26,27,23,28,22), -1, 3.5),
    Mooring("Central mole west", (439,-255.3), (463.5,-132),
            (27,31,35,33,36,39,34,44,49,52)),
    Mooring("Central mole head", (453,-129.9), (458.7,-94.4), (66,), 1),
    Mooring("Central mole east", (469,-249.9), (497.4,-101.1),
            (27,30,35,35,42,38,52,43,48,56,39), -1),
    Mooring("Yacht Club", (528,-266), (609,-288), (24,18,21,16,27,20,23,22,16,18,20), 1, 0, (2,8)),
    Mooring("Outer basin", (630,-294), (684.6,-161),
            (30,33,42,38,41,45,36,41,43,41,38), 1, 0, (1,6)),
    Mooring("Piscine", (151.9,-60.9), (180.1,84.2),
            (34,52,59,46,60,67,62,54,47,38), -1, 0, (1,)),
    Mooring("Piscine extension", (146,-61), (133,-136),
            (29,27,24,21,24,18,23,25), 1, 3, (2,5)),
    Mooring("Small craft", (101,-47), (89,-135),
            (14,13,14,13,15,14,16,13,12,14,13,14), 1, 2, (3,9)),
    Mooring("Antoine I west", (322,195), (289,65),
            (19,21,18,22,19,16,24,23,18,21,25,21,19,17,20,24,21,22), 1, 3.2, (1,4,8,12)),
    Mooring("Antoine I centre", (371,181), (344,82),
            (22,20,21,21,24,23,21,22,24,22,20,26,24), 1, 3.6, (0,3,9)),
    Mooring("Antoine I east", (416,168), (402,110), (18,16,20,23,27,28,29), 1, 3.5),
    Mooring("South mole", (492,27), (506,137), (39,32,26,22,23,20,18,16,17,17,16,15,17)),
)

# Detached floating viewing terrace against the Nouvelle Chicane, connected
# to the two floating fingers. The far end of the tender finger stays open.
LOUNGE = sh.Polygon([(272,-220.7),(312,-226.7),(315.4,-203.5),(275.4,-197.5)])
FAIRWAY = sh.LineString([(256,20),(365,5),(542,-42),(726,-119)]).buffer(15)


def corners(row):
    a, b = np.array(row.start, float), np.array(row.end, float)
    t = (b-a) / np.linalg.norm(b-a)
    return a, b, t, np.array([-t[1], t[0]]) * row.side


def furniture():
    for row in ROWS:
        a,b,_,n = corners(row)
        if row.width:
            d = n * row.width * .5
            yield sh.Polygon([a-d, a+d, b+d, b-d])
    yield LOUNGE
    yield FAIRWAY


def berths(water, exclusion):
    """Return disjoint hulls with full beam inside the mapped harbour."""
    if water is None:
        raise ValueError("Port Hercule requires water polygons")
    restricted = sh.union_all([*furniture(), exclusion])
    occupied = []
    for row in ROWS:
        a,b,t,normal = corners(row)
        first = 36 if row.name == "Lounge" else 0
        pitches = np.asarray(row.lengths)*.25 + 1.05
        available = np.linalg.norm(b-a) - first
        gaps = max(0., (available-pitches.sum())/len(pitches))
        offset = first
        for i, (pitch, length) in enumerate(zip(pitches,row.lengths)):
            anchor = a + t*(offset+(pitch+gaps)/2) + normal*row.width/2
            offset += pitch + gaps
            if offset > available+first+.01:
                break
            stern = anchor + normal * 2.45
            bow = stern + normal * length
            beam = normal[::-1] * [1,-1] * (.125*length)
            # Include the detail model's overhang and railings. Test both
            # vessels against the same clearance envelope on adjacent rows.
            foot = sh.Polygon([stern-beam,stern+beam,bow+beam,bow-beam]).buffer(.22)
            if not water.covers(foot) or restricted.intersects(foot) or any(p.intersects(foot) for p in occupied):
                continue
            occupied.append(foot)
            yield row.name, (stern+bow)*.5, length, math.atan2(*normal), i in row.sailing, foot


def pontoons(prism, tube):
    """Physical dock edges, segmented floats, rubber fenders and mooring posts."""
    for row in ROWS:
        a,b,t,n = corners(row)
        yaw = math.atan2(t[1], t[0])
        centre = (a+b)*.5
        length = np.linalg.norm(b-a)
        def point(d,h,offset=0):
            x,z = centre + d*t + n*offset
            return np.array([x,h,z])
        if row.width:
            prism("NavyHull",point(0,.34),np.array([length,.81,row.width]),yaw)
            prism("Iroko",point(0,.79),np.array([length,.12,row.width-.12]),yaw)
            for side in (-1,1):
                prism("Steel",point(0,.73,side*row.width*.5),np.array([length,.15,.13]),yaw)
        else:
            # Never move the terrain boundary inland towards the track.
            prism("Steel", point(0,.66,.19), np.array([length,2.03,.42]), yaw)
            prism("Gelcoat", point(0,1.73,.19), np.array([length,.14,.47]), yaw)
        h = .85 if row.width else 1.8
        for d in np.linspace(2-length/2,length/2-2,1+int(length/6)):
            e = row.width*.5 if row.width else .37
            tube("NavyHull",point(d,.13,e+.14),point(d,h-.1,e+.14),.26)
            tube("Steel",point(d,h,e-.16),point(d,h+.3,e-.16),.15)
            tube("Steel",point(d-.22,h+.3,e-.16),point(d+.22,h+.3,e-.16),.125)

    # The 2026 floating hospitality lounge on the chicane side.
    angle = math.atan2(-6.,40)
    x,z = LOUNGE.centroid.coords[0]
    along = np.array([math.cos(angle),0,math.sin(angle)])
    across = np.array([-along[2],0,along[0]])
    def pt(u,v,y):
        return np.array([x,y,z])+along*u+across*v
    prism("NavyHull",pt(0,0,.36),np.array([40,.95,23.4]),angle)
    prism("Iroko",pt(0,0,.92),np.array([40,.18,23.4]),angle)
    for u in (-16,-8,0,8,16):
        for v in (-8,8):
            tube("Steel",pt(u,v,1),pt(u,v,4.2),.18)
    prism("Gelcoat",pt(0,0,4.22),np.array([34,.22,17.5]),angle)
    for u in (-12.6,-4.2,4.2,12.6):
        prism("Canvas",pt(u,0,4.44),np.array([8.26,.23,17]),angle)
    # Recessed glass bar and staggered teak banquettes.
    prism("Pilothouse",pt(0,-1,2.28),np.array([20,2.5,5]),angle)
    for u in range(-15,16,5):
        prism("Iroko",pt(u,5.5,1.31),np.array([3.6,.62,1.24]),angle)
        prism("Canvas",pt(u,5.5,1.7),np.array([3.5,.17,1.18]),angle)
    for v in (-10,10):
        for u in range(-15,16,3):
            tube("Steel",pt(u,v,1),pt(u,v,2),.065)
        tube("Steel",pt(-15,v,2),pt(15,v,2),.07)
    # Slim access deck running up to the tender landing.
    prism("NavyHull",pt(39.5,.4,.45),np.array([39,.68,2.6]),angle)
    prism("Iroko",pt(39.5,.4,.86),np.array([39,.15,2.6]),angle)
    for v in (-.8,1.6):
        tube("Steel",pt(20,v,1.77),pt(58,v,1.77),.06)
        for u in range(20,59,4):
            tube("Steel",pt(u,v,.88),pt(u,v,1.77),.06)


def gangway(stern, forward, right, length, floating, tube, face):
    """Stern passerelle, handrails and twin mooring warps."""
    up = np.array([0.,1.,0.])
    h = .85 if floating else 1.8
    dock = stern-2.38*forward
    dock[1] = h+.04
    step = stern+forward*.52
    step[1] = stern[1]+length*.021
    w = right*min(.58,length*.018)
    face("Iroko",dock-w,step-w,step+w,dock+w)
    face("Iroko",dock+w,step+w,step-w,dock-w)
    for s in (-1,1):
        tube("Steel",dock+w*s,step+w*s,.08)
        tube("Steel",dock+w*s,dock+w*s+up*.74,.04)
        tube("Steel",step+w*s,step+w*s+up*.74,.04)
        tube("Steel",dock+w*s+up*.74,step+w*s+up*.74,.035)
        tube("Shade",dock+right*(s*.10*length),stern+forward*.9+right*(s*.064*length)+up*length*.058,.052)
