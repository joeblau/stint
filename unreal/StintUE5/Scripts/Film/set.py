# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy", "pyproj", "pillow", "shapely>=2.1"]
# ///
"""Bake the LiveSpa film set (Ardennes.glb, SpaSurvey road, SpaArdennes forest) in the game's metre and station coordinates.

    uv run unreal/StintUE5/Scripts/Film/set.py [--live] [--ground GLB] [--detail GLB] [--land BIN] [--lap-profile JSON]

--live writes the app outputs: Content/SpaSurvey/{Road,Pit,Bank,manifest}, build/raidillon/live/{Ardennes,Dressing}.glb and
Content/StintLand/SpaArdennes.bin (canonical writes: hold STINT_LOCK=ue-project). Without --live the set goes to
build/raidillon. --ground/--detail/--land replace build/cinema/art/Ground.glb, build/cinema/art/VenueDetail.glb and
Content/StintLand/Spafrancorchamps.bin (e.g. --scratch outputs of bake-ground.py/bake-cinema.py for this circuit).

Road profile: SPW MNT LiDAR 2021-2022 over the whole lap, y = h - 368 m (the LiveSpa datum).
    spa-profile.json        the original Eau Rouge - Les Combes samples (authoring stations 100-1240)
    dtm-spw-lap.json        centreline samples every 10 m round the lap (telemetry/.../data/spafrancorchamps/)
Both are lon/lat keyed and projected onto the current centreline; inside the corridor the original samples win,
so the Eau Rouge/Raidillon road is unchanged. Every other position in this file and dressing.py is a lon/lat anchor.
Source: SPW, MNT LiDAR 2021-2022, https://geoportail.wallonie.be/catalogue/a004e570-99d6-4fe5-b83d-49b774409278.html
"""

import argparse
import json
import struct
import sys
from pathlib import Path

import numpy as np
import shapely as sh
from scipy.interpolate import PchipInterpolator
from scipy.ndimage import gaussian_filter1d
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree
from relief import root, dst, road, center, spa

sys.path.insert(0, str(root / "unreal/Tools"))
from miami_glb import GLB, tangents
from circuit_builder.grid_surface import conform_grid, apply_manifest
from geometry import conform, read_glb
from contact_surface import export_contact
from signal_lenses import export_signals
from pit_merge import PitMerge
from dressing import dress, understorey, stations as anchor_stations, locate, to_xz, start_lamps

ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
ap.add_argument("--live", action="store_true")
ap.add_argument("--ground", type=Path, default=root / "build/cinema/art/Ground.glb")
ap.add_argument("--detail", type=Path, default=root / "build/cinema/art/VenueDetail.glb")
ap.add_argument("--land", type=Path, default=root / "unreal/StintUE5/Content/StintLand/Spafrancorchamps.bin")
ap.add_argument("--lap-profile", type=Path,
                default=root / "telemetry/reports/season-2026/data/spafrancorchamps/dtm-spw-lap.json")
args = ap.parse_args()

stem = "Spafrancorchamps"
live = args.live
if live:
    dst = dst / "live"
    dst.mkdir(parents=True, exist_ok=True)
manifest_path = spa / "spafrancorchamps-track-manifest.json"
origin = json.loads(manifest_path.read_text())["origin"]
N = len(road)
stations = np.arange(N)
S = anchor_stations(center, origin)

# ---- Profile -------------------------------------------------------------------------------------------
corridor = json.loads(Path(__file__).with_name("spa-profile.json").read_text())
DATUM = float(corridor.get("datum_m", 368.0))
lo, hi = S[100], S[1240]


def knots(points):
    return np.array([[locate(center, origin, p["lon"], p["lat"]), p["h"]] for p in points], float)


inner = knots(corridor["points"])
assert len(inner) >= 130
samples = [inner]
if args.lap_profile.is_file():
    lap = json.loads(args.lap_profile.read_text())
    outer = knots([p for p in lap["points"] if p["kind"] == "center"])
    samples.append(outer[(outer[:, 0] < lo) | (outer[:, 0] > hi)])
