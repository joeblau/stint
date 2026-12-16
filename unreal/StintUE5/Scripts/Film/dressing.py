"""Additional procedural scenery for the Spa pilot. Dimensions are estimates."""

from collections import defaultdict
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from miami_glb import GLB


# Positions along the lap are lon/lat anchors, not station numbers. The keys are the station labels the
# props were authored at (the pre-W2 SpaSurvey road); the values are the lon/lat of those stations'
# centreline points. stations() projects them onto whatever Road.bin is current, so a regenerated or
# re-anchored centreline moves nothing. On the authoring road the mapping is the identity.
ANCHOR_LL = {
    100: (5.9636193, 50.4458105), 136: (5.9638083, 50.4461803), 147: (5.9640853, 50.446092),
    160: (5.9644133, 50.4459884), 263: (5.9669056, 50.4450547), 279: (5.9672523, 50.4448712),
    290: (5.9674806, 50.444738), 300: (5.9676705, 50.4446052), 328: (5.9681899, 50.4442267),
    336: (5.9683323, 50.4441153), 350: (5.9685882, 50.4439239), 400: (5.9694936, 50.4432356),
    402: (5.9695298, 50.4432081), 410: (5.9696745, 50.4430979), 424: (5.9699279, 50.4429051),
    447: (5.9703473, 50.4425903), 454: (5.9704914, 50.4425046), 457: (5.9705614, 50.4424747),
    466: (5.9707764, 50.4423892), 492: (5.9713794, 50.4421264), 535: (5.9719402, 50.4414568),
    536: (5.9719459, 50.4414393), 544: (5.9719776, 50.441297), 555: (5.9720134, 50.4411006),
    575: (5.9721799, 50.4407599), 580: (5.9722468, 50.4406808), 604: (5.9726054, 50.4403153),
    624: (5.9729022, 50.4400097), 632: (5.9730223, 50.439888), 634: (5.9730517, 50.4398574),
    640: (5.9731394, 50.4397652), 740: (5.9745444, 50.4382116), 772: (5.9748099, 50.4376622),
    832: (5.9752759, 50.4366253), 838: (5.9753224, 50.4365216), 931: (5.9760479, 50.4349151),
    1025: (5.9767853, 50.4332921), 1040: (5.9769029, 50.4330331), 1046: (5.9769499, 50.4329295),
    1071: (5.9771459, 50.4324978), 1080: (5.9772159, 50.4323423), 1095: (5.9773295, 50.4320826),
    1096: (5.9773371, 50.4320653), 1108: (5.9774281, 50.4318575), 1130: (5.9775563, 50.4314726),
    1140: (5.9774915, 50.431301), 1200: (5.976795, 50.4304354), 1202: (5.9768076, 50.4304004),
    1210: (5.976855, 50.4302597), 1240: (5.9770304, 50.4297328), 1280: (5.9764785, 50.4291582),
    1290: (5.9762466, 50.4290563),
}

# Start-light gantry: the start_line anchor of circuits/spafrancorchamps.json (the light gantry on the
# 2024 SPW orthophoto). It spans the track and the pit lane, which is on the right.
START_LL = (5.9650204, 50.44425115)
GANTRY_LOW = 6.35  # truss bottom chord above the road centre, m
GANTRY_FACE = -0.85  # pod faces, metres along the lap from the truss axis (towards the grid)
POD_X = np.linspace(-2.2, 2.2, 5)
LENS_Y = (-1.45, -1.12, -0.79, -0.46)


def start_frame(road, center, origin):
    """Road-centre point, right and ahead unit vectors at the start-light gantry."""
    i = locate(center, origin, *START_LL)
    d = center[(i + 1) % len(center)] - center[i - 1]
    ahead = np.array([d[0], 0.0, d[1]]) / np.hypot(*d)
    return np.array([center[i, 0], road[i, 4], center[i, 1]]), np.cross(ahead, [0.0, 1.0, 0.0]), ahead


