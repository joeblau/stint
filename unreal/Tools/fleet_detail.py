"""Chase-camera mechanical & aero hardware, sharing the chassis livery draw call."""
import numpy as np


def hardware(fleet):
    pos, normals, uv, colors, faces = [], [], [], [], []

    def face(points, tint, swatch=5):
        a, b, c, d = points
        n = np.cross(b - a, c - a)
        ln = np.linalg.norm(n)
        if ln < 1e-8:
            return
        n = n / ln
        i = len(pos)
        pos.extend(points)
        normals.extend([n] * 4)
        uv.extend([[(16 + 32 * swatch) / 512, 480 / 512]] * 4)
        colors.extend([[*tint, 1.0]] * 4)
        faces.extend([[i, i + 1, i + 2], [i, i + 2, i + 3]])

    def turned(center, profile, sides, swatch=5):
        x, y, z = center
        theta = np.arange(sides + 1) * 2 * np.pi / sides
        rings = [
            np.stack([x + r * np.cos(theta), y + r * np.sin(theta), z + t + theta * 0], axis=1)
            for t, r, _ in profile
        ]
        for a, b, (_, _, shade) in zip(rings, rings[1:], profile):
            for j in range(sides):
                face([a[j], a[j + 1], b[j + 1], b[j]], shade, swatch)

    # 1. Heat-blued thin rolled titanium exhaust tailpipe with realistic weld discoloration bands
    gold, oxide, bare = (0.80, 0.54, 0.28), (0.36, 0.34, 0.56), (0.94, 0.96, 1.0)
    turned(
        [0, 0.56, 2.15],
        [
            (-0.25, 0.076, oxide), (-0.109, 0.076, gold), (-0.104, 0.078, bare),
            (-0.099, 0.076, oxide), (-0.039, 0.076, gold), (-0.017, 0.076, oxide),
            (0.016, 0.076, bare), (0.021, 0.074, bare), (0.021, 0.069, (0.16, 0.13, 0.12)),
            (0.015, 0.067, (0.04, 0.03, 0.04)), (-0.023, 0.061, bare),
        ],
        44,
    )

    # 2. Recessed FIA rain-light bezel screws & T-cam optical lens housing
    for x in [-0.047, 0.047]:
        for y in [0.271, 0.445]:
            turned([x, y, 2.404], [(0, 0.005, bare), (0.002, 0.004, oxide), (0.002, 0.001, bare)], 6)
    turned(
        [0, 1.153, 0.14],
        [(0, 0.02, oxide), (0.01, 0.019, bare), (0.013, 0.015, oxide), (0.014, 0.013, (0.06, 0.15, 0.27)), (0.017, 0.0005, bare)],
        16,
    )

    # 3. Underbody titanium skid-block strips (source of high-speed floor sparks!)
    for z0, z1 in ((-0.85, -0.35), (0.10, 0.70), (1.15, 1.65)):
        face(
            [
                np.array([-0.14, 0.028, z0]), np.array([0.14, 0.028, z0]),
                np.array([0.14, 0.028, z1]), np.array([-0.14, 0.028, z1]),
            ],
            (0.84, 0.80, 0.72),
            5,
        )

    for s in [-1, 1]:
        # Rear suspension titanium upright joints & heat shields
        for x in [0.226, 0.613]:
            for h in [0.24, 0.484]:
                turned(
                    [x * s, h, 1.714],
                    [(-0.035, 0.032, oxide), (0.021, 0.032, bare), (0.028, 0.026, oxide), (0.03, 0.013, bare), (0.03, 0.002, bare)],
                    10,
                )
        # Refined curved multi-strake carbon rear diffuser tunnels + vertical floor edge winglets
        for x in [0.138, 0.291, 0.446]:
            for dx in [-0.005, 0.005]:
                p = np.array([s * x + dx, 0.0, 0.0])
                face([p + [0, 0.048, 2.02], p + [0, 0.092, 2.315], p + [0, 0.242, 2.27], p + [0, 0.242, 2.02]], (0.82, 0.85, 0.89), 3)
        # Floor edge aero strake lip along sidepods
        p_fl = np.array([s * 0.78, 0.0, 0.0])
        face([p_fl + [0, 0.055, -0.55], p_fl + [0, 0.055, 1.25], p_fl + [0, 0.115, 1.25], p_fl + [0, 0.095, -0.55]], (0.76, 0.79, 0.84), 3)
        # DRS/active-aero rear-wing flap pivot pins
        for h in [0.73, 0.788, 0.842]:
            turned([s * 0.565, h, 2.345], [(0, 0.006, bare), (0.004, 0.005, oxide), (0.004, 0.001, bare)], 6)

    return fleet.primitive(np.array(pos), np.array(normals), np.array(uv), np.array(faces), "Slick", np.array(colors))