else:
    print("! no lap profile at", args.lap_profile, "- the base road is kept outside the corridor", flush=True)
s, h = np.vstack(samples).T
order = np.argsort(s, kind="stable")
s, h = s[order], h[order]
s, first = np.unique(s, return_index=True)
h = h[first]
full = len(samples) > 1 and len(s) > 300


def ramp(x):
    x = np.clip(x, 0.0, 1.0)
    return x * x * (3.0 - 2.0 * x)


if full:
    # Periodic: one lap of knots on each side, smoothed with wrap-around.
    pchip = PchipInterpolator(np.concatenate([s - N, s, s + N]), np.tile(h, 3))
    target = gaussian_filter1d(pchip(stations), 2.9, mode="wrap")
    weight = np.ones(N)
else:
    target = gaussian_filter1d(PchipInterpolator(s, h)(np.clip(stations, s[0], s[-1])), 2.9)
    weight = ramp((stations - lo) / 36) * ramp((hi - stations) / 38)
delta = (target - DATUM - road[:, 4]) * weight
road[:, 4] += delta
assert abs(np.diff(road[S[147]:S[1200], 4])).max() < 0.38
road.astype("<f4").tofile(dst / (stem + "Road.bin"))
# Bank.bin (stationCount x 12 bytes: leftY, rightY, bank_rad): the edges follow the corrected road height.
bank = None
if (spa / (stem + "Bank.bin")).is_file():
    bank = np.fromfile(spa / (stem + "Bank.bin"), "<f4").astype(float)
    if bank.size == 3 * N:
        bank = bank.reshape(-1, 3)
        bank[:, 0] += delta
        bank[:, 1] += delta
        bank.astype("<f4").tofile(dst / (stem + "Bank.bin"))
    else:
        print("Bank.bin station count mismatch: not written", bank.size // 3, N, flush=True)
        bank = None
print("Profile", "full lap" if full else "corridor", "knots", len(s), "peak grade",
      np.diff(road[S[400]:S[580], 4]).max() / 2, "max correction", abs(delta).max(), flush=True)
tree = cKDTree(center)


def shift(p):
    # Interpolate normal to the centreline. Smoothly damp off the corridor
    # to avoid shearing the surrounding woodland and other sections of track.
    q = p[:, ::2]
    d, j = tree.query(q)
    vec = center[(j + 1) % N] - center[j - 1]
    station = j + np.clip(2 * ((q - center[j]) * vec).sum(1) / (vec * vec).sum(1), -0.6, 0.6)
    return np.interp(station, stations, delta, period=N) * ramp((112 - d) / 80)


lane = np.fromfile(spa / (stem + "Pit.bin"), "<f4").reshape(-1, 4)
lane[:, 1] += shift(lane[:, :3])
merge = PitMerge("spafrancorchamps", N, lane)
if live:
    # Bundle all three inputs next to the corresponding Unreal build. The
    # stock circuit remains usable by tools and older/non-Unreal hosts.
    survey = root / "unreal/StintUE5/Content/SpaSurvey"
    survey.mkdir(exist_ok=True)
    road.astype("<f4").tofile(survey / (stem + "Road.bin"))
    if bank is not None:
        bank.astype("<f4").tofile(survey / (stem + "Bank.bin"))
    else:
        (survey / (stem + "Bank.bin")).unlink(missing_ok=True)
    manifest = json.loads(manifest_path.read_text())
    for camera in manifest["cameras"]:
        for key in ("Position", "Target"):
            pos = camera.get("gltf" + key + "Meters")
            if pos and camera["id"] != "cam-heli":
                pos[1] += float(shift(np.array([pos]))[0])
                camera["ue5" + key + "Cm"] = [100 * pos[j] for j in (0, 2, 1)]
    manifest["elevationSource"] += (" + SPW MNT LiDAR 2021-2022 (full lap)" if full
                                    else " + SPW MNT LiDAR 2021-2022 (Eau Rouge - Les Combes)")

# ---- Buildings kept in the set ---------------------------------------------------------------------------
# The race-week set keeps the pit building and paddock (right of the start/finish straight) and the distant
# village. Reviewed trackside buildings remain alongside the old pit garages and
# crest hospitality block supplied by dressing.py.
PADDOCK_LL = [
    (5.967512, 50.441702), (5.967223, 50.442078), (5.966929, 50.442385), (5.966642, 50.442689),
    (5.966363, 50.443002), (5.966084, 50.443314), (5.965805, 50.443626), (5.965526, 50.443939),
    (5.965247, 50.444251), (5.964967, 50.444563), (5.964687, 50.444875), (5.964406, 50.445187),
    (5.964126, 50.445499), (5.963846, 50.445811), (5.96379, 50.445873), (5.965694, 50.446572),
    (5.96575, 50.446509), (5.96603, 50.446197), (5.966311, 50.445885), (5.966591, 50.445573),
    (5.966871, 50.445262), (5.967154, 50.444947), (5.967434, 50.444633), (5.967713, 50.444321),
    (5.967992, 50.444008), (5.96827, 50.443697), (5.968549, 50.443384), (5.968802, 50.443117),
    (5.969096, 50.44281), (5.969706, 50.441754),
]
paddock = np.column_stack(to_xz(origin, *np.array(PADDOCK_LL).T))
VILLAGE_M = 200.0

# SPW ORTHO 2024 and 2026 PRINTEMPS EPSG:3812, matched to Overture footprints.
# Only retain mapped components at these lots, including roofs split into smaller
# pieces. The third column is the local component matching radius in metres.
# Leave the old pit building to dressing.py and keep speculative run-off blocks out.
REVIEWED_LOTS = [
    (5.9675138, 50.4395218,  4),  # SPW PICC 1796892, roof hidden by trees on the ortho
    (5.9694070, 50.4440260,  5),  # Fan shop, endurance paddock
    (5.9687420, 50.4429620,  6),  # Fan shop, Eau Rouge
    (5.9734020, 50.4341200,  6),  # Service hut
    (5.9612290, 50.4298100,  7),  # Campus annex
    (5.9710270, 50.4431690,  7),  # VIRTEX, opened June 2025
    (5.9611130, 50.4292794,  5),  # OSM w175398612@3
    (5.9612512, 50.4317439, 15),  # Karting de Spa-Francorchamps
    (5.9605066, 50.4295942,  6),  # OSM w175398613@2
    (5.9754848, 50.4283702,  6),  # OSM w175370740@3
    (5.9699114, 50.4423572,  7),  # Hotel de l'Eau Rouge
    (5.9628198, 50.4462365, 10),  # OSM w77352259@6
    (5.9630516, 50.4457061,  6),  # OSM w174899901@4
    (5.9700147, 50.4421904, 22),  # Salons de l'Eau Rouge
    (5.9696674, 50.4437616,  5),  # OSM w175054894@1
    (5.9626212, 50.4463399,  7),  # OSM w1509741663@1
    (5.9616536, 50.4293371, 15),  # OSM w1509741669@1
    (5.9614195, 50.4296449, 36),  # Campus Automobile (Forem)
    (5.9587531, 50.4306777,  8),  # OSM w1134057211@1
    (5.9695023, 50.4442216,  5),  # OSM w868882532@3
    (5.9620671, 50.4298449, 11),  # OSM w700261031@2
    (5.9691251, 50.4422043,  8),  # Conciergerie
    (5.9730160, 50.4427717, 10),  # Ancienne douane
    (5.9728780, 50.4429454,  4),  # OSM w175178730@3
    (5.9621342, 50.4472204,  7),  # OSM w297343838@5
]
lot_ll = np.asarray(REVIEWED_LOTS)
lot_xz = np.column_stack(to_xz(origin, lot_ll[:, 0], lot_ll[:, 1]))


def inside(poly, q):
    x, z = q[:, 0, None], q[:, 1, None]
    a, b = poly, np.roll(poly, -1, axis=0)
    cross = ((a[:, 1] > z) != (b[:, 1] > z)) & (x < (b[:, 0] - a[:, 0]) * (z - a[:, 1]) / (b[:, 1] - a[:, 1] + 1e-12) + a[:, 0])
    return cross.sum(1) % 2 == 1


def keep_building(c):
    distance, station = tree.query(c)
    dressed = (station > S[160]) & (station < S[624]) & (distance < 95)
    reviewed = np.any(np.linalg.norm(c[:, None, :] - lot_xz[None, :, :], axis=-1) <= lot_ll[:, 2], axis=1)
    return reviewed | (~dressed & (inside(paddock, c) | (distance > VILLAGE_M)))


def pieces(p, tri):
    """Connected parts (vertices welded at 1 cm) and the xz centroid of each."""
    _, weld = np.unique(np.round(p, 2), axis=0, return_inverse=True)
    weld = weld.ravel()
    t = weld[tri]
    n = weld.max() + 1
    graph = coo_matrix((np.ones(3 * len(t)), (np.r_[t[:, 0], t[:, 1], t[:, 2]], np.r_[t[:, 1], t[:, 2], t[:, 0]])), (n, n))
    _, label = connected_components(graph, directed=False)
    part = label[t[:, 0]]
    k = part.max() + 1 if len(part) else 0
    cen = np.zeros((k, 2))
    np.add.at(cen, part, p[tri].mean(1)[:, ::2])
    return part, cen / np.maximum(np.bincount(part, minlength=k), 1)[:, None]


def asphalt_lines(p):
    """Cross-section probe lines of the race asphalt: environment.py writes S lateral strips of
    (stations + 1) x 2 vertices; the outer vertices of the first and last strips are the road edges."""
    strips, rest = divmod(len(p), 2 * (N + 1))
    if rest == 0 and strips >= 1:
        cells = p.reshape(strips, N + 1, 2, 3)
        return cells[0, :, 0], cells[-1, :, 1]
    # Unknown layout: the Road.bin edges at the film road height.
    y = road[:, 4] - 0.02
    return (np.column_stack([road[:, 0], y, road[:, 1]]), np.column_stack([road[:, 2], y, road[:, 3]]))


art_ground, art_detail = args.ground, args.detail
g = GLB()
for i in range(3):
    g.mat(f"Slot{i}")
# Pit-lane verges: Land_ within 0.6 m outside the pit lane edges stays below lane height + 0.15 m, so no
# embankment overhangs the lane (the pit lane mesh itself is probed below like the race asphalt).
manifest_pit = json.loads(manifest_path.read_text()).get("pit") or {}
pit_hw = 0.5 * float(manifest_pit.get("widthM") or 10.4)
fine = np.linspace(0, len(lane) - 1, 4 * len(lane) - 3)
def pit_verge():
    lane_xyz = np.column_stack([np.interp(fine, np.arange(len(lane)), lane[:, k]) for k in range(3)])
    along = np.gradient(lane_xyz[:, ::2], axis=0)
    along /= np.maximum(np.linalg.norm(along, axis=1), 1e-9)[:, None]
    side = np.column_stack([-along[:, 1], along[:, 0]])
    verge = [np.column_stack([lane_xyz[:, 0] + k * side[:, 0], lane_xyz[:, 1] + 0.25, lane_xyz[:, 2] + k * side[:, 1]])
             for k in (-pit_hw - 0.6, -pit_hw - 0.3, pit_hw + 0.3, pit_hw + 0.6)]
    return np.vstack(verge)
probes = []
dropped = []
facade = None
stats = {"buildings_kept": 0, "buildings_dropped": 0}
structures = []
for source in [spa / (stem + "Venue.glb"), art_ground, art_detail]:
    for name, group in read_glb(source, stem):
        items = []
        for slot, (tri, attrs) in enumerate(group):
            p = attrs["POSITION"].astype(float)
            if live and (name.startswith("Permanent_Buildings_") or name == "Permanent_Roofs"):
                part, cen = pieces(p, tri)
                keep = keep_building(cen)
                if not keep.any():
                    keep[np.argmax(tree.query(cen)[0])] = True  # a mesh must keep a triangle
                if name.startswith("Permanent_Buildings_"):
                    stats["buildings_kept"] += int(keep.sum())
                    stats["buildings_dropped"] += int((~keep).sum())
                    dropped.append(p[np.unique(tri[~keep[part]])])
                tri = tri[keep[part]]
            elif name.startswith("Permanent_Buildings_"):
                dropped.append(p)  # offline set: every facade ledge goes, as before
            if live and name == "Temporary_PedestrianBridges":
                # No structure crosses the racing line at Spa (OSM/Overture); dressing.py owns the Kemmel gantry.
                d, _ = tree.query(p[:, ::2])
                tri = tri[(d[tri] > 25).all(1)] if (d[tri] > 25).all(1).any() else tri[:1]
            if name == "Temporary_Track_StartGantry":
                # The generic box beam gives way to the dressing.py truss gantry (SPA-10). StintLook keeps
                # the base mesh when the replacement is empty, so the beam stays, 30 m under the terrain.
                p[:, 1] -= 30.0
            if name == "Temporary_Track_StartLights":
                if slot == 0:
                    # One quad per lens of the dressing gantry pods, facing the grid; the game lights this mesh.
                    c, r, f = start_lamps(road, center, origin)
                    up = np.array([0.0, 1.0, 0.0])
                    corners = np.array([(-1, -1), (1, -1), (1, 1), (-1, 1)], float) * 0.12
                    p = (c[:, None] + corners[None, :, :1] * r + corners[None, :, 1:] * up - 0.004 * f).reshape(-1, 3)
                    tri = (np.arange(len(c))[:, None] * 4 + np.array([[0, 1, 2, 0, 2, 3]])).reshape(-1, 3)
                    attrs = {"POSITION": p, "NORMAL": np.tile(-f, (len(p), 1)),
                             "TEXCOORD_0": np.tile([[0.0, 1.0], [1, 1], [1, 0], [0, 0]], (len(c), 1)),
                             **({"TANGENT": None} if "TANGENT" in attrs else {})}
                else:
                    p[:, 1] -= 30.0
            assert len(tri) > 0, name
            if name == "Detail_" + stem:
                # Alloy and seat slots contain both the grandstand rails and
                # architectural ledges. Only the stands survive the set change.
                if facade is None:
                    facade = cKDTree(np.vstack(dropped)[:, ::2] if dropped and len(np.vstack(dropped))
                                     else np.full((1, 2), 1e9))
                if slot != 0:
                    assert len(p) % 4 == 0
                    # bake-cinema.py projects parapets 0.31 m from the
                    # original wall endpoints. Test all four corners before
                    # displacement so nearby stand railings remain in place.
                    d, _ = facade.query(p[:, ::2])
                    keep = (d.reshape(-1, 4).max(1) > .32).repeat(4)
                    tri = np.cumsum(keep)[tri[keep[tri].all(1)]] - 1
                    attrs = {k: a[keep] for k, a in attrs.items()}
                    p = p[keep]
                    print("Detail slot", slot, "vertices", len(p), "removed", (~keep).sum())
            if name in ("Temporary_Track_StartGantry", "Temporary_Track_StartLights"):
                pass  # placed on the corrected road above
            elif name == "Permanent_Water":
                # Water stays flat: each body moves rigidly by its median shift.
                part, _ = pieces(p, tri)
                dy = np.zeros(len(p))
                for k in np.unique(part):
                    v = np.unique(tri[part == k])
                    dy[v] = np.median(shift(p[v]))
                p[:, 1] += dy
            else:
                p[:, 1] += shift(p)
            if live and name in ("Temporary_Grandstands", "Permanent_Roofs"):
                # Use only retained faces. The unreferenced vertices still
                # include buildings culled from the live set.
                faces = sh.polygons(p[tri][:, :, [0, 2]])
                structures.append(sh.union_all(faces[sh.area(faces) > .04]))
            merge.update(name, p, tri)
            if name == "Permanent_Track_PitLane":
                probes.append(pit_verge())
            normals = attrs["NORMAL"]
            uv = attrs["TEXCOORD_0"]
            if name in ["Permanent_Track_Asphalt", "Permanent_Track_PitLane", "Shoulder_" + stem]:
                # Shoulder_: only the inner-edge column (uv.u = metres from the road edge == 0). bake-ground
                # already holds Land_ under the shoulder and its draped outer edge, and shift() moves both
                # together; probing the outer edge and the skirts would push Land_ under them and open a gap.
                probes.append(p[uv[:, 0] < 1e-3] if name.startswith("Shoulder") else p)
                if not name.startswith("Shoulder"):
                    if name.endswith("Asphalt"):
                        a, b = asphalt_lines(p)
                    else:
                        lines = p.reshape(-1, 2, 3)
                        a, b = lines[:, 0], lines[:, -1]
                    t = np.linspace(0, 1, 12)[None, :, None]
                    probes.append(((1 - t) * a[:, None] + t * b[:, None]).reshape(-1, 3))
            if name.startswith("Land_"):
                conform(p, tri, np.vstack(probes))
                grid = p.copy()
            if name.startswith(("Permanent_Track_", "Land_", "Shoulder_")):
                a, b, c = p[tri].transpose(1, 0, 2)
                normal = np.zeros_like(p)
                for idx in tri.T:
                    np.add.at(normal, idx, np.cross(b - a, c - a))
                normal[(normals * normal).sum(1) < 0] *= -1
                lengths = np.linalg.norm(normal, axis=1)
                good = lengths > 1.0e-8
                normals[good] = normal[good] / lengths[good, None]
            prim = g.primitive(p, normals, uv, tri, "Slot" + str(slot), attrs.get("COLOR_0"))
            if "TANGENT" in attrs:
                prim["attributes"]["TANGENT"] = g.accessor(tangents(p, normals, uv, tri))
            items.append(prim)
        g.mesh(name, items)
g.write(dst / "Ardennes.glb")
paint = conform_grid(dst / "Ardennes.glb", road, source=spa / (stem + "Venue.glb"),
                     cid="spafrancorchamps", origin=origin)
if live:
    apply_manifest(manifest, paint)
    lane.tofile(survey / (stem + "Pit.bin"))
    manifest["pitMerge"] = merge.report
    (survey / manifest_path.name).write_text(json.dumps(manifest, indent=2) + "\n")
print("Set", stats, flush=True)
export_contact(dst / "Ardennes.glb", survey if live else dst, stem)
export_signals(dst / "Ardennes.glb", survey if live else dst, stem, road.astype("<f4"))
instances = bytearray(args.land.read_bytes())
offset = 4
corrected = bytearray(b"SL01")
pines, leaves = understorey(np.empty((0, 8)), grid, tree, center, road, origin)
if structures:
    # Keep trees, including the newly scattered understorey, clear of the
    # seats and walls. Leave the mapped forest around removed lots intact.
    tree_exclusion = sh.union_all(structures).buffer(1.5)
    sh.prepare(tree_exclusion)
assert instances[:4] == b"SL01"
while offset < len(instances):
    name, n = struct.unpack_from("<16sI", instances, offset)
    offset += 20
    rows = np.frombuffer(instances, "<f4", n * 8, offset).reshape(n, 8)
    rows[:, 1] += shift(rows[:, :3])
    key = name.rstrip(b"\0").decode()
    if key == "FirNear":
        rows = np.vstack([rows, pines[::2]])
    if key == "SpruceNear":
        rows = np.vstack([rows, pines[1::2]])
    if key == "BroadleafNear":
        rows = np.vstack([rows, leaves])
    if structures and key.startswith(("Fir", "Spruce", "Broadleaf")):
        blocked = sh.intersects_xy(tree_exclusion, rows[:, 0], rows[:, 2])
        rows = rows[~blocked]
        print(key, "trees removed at structures", int(blocked.sum()))
    corrected.extend(struct.pack("<16sI", name, len(rows)))
    corrected.extend(rows.tobytes())
    offset += 32 * n
if live:
    (root / "unreal/StintUE5/Content/StintLand/SpaArdennes.bin").write_bytes(corrected)
else:
    land = dst / "project/StintUE5/Content/StintLand" / (stem + ".bin")
    land.parent.mkdir(parents=True, exist_ok=True)
    land.write_bytes(corrected)
dress(dst, road, center, origin)
