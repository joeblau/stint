# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "trimesh==5.2.5", "fast-simplification==0.2.0", "embreex==4.4.0.post1", "scipy==1.18.1"]
# ///
"""Rebuild the two SceneKit meshes with uv run Scripts/bake-car.py.
Source geometry and attribution are in Stint/Resources/Car. All distances are meters.
"""
from io import BytesIO
from pathlib import Path
import struct

import fast_simplification
import numpy as np
import trimesh
from embreex.mesh_construction import TriangleMesh
from embreex.rtcore_scene import EmbreeScene

CAR = Path(__file__).resolve().parents[1] / 'Stint/Resources/Car'
BASE, INK, DETAIL, CARBON, BLACK, ALLOY, WHITE, RED, HELMET, VISOR, LIGHT = range(11)


def obj(name, part, budget=None):
    vertices, faces = [], []
    group = None
    for line in (CAR / (name + '.obj')).read_text().splitlines():
        tag, *args = line.split()
        if tag == 'o':
            group = args[0]
        if tag == 'v':
            vertices.append(list(map(float, args)))
        if tag == 'f' and group == part:
            faces.append([int(x) - 1 for x in args])
    mesh = trimesh.Trimesh(vertices, faces)
    if part == 'carbon':
        # Discard isolated flakes of the source model before spending the
        # simplifier's triangle budget on the floor and suspension.
        threshold = .001 if budget is None else .013
        mesh = trimesh.util.concatenate([piece for piece in mesh.split(only_watertight=False, repair=False)
                                         if piece.area > threshold])
        x, y, z = mesh.triangles_center.T
        # Remove remnants of the old camera pod, end of the wing mount,
        # and the front wishbones. These parts are rebuilt below.
        old_parts = ((np.abs(x) < .45) & (y > .76) & (z > 1.8)) | (y > .99)
        old_parts |= (np.abs(x) > .135) & (z < -1.24) & (y > .21)
        mesh.update_faces(~old_parts)
        mesh.remove_unreferenced_vertices()
    if budget:
        vertices, faces = fast_simplification.simplify(
            np.array(mesh.vertices), np.array(mesh.faces), target_count=budget)
        mesh = trimesh.Trimesh(vertices, faces)
    return mesh


def normals(triangles):
    """Smooth across welded positions but preserve creases at panel edges."""
    a, b, c = triangles.transpose(1, 0, 2)
    cross = np.cross(b - a, c - a)
    unit = cross / np.maximum(1e-12, np.linalg.norm(cross, axis=1, keepdims=True))
    _, mapping = np.unique(triangles.reshape(-1, 3), axis=0, return_inverse=True)
    # For every face corner, accumulate only the incident normals in its hemisphere.
    order = np.argsort(mapping)
    offsets = np.cumsum(np.bincount(mapping))
    start = np.r_[0, offsets[:-1]]
    incident = unit.repeat(3, axis=0)
    result = np.zeros_like(incident)
    for i in range(max(offsets - start)):
        dest = np.where((offsets - start)[mapping] > i)[0]
        src = order[start[mapping[dest]] + i]
        matching = (incident[dest] * incident[src]).sum(axis=1) > 0.60
        result[dest[matching]] += incident[src[matching]]
    return result / np.maximum(1e-12, np.linalg.norm(result, axis=1, keepdims=True))


def body_uv(triangles):
    """Atlas panels in the same 512-unit drawing space as CarLivery."""
    x, y, z = triangles.transpose(2, 0, 1)
    side = np.abs(x)
    uv = np.stack([8 + 178 * side + 100 * np.maximum(0, 0.71 - y), 185 + 135 * z], axis=2)
    uv = np.clip(uv, [6, 6], [249, 435])
    nose = z.mean(axis=1) < -1.15
    uv[nose] = np.stack([320 + 195 * x[nose], 9 + (z[nose] + 2.89) * 132], axis=2)
    uv[nose] = np.clip(uv[nose], [262, 6], [378, 247])
    wing = nose & (y.mean(axis=1) < 0.38) & (side.mean(axis=1) > 0.095) & (z.mean(axis=1) < -2.08)
    uv[wing] = np.stack([384 + 121 * x[wing], 337 + (z[wing] + 2.89) * 102], axis=2)
    uv[wing] = np.clip(uv[wing], [263, 335], [505, 432])
    # Cleanly map rear-wing endplates & rear assembly (z > 1.48) to crisp livery/carbon
    # swatches so triangles straddling the rear endplate never pull jagged sidepod seams.
    rear_endplate = (z.mean(axis=1) > 1.48) & (side.mean(axis=1) > 0.34) & (y.mean(axis=1) > 0.38)
    uv[rear_endplate] = [16 + 32 * INK, 480]
    uv[(z.mean(axis=1) > 1.62) & (~rear_endplate)] = [16, 480]
    # The halo and radiator inlet ducts are bare composite.
    x, y, z = triangles.mean(axis=1).T
    halo = (y > .8) & (z > -1.18) & (z < -.255) & (np.abs(x) < .42)
    duct = (y > .385) & (y < .55) & (z < -.44) & (z > -.69) & (np.abs(x) > .42) & (np.abs(x) < .675)
    uv[halo | duct] = [16 + 32 * CARBON, 480]
    return uv