def start_lamps(road, center, origin):
    """Centres of the 40 start-light lenses (5 pods x 2 columns x 4 rows) on the dressing gantry. set.py
    writes them as the Temporary_Track_StartLights mesh so the game's start-light material lights them."""
    p, r, f = start_frame(road, center, origin)
    return np.array([p + (x + lx) * r + (GANTRY_LOW + ly) * np.array([0.0, 1.0, 0.0]) + (GANTRY_FACE - 0.19) * f
                     for x in POD_X for lx in (-0.18, 0.18) for ly in LENS_Y]), r, f


def to_xz(origin, lon, lat):
    """Venue metres (+X east, +Z south) of lon/lat (scalars or arrays) for a manifest origin."""
    return (
        (np.asarray(lon, float) - origin["longitude"]) * origin["lonMetersPerDeg"],
        -(np.asarray(lat, float) - origin["latitude"]) * origin["latMetersPerDeg"],
    )


def locate(center, origin, lon, lat, limit=30.0):
    """Nearest station (index into Road.bin) of a lon/lat anchor; the anchors sit on the centreline."""
    x, z = to_xz(origin, lon, lat)
    d = np.hypot(center[:, 0] - x, center[:, 1] - z)
    i = int(np.argmin(d))
    assert d[i] < limit, (lon, lat, float(d[i]))
    return i


def stations(center, origin):
    """{authoring label: current station} for every ANCHOR_LL entry."""
    return {k: locate(center, origin, *ll) for k, ll in ANCHOR_LL.items()}


# Default (Spa) dark-board palette: three diagonal stripes at each end and a bottom bar (sRGB 0-255).
BADGE_PALETTE = {"stripes": ((7, 10, 12), (244, 192, 34), (210, 22, 30)), "bar": (191, 32, 28),
                 "background": (17, 26, 36), "ink": (240, 240, 232)}


def _rgb(c):
    if isinstance(c, str):
        c = c.lstrip("#")
        return tuple(int(c[i:i + 2], 16) for i in (0, 2, 4))
    return tuple(int(v) for v in c[:3])


def badge(dst, text, aspect, key, light=False, palette=None):
    # Original vector-like race signage, with no baked light or shadow. palette: per-venue colours (keys of
    # BADGE_PALETTE, '#RRGGBB' or 0-255 tuples); absent keys keep the default (Spa) palette.
    pal = dict(BADGE_PALETTE)
    pal.update({k: v for k, v in (palette or {}).items() if v is not None})
    stripes = [_rgb(c) for c in pal["stripes"]][:3]
    w, h = int(256 * aspect), 256
    ink = (16, 24, 30) if light else _rgb(pal["ink"])
    canvas = Image.new("RGB", (w, h), (245, 245, 239) if light else _rgb(pal["background"]))
    pen = ImageDraw.Draw(canvas)
    font = ImageFont.truetype(
        "/System/Library/Fonts/Supplemental/DIN Alternate Bold.ttf", int(h * (0.86 if light else 0.77))
    )
    if not light:
        for x in (0, w - h * 2):
            for i, c in enumerate(stripes):
                a = x + i * 105
                pen.polygon([(a, 256), (a + 96, 256), (a + 205, 0), (a + 109, 0)], fill=c)
        pen.rectangle((0, h - 9, w, h), fill=_rgb(pal["bar"]))
    pen.text((w * 0.5, h * 0.45), text, font=font, anchor="mm", fill=ink)
    path = dst / f"{key}.png"
    canvas.save(path)
    return path