def chassis(close):
    parts = []

    def add(mesh, color):
        triangles = mesh.triangles
        uv = body_uv(triangles) if color is None else np.broadcast_to(
            [16 + 32 * color, 480], (*triangles.shape[:2], 2))
        parts.append((triangles, uv))

    def oval(center, radii, color, segments=2):
        ball = trimesh.creation.icosphere(subdivisions=segments if close else 1)
        ball.vertices = ball.vertices * radii + center
        add(ball, color)

    def rod(start, end, radius, color=CARBON, sides=6):
        add(trimesh.creation.cylinder(radius, segment=[start, end], sections=sides if close else 4), color)

    def box(center, size, color):
        add(trimesh.creation.box(size).apply_translation(center), color)

    add(obj('body', 'paint', None if close else 1140), None)
    add(obj('body', 'carbon', None if close else 440), CARBON)
    # Cockpit tub, headrest collar, shoulders, smooth driver helmet, curved visor, steering wheel and camera pod.
    oval([0, .535, -.585], [.271, .161, .412], BLACK)
    oval([0, .638, -.46], [.242, .108, .179], INK)
    # Sculpted cockpit foam headrest collar behind helmet
    oval([0, .715, -.285], [.188, .082, .118], BLACK, 2)
    helmet = trimesh.creation.icosphere(subdivisions=3 if close else 1).triangles
    x, y, z = helmet.transpose(2, 0, 1)
    uv = np.stack([448 + 56 * x, 125 - 100 * y + 18 * z], axis=2)
    parts.append((helmet * [.143, .16, .165] + [0, .79, -.467], uv))
    oval([0, .791, -.516], [.148, .056, .138], VISOR, 2)
    # Detailed carbon F1 steering wheel + telemetry OLED screen + shift LED strip visible from cockpit/onboard
    if close:
        box([0, .622, -.885], [.275, .148, .026], CARBON)
        box([0, .638, -.871], [.118, .062, .008], LIGHT)
        box([0, .678, -.870], [.098, .012, .008], RED)
        rod([0, .612, -.895], [0, .585, -1.06], .018, ALLOY, 8)
    box([0, 1.153, .093], [.196, .048, .095], LIGHT)
    box([0, 1.108, .093], [.049, .085, .078], CARBON)
    oval([0, .966, -.067], [.088, .086, .032], BLACK, 1)
    # Structural wishbones, brake ducts, carbon-ceramic rotors & Brembo calipers inside all 4 hubs.
    for s in [-1, 1]:
        for z in [-1.69, 1.714]:
            for y in [.237, .498]:
                for dz in [-.27, .27]:
                    rod([s * .175, y, z + dz], [s * .684, y - .035, z], .022)
            if close:
                rod([s * .18, .582, z + .1], [s * .665, .240, z], .017, ALLOY)
                # Carbon-ceramic brake rotor disc & crimson Brembo caliper mounted to upright
                rod([s * .675, .359, z], [s * .712, .359, z], .168, CARBON, 20)
                box([s * .708, .359, z + (0.125 if z < 0 else -0.125)], [.062, .128, .088], RED)
                # Carbon brake cooling scoop
                box([s * .635, .355, z - .02], [.048, .195, .145], CARBON)
        if close:
            oval([s * .667, .813, -.803], [.102, .032, .043], INK, 1)
            oval([s * .667, .813, -.772], [.085, .023, .019], ALLOY, 1)
            rod([s * .18, .351, -1.60], [s * .674, .354, -1.68], .014)
            # Mirror stalks and the inset radiator intakes.
            rod([s * .38, .732, -.84], [s * .667, .79, -.807], .012)
            oval([s * .527, .475, -.475], [.202, .118, .081], BLACK, 1)
    # Rear crash structure, exhaust lip, centre light and diffuser fences.
    box([0, .274, 2.10], [.165, .256, .564], CARBON)
    box([0, .358, 2.391], [.110, .199, .026], RED)
    if close:
        rod([0, .56, 1.508], [0, .56, 2.149], .075, ALLOY, 24)
        rod([0, .56, 2.146], [0, .56, 2.151], .063, BLACK, 24)
        for k in range(5):
            box([0, .283 + .037 * k, 2.408], [.084, .017, .005], WHITE)
        for x in [-.446, -.291, -.138, .138, .291, .446]:
            box([x, .144, 1.833], [.014, .196, .395], CARBON)
    return tuple(np.concatenate(values) for values in zip(*parts))