def dress(dst, road, center, origin):
    S = stations(center, origin)
    g = GLB()
    rng = np.random.default_rng(623)
    mats = {
        "Steel": ((0.195, 0.205, 0.216), 0.63, 0.69),
        "Iron": ((0.027, 0.033, 0.039), 0.6, 0.48),
        "Cladding": ((0.49, 0.49, 0.442), 0.63, 0.22),
        "Glass": ((0.036, 0.082, 0.104), 0.17, 0.65),
        "Inset": ((0.012, 0.015, 0.017), 0.81, 0.1),
        "Cast": ((0.29, 0.283, 0.245), 0.93, 0.01),
        "Safety": ((0.56, 0.024, 0.012), 0.48, 0.07),
        "Gold": ((0.86, 0.58, 0.021), 0.54, 0.07),
        "Ivory": ((0.76, 0.72, 0.65), 0.72, 0.05),
        "Pine": ((0.044, 0.055, 0.036), 0.96, 0),
        "Pod": ((0.008, 0.009, 0.011), 0.45, 0.2),
        "Lens": ((0.2, 0.012, 0.01), 0.12, 0.0),
        "Led": ((0.018, 0.022, 0.026), 0.28, 0.1),
    }
    for key, (color, rough, metal) in mats.items():
        g.mat(key, color, rough=rough, metal=metal)
    for key, text, ratio in [
        ("Ardennes", "SPA - FRANCORCHAMPS", 11.8),
        ("Wall", "CIRCUIT DE SPA", 9.5),
        ("A150", "150", 1.65),
        ("A100", "100", 1.65),
        ("A50", "50", 1.65),
    ]:
        g.mat(key, diffuse=badge(dst, text, ratio, key, key[1].isdigit()))
    vertical = np.array([0.0, 1.0, 0.0])
    norms = defaultdict(list)
    points = defaultdict(list)

    def unit(v):
        return v / np.linalg.norm(v)

    def quad(m, a, b, c, d):
        n = unit(np.cross(b - a, c - a))
        points[m].extend((a, b, c, d))
        norms[m].extend((n,) * 4)

    def box(key, c, x, y, z):
        for a, b, l in [(x, y, z), (y, z, x), (z, x, y)]:
            quad(key, c - a - b + l, c + a - b + l, c + a + b + l, c - a + b + l)
            quad(key, c + a - b - l, c - a - b - l, c - a + b - l, c + a + b - l)

    def bar(key, a, b, w):
        v = b - a
        ref = vertical if abs(unit(v)[1]) < 0.94 else np.array([1.0, 0, 0])
        x = unit(np.cross(v, ref)) * w * 0.5
        box(key, (a + b) * 0.5, x, unit(np.cross(v, x)) * w * 0.5, v * 0.5)

    def station(i):
        pos = np.array([center[i, 0], road[i, 4], center[i, 1]])
        d = center[i + 1] - center[i - 1]
        ahead = unit(np.array([d[0], 0, d[1]]))
        right = np.cross(ahead, vertical)
        return pos, right, ahead

    def card(m, base, x, y):
        quad(m, base - x + y, base + x + y, base + x - y, base - x - y)

    # Bridge near the start of Kemmel. Double-sided sign skins on latticework,
    # galvanized access platform, independent piers outside the barrier line.
    p, r, f = station(S[838])

    def cube(mat, x, y, z, w, h, l):
        box(mat, p + r * x + vertical * y + f * z, r * w / 2, vertical * h / 2, f * l / 2)

    for side in (-1, 1):
        cube("Cast", side * 13.45, 0, 0, 1.88, 4.4, 3.78)
        for z in (-1.3, 1.3):
            cube("Iron", side * 13.45, 4.02, z, 0.47, 6.55, 0.42)
        for y in np.arange(1, 6.79, 1.27):
            bar(
                "Steel",
                p + side * 13.45 * r + y * vertical - 1.3 * f,
                p + side * 13.45 * r + (y + 1.24) * vertical + 1.3 * f,
                0.15,
            )
        cube("Iron", 0, 6.54, side * 1.38, 28, 0.32, 0.18)
        cube("Steel", 0, 8.9, side * 1.38, 28, 0.155, 0.16)
        card("Ardennes", p + 7.7 * vertical - side * 1.55 * f, side * 13.94 * r, 1.14 * vertical)
        for x in np.arange(-13.6, 14, 1.6):
            bar(
                "Iron",
                p + x * r + 6.55 * vertical + side * 1.3 * f,
                p + (x + 1.42) * r + 8.71 * vertical + side * 1.3 * f,
                0.112,
            )
            cube("Iron", x, 7.75, side * 1.3, 0.092, 2.25, 0.092)
    for x in np.arange(-13.65, 14, 0.91):
        cube("Steel", x, 6.52, 0, 0.105, 0.22, 2.8)
    cube("Iron", 0, 6.73, 0, 27.9, 0.13, 2.97)
    cube("Steel", 0, 8.96, 0, 28.1, 0.09, 3.09)

    # Start-light gantry (SPA-10): a slim steel box truss on two lattice towers over the track and the
    # pit lane, a marshal walkway with handrails, five light pods (two lamp columns each) hanging over
    # the racing line and two LED timing panels, all facing the grid. Replaces the generic box beam,
    # which set.py --live sinks below the terrain.
    p, r, f = start_frame(road, center, origin)
    left, right_x, low, high, depth = -11.6, 20.6, GANTRY_LOW, 7.45, 1.2
    span = right_x - left
    mid = (left + right_x) / 2
    for x in (left, right_x):
        cube("Cast", x, -0.6, 0, 1.7, 1.9, 1.7)
        for dx in (-0.42, 0.42):
            for dz in (-0.42, 0.42):
                cube("Iron", x + dx, (high + 0.6) / 2, dz, 0.13, high + 0.6, 0.13)
        for y in np.arange(0.9, high, 0.95):
            for dz in (-0.42, 0.42):
                cube("Steel", x, y, dz, 0.84, 0.06, 0.06)
                bar("Steel", p + (x - 0.42) * r + y * vertical + dz * f,
                    p + (x + 0.42) * r + (y + 0.95) * vertical + dz * f, 0.05)
            for dx in (-0.42, 0.42):
                cube("Steel", x + dx, y, 0, 0.06, 0.06, 0.84)
    for y in (low, high):
        for dz in (-depth / 2, depth / 2):
            cube("Iron", mid, y, dz, span + 0.9, 0.14, 0.14)
    xs = np.linspace(left + 0.5, right_x - 0.5, 21)
    for k, x in enumerate(xs):
        for dz in (-depth / 2, depth / 2):
            cube("Iron", x, (low + high) / 2, dz, 0.08, high - low, 0.08)
        cube("Steel", x, low, 0, 0.07, 0.07, depth)
        cube("Steel", x, high, 0, 0.07, 0.07, depth)
        if k + 1 < len(xs):
            a, b = (x, xs[k + 1]) if k % 2 == 0 else (xs[k + 1], x)
            for dz in (-depth / 2, depth / 2):
                bar("Steel", p + a * r + low * vertical + dz * f, p + b * r + high * vertical + dz * f, 0.06)
    cube("Steel", mid, high + 0.1, 0, span, 0.05, depth + 0.1)
    for dz in (-depth / 2 - 0.02, depth / 2 + 0.02):
        cube("Steel", mid, high + 1.15, dz, span, 0.05, 0.05)
        cube("Steel", mid, high + 0.65, dz, span, 0.04, 0.04)
        for x in xs[::2]:
            cube("Steel", x, high + 0.62, dz, 0.05, 1.05, 0.05)
    # Light pods over the centre of the track, faces to the approaching grid (-f).
    # The lenses themselves are the Temporary_Track_StartLights mesh written by set.py (start_lamps).
    face = GANTRY_FACE
    cube("Iron", 0, low - 0.12, face + 0.12, 5.6, 0.1, 0.3)
    for x in POD_X:
        cube("Pod", x, low - 0.95, face, 0.78, 1.55, 0.34)
        cube("Iron", x, low - 0.2, face, 0.06, 0.3, 0.06)
        for lx in (-0.18, 0.18):
            for ly in LENS_Y:
                cube("Lens", x + lx, low + ly, face - 0.175, 0.27, 0.27, 0.01)
                cube("Pod", x + lx, low + ly + 0.15, face - 0.24, 0.3, 0.03, 0.12)
    for x in (-6.4, 6.4):
        cube("Led", x, low - 0.7, face, 3.2, 1.05, 0.16)
        cube("Iron", x, low - 0.7, face + 0.1, 3.3, 1.15, 0.06)
        for dx in (-1.2, 1.2):
            cube("Iron", x + dx, low - 0.1, face + 0.1, 0.06, 0.3, 0.06)

    # Two-storey trackside garages stepping down with the old pit straight.
    # Continuous shadow reveals, inset glazing, open bays, guardrails and eaves.
    for start, end, offset in [(S[263], S[279], 18.3), (S[328], S[424], 19.6)]:
        for i in range(start + 2, end, 4):
            p, r, f = station(i)
            p += r * offset
            cube("Cast", 5.2, 0.4, 0, 10.3, 6.6, 8.04)
            cube("Inset", 0.02, 1.74, 0, 0.16, 3.4, 7.61)
            cube("Cladding", 5.0, 4.0, 0, 12.45, 0.6, 8.07)
            cube("Iron", 5.7, 5.67, 0, 9.4, 3.0, 8.04)
            cube("Glass", 0.962, 5.6, 0, 0.13, 2.22, 7.96)
            cube("Cladding", 4.0, 7.3, 0, 13.7, 0.27, 8.06)
            cube("Iron", -2.85, 7.23, 0, 0.18, 0.43, 8.06)
            for z in [-3.9, -1.95, 0, 1.95, 3.9]:
                cube("Steel", 0.86, 5.64, z, 0.16, 2.64, 0.10)
                cube("Iron", -1.02, 4.78, z, 0.046, 1.0, 0.046)
            for y in (4.52, 4.88, 5.23):
                cube("Steel", -1.04, y, 0, 0.052, 0.045, 8.1)
            for z in (-3.85, 0, 3.85):
                cube("Cast", -0.17, 1.67, z, 0.46, 3.9, 0.28)
                bar(
                    "Steel",
                    p + f * z + 0.84 * r + 4.42 * vertical,
                    p + f * z - 2.46 * r + 7.15 * vertical,
                    0.12,
                )
            if (i - start) % 12 == 2:
                cube("Safety", -1.27, 4.03, 0, 0.19, 0.52, 7.94)
            if rng.random() < 0.45:
                cube("Steel", 4.0, 7.83, 0, 2.2, 1.0, 3.1)
    # The crest has a low hospitality block behind the roofed stand.
    for i in range(S[544], S[604], 5):
        p, r, f = station(i)
        p -= 39 * r
        cube("Iron", -6.0, 1.0, 0, 12.0, 11.6, 10.08)
        for y in (1.8, 5.1):
            cube("Glass", 0, y, 0, 0.14, 2.13, 9.88)
            cube("Cladding", 0.25, y - 1.4, 0, 1.0, 0.6, 10.03)
            for z in (-5.0, -2.5, 0, 2.5):
                cube("Iron", 0.12, y, z, 0.12, 2.63, 0.1)
        cube("Cladding", -4.0, 6.95, 0, 12.4, 0.45, 10.2)

    # Marquee gantry signs, braking boards, fence line electronics, camera poles.
    for k in (350, 410, 454, 555, 740, 931, 1025, 1080, 1140):
        p, r, f = station(S[k])
        side = -1 if k in (350, 410, 555, 740, 1025) else 1
        p += side * 14.3 * r
        cube("Cast", 0, -0.36, 0, 0.68, 2.0, 0.68)
        cube("Steel", 0, 3.0, 0, 0.14, 6.6, 0.14)
        cube("Iron", 0, 6.45, 0, 0.46, 0.28, 0.62)
        cube("Cladding", 0, 6.64, 0, 0.48, 0.12, 0.73)
        cube("Iron", -0.25 * side, 5.92, 0, 0.68, 0.1, 0.1)
        cube("Inset", -0.59 * side, 5.83, 0, 0.36, 0.36, 0.42)
    for k, metres in [(1046, 150), (1071, 100), (1096, 50)]:
        p, r, f = station(S[k])
        p -= 9.18 * r
        for x in [-0.49, 0.49]:
            cube("Steel", x, 0.48, 0, 0.06, 1.18, 0.06)
        cube("Iron", 0, 1.13, 0, 1.57, 0.98, 0.09)
        card("A" + str(metres), p + 1.13 * vertical - 0.052 * f, 0.76 * r, 0.46 * vertical)
    # Break up the uniformly lit strip with dark pines, fence posts and
    # narrow, variable-height trunks behind the rails.
    for i in range(S[336], S[1130], 2):
        p, r, f = station(i)
        for side in (-1, 1):
            if S[402] < i < S[536] or S[632] < i < S[1096]:
                x = (12 if i < S[535] else 11.72) * side
                cube("Iron", x, 1.1, 0, 0.071, 4.35, 0.083)
                bar("Iron", p + x * r + 3.27 * vertical, p + (x - 0.27 * side) * r + 3.87 * vertical, 0.071)
    prim = []
    for key, pts in points.items():
        n = len(pts) // 4
        uv = np.tile(np.array([[0.0, 0.0], [1, 0], [1, 1], [0, 1]]), (n, 1))
        tri = np.arange(n)[:, None] * 4 + np.array([[0, 1, 2, 0, 2, 3]])
        prim.append(g.primitive(np.array(pts), np.array(norms[key]), uv, tri, key))
    g.mesh("Dressing", prim)
    g.write(dst / "Dressing.glb")


def understorey(rows, grid, tree, center, road, origin):
    # Fill the visible slope behind the Kemmel barriers and the tree line at
    # Raidillon. Avoid the grandstand footprints, garages and escape areas.
    S = stations(center, origin)
    rng = np.random.default_rng(8203)
    candidates = []
    for i in range(S[300], S[1280], 2):
        for sign in (-1, 1):
            if sign > 0 and i < S[466]:
                continue
            if sign < 0 and S[492] < i < S[634]:
                continue
            if sign < 0 and (S[772] < i < S[832] or S[1040] < i < S[1108]):
                continue
            start = 19 if S[640] < i < S[1095] else 39
            if S[447] < i < S[575]:
                start = 55
            if S[1095] < i < S[1210]:
                start = 48
            if i < S[457]:
                start = 65
            side = road[i, 2:4] - road[i, :2]
            d = np.arange(start, 125, 4.7)
            q = (
                center[i]
                + sign * side / np.linalg.norm(side) * d[:, None]
                + rng.uniform(-1.9, 1.9, (len(d), 2))
            )
            candidates.extend(q)
    q = np.array(candidates)
    dist, j = tree.query(q)
    q = q[(dist >= 18) & (j > S[290]) & (j < S[1290]) & (abs(j - S[838]) > 5)]
    n = int(np.sqrt(len(grid)))
    uv = (q - grid[0, ::2]) * (n - 1) / (grid[-1, ::2] - grid[0, ::2])
    ij = np.clip(uv.astype(int), 0, n - 2)
    u, v = (uv - ij).T
    k = ij[:, 1] * n + ij[:, 0]
    h = (
        grid[k, 1] * (1 - np.maximum(u, v))
        + grid[k + n + 1, 1] * np.minimum(u, v)
        + grid[k + 1, 1] * np.maximum(u - v, 0)
        + grid[k + n, 1] * np.maximum(v - u, 0)
    )
    size = rng.uniform(0.62, 1.45, len(q))
    trees = rng.choice(["SpruceNear", "FirNear", "BroadleafNear"], len(q), p=[0.42, 0.4, 0.18])
    size[trees == "BroadleafNear"] *= 1.88
    width = size * rng.uniform(0.82, 1.28, len(q))
    extra = np.column_stack(
        [q[:, 0], h - 0.85, q[:, 1], rng.uniform(-180, 180, len(q)), width, width, size, np.zeros(len(q))]
    )
    return np.vstack([rows, extra[trees == "SpruceNear"], extra[trees == "FirNear"]]).astype("<f4"), extra[
        trees == "BroadleafNear"
    ].astype("<f4")