def wheel(width, close):
    """Lathe a continuous slick, rounded shoulders and recessed centre-lock face."""
    n = 40 if close else 12
    a = np.arange(n) * 2 * np.pi / n
    w = width / 2
    profile = [(0, .359), (w - .041, .359), (w - .021, .356), (w - .008, .348),
               (w, .330), (w + .002, .298), (w, .253), (w - .008, .243),
               (w - .020, .231), (w - .022, .066), (w + .002, .052), (w + .002, .0001)]
    if close:
        profile = [profile[i] for i in [0, 1, 3, 4, 6, 8, 9, 10, 11]]
    else:
        profile = [profile[i] for i in [0, 2, 4, 7, 11]]
    rings = [(-x, r) for x, r in reversed(profile[1:])] + profile
    points = np.array([[[x, r * np.cos(t), r * np.sin(t)] for t in a] for x, r in rings])
    f = np.arange((len(rings) - 1) * n)
    g = f - f % n + (f + 1) % n
    indices = np.r_[np.stack([f, g, g + n], axis=1), np.stack([f, g + n, f + n], axis=1)]
    triangles = points.reshape(-1, 3)[indices]
    # Extend the tread UVs beyond the shoulder so interpolation across
    # the low-poly circumference never reaches the colored sidewall.
    radius = np.linalg.norm(triangles[:, :, 1:], axis=2)
    extra = np.maximum(0, (radius - .34) * 1.9)
    return triangles, 256 + triangles[:, :, 1:] * (655 * (1 + extra[:, :, None]))


def bake_occlusion(triangles, points, normal, indices):
    scene = EmbreeScene()
    # Keep the geometry alive for the duration of the ray queries.
    geometry = TriangleMesh(scene, triangles.astype('f'))
    origin = (points + .005 * normal).astype('f')
    # 128-sample equal-area Fibonacci hemisphere with smooth distance weighting
    # eliminates blotchy triangle-level noise across painted engine-cover panels.
    n_rays = 128
    total = np.zeros(len(points), dtype=np.float64)
    for i in range(n_rays):
        y = (i + .5) / n_rays
        a = i * 2.39996323
        r = np.sqrt(max(0.0, 1 - y * y))
        d = np.array([r * np.cos(a), y, r * np.sin(a)])
        directions = np.where(((normal * d).sum(axis=1) > 0)[:, None], d, -d)
        distance = scene.run(origin, directions.astype('f'), query='DISTANCE')
        att = np.maximum(0.0, 1.0 - distance / .72) ** 1.35
        total += att * np.maximum(0.0, (directions * normal).sum(axis=1))
    ao = np.clip(1.0 - total / (n_rays * 0.56), .44, 1.0)
    # 3-pass crease-preserving 1-ring spatial smoothing gives studio-smooth painted bodywork AO
    tris = indices.reshape(-1, 3)
    for _ in range(3):
        acc = ao.copy()
        w = np.ones(len(ao), dtype=np.float64)
        for u_i, v_i in ((0, 1), (1, 2), (2, 0)):
            a_i, b_i = tris[:, u_i], tris[:, v_i]
            similar = (normal[a_i] * normal[b_i]).sum(axis=1) > 0.72
            if similar.any():
                sa, sb = a_i[similar], b_i[similar]
                np.add.at(acc, sa, ao[sb] * 0.6)
                np.add.at(acc, sb, ao[sa] * 0.6)
                np.add.at(w, sa, 0.6)
                np.add.at(w, sb, 0.6)
        ao = acc / w
    return np.clip(ao, .44, 1.0)


def write_part(file, triangles, uv, occlusion=False):
    keep = trimesh.triangles.area(triangles) > 1e-10
    triangles, uv = triangles[keep], uv[keep]
    normal = normals(triangles)
    values = np.column_stack([triangles.reshape(-1, 3), normal, uv.reshape(-1, 2) / 512])
    vertices, indices = np.unique(np.round(values, 5), axis=0, return_inverse=True)
    assert len(vertices) < 65536
    ao = np.ones(len(vertices))
    if occlusion:
        ao = bake_occlusion(triangles, vertices[:, :3], vertices[:, 3:6], indices)
    rgba = np.column_stack([ao, ao, ao, np.ones(len(vertices))])
    file.write(struct.pack('<II', len(vertices), len(indices)))
    file.write(np.column_stack([vertices, rgba]).astype('<f4').tobytes())
    file.write(indices.astype('<u2').tobytes())
    return len(triangles)


def bake(close):
    path = CAR / ('car-detail.meshbin' if close else 'car-overview.meshbin')
    with BytesIO() as f:
        f.write(b'CAR1')
        body = write_part(f, *chassis(close), occlusion=True)
        flap = obj('flap', 'paint', None if close else 36).triangles
        uv = np.stack([384 + 211 * flap[:, :, 0], 267 + 190 * (flap[:, :, 2] + .258)], axis=2)
        # From chase view we see the steep underside. Read from the
        # trailing edge down on this face so driver codes stay upright.
        underside = np.cross(flap[:, 1] - flap[:, 0], flap[:, 2] - flap[:, 0])[:, 1] < 0
        uv[underside, :, 1] = 266 - 350 * flap[underside, :, 1]
        count = write_part(f, flap, uv)
        wheels = sum(write_part(f, *wheel(w, close)) for w in [.326, .405])
        path.write_bytes(f.getbuffer())
        print(path.name, body + count + 2 * wheels, 'triangles')


if __name__ == '__main__':
    bake(False)
    bake(True)
