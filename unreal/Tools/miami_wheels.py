"""Build photorealistic axle-centred F1 slicks with crisp 2048px sidewall typography & normal map.

Local X is the axle, Y is up, -Z is forward.
"""
from pathlib import Path
import numpy as np
from scipy.ndimage import gaussian_filter, gaussian_filter1d
from PIL import Image, ImageDraw, ImageFont


def _load_bold_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/System/Library/Fonts/Supplemental/Arial Bold Italic.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/System/Library/Fonts/SFNS.ttf",
    ]
    for path in candidates:
        if Path(path).is_file():
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                pass
    return ImageFont.load_default()


def _height_to_normal(height: np.ndarray, strength: float = 2.6) -> np.ndarray:
    gx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * 0.5 * strength
    gy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * 0.5 * strength
    nz = np.ones_like(height)
    nx, ny = -gx, -gy
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
    rgb = np.stack([(nx * inv * 0.5 + 0.5), (ny * inv * 0.5 + 0.5), (nz * inv * 0.5 + 0.5)], axis=-1)
    return np.clip(rgb * 255.0, 0, 255).astype(np.uint8)


def bake_materials(fleet, folder):
    """Bake 2048x1024 high-craft tyre diffuse, ORM, and normal maps across Slick/Rolling/Racing speeds."""
    rng = np.random.default_rng(42)
    h_tex, w_tex = 1024, 2048
    y, x = np.mgrid[:h_tex, :w_tex]
    phase = x / float(w_tex)

    def noise(height, width):
        a = gaussian_filter(rng.standard_normal((h_tex, w_tex)), (height, width), mode="wrap")
        return a / max(1e-6, float(a.std()))

    # Tread rubber (V in [0, 512)): realistic satin racing rubber with heat-blister marbling & shoulder pickup
    across = (y - 256.0) / 237.0
    grain = noise(0.65, 1.2)
    rubber = 36.0 + 3.5 * noise(1.4, 58.0) + 2.8 * noise(12.0, 140.0) + 4.2 * grain
    wear = np.exp(-((np.abs(across) - 0.66) / 0.17) ** 2)
    rubber += 9.0 * wear - 6.0 * np.abs(across) ** 4
    rubber -= 11.0 * (noise(1.1, 7.0) > 2.15 - 0.55 * np.abs(across))
    # Subtle tread mould parting seam
    rubber += 7.0 * (np.abs(y - 257.0 + 1.2 * np.sin(phase * 4.0 * np.pi)) < 1.2)
    rgb = np.stack([rubber, rubber + 0.6, rubber + 2.0], axis=2)

    orm = np.zeros_like(rgb)
    orm[:, :, 0] = 255.0
    # Glossy heat-cycled contact band vs satin shoulder rubber
    orm[:, :, 1] = np.clip(182.0 - 34.0 * wear + 7.0 * grain, 108.0, 224.0)
    height = np.clip(0.5 + 0.08 * grain - 0.04 * wear, 0.0, 1.0).astype(np.float32)

    # Sidewall (V in [512, 700)): satin deep black elastomer, moulded ribs, crisp compound stripe & vector lettering!
    side = y >= 512
    rgb[side] = (23.0 + 1.8 * grain[side])[:, None] + np.array([0.8, 1.4, 3.0])
    orm[side, 1] = np.clip(154.0 + 6.0 * grain[side], 130.0, 185.0)

    def band(a, b, color, h_delta=0.0):
        m = (y >= a) & (y < b)
        rgb[m] = color
        if h_delta != 0.0:
            height[m] += h_delta

    # Medium-compound warm Pirelli yellow-gold (authentic racing hue)
    compound = (248, 198, 34)
    for rib in (528, 540, 566, 676, 688):
        band(rib, rib + 3, (40, 42, 46), h_delta=0.14)
    # Continuous twin sidewall compound arcs (with clean breaks around opposite typography)
    arc_mask = ((phase > 0.19) & (phase < 0.39)) | ((phase > 0.69) & (phase < 0.89))
    for a, b in ((551, 560), (663, 671)):
        m = (y >= a) & (y < b) & (~arc_mask)
        rgb[m] = compound
        orm[m, 1] = 112.0

    # Render crisp anti-aliased vector typography onto sidewall using PIL (zero blocky bitmap artifacts!)
    side_img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), mode="RGB")
    dr = ImageDraw.Draw(side_img)
    font_big = _load_bold_font(62)
    font_sm = _load_bold_font(22)
    # Two opposite markings per revolution (0° and 180°): "P ZERO" + bold compound stripes
    for u_off in (110, 1134):
        dr.text((u_off, 582), "P ZERO", fill=compound, font=font_big)
        dr.text((u_off + 315, 602), "F1", fill=(235, 235, 238), font=_load_bold_font(42))
        # Authentic diagonal compound accent bars next to branding
        for k in range(4):
            bx = u_off + 425 + k * 24
            dr.polygon([(bx, 646), (bx + 13, 646), (bx + 29, 588), (bx + 16, 588)], fill=compound)
        # Technical sidewall micro-spec text
        dr.text((u_off + 580, 608), "305/720-18  RACING SLICK", fill=(82, 86, 94), font=font_sm)
    # Inspection & balance dots
    dr.ellipse([1684, 634, 1704, 654], fill=(242, 226, 198))
    rgb = np.asarray(side_img, dtype=np.float64)

    # Metallic 18-inch aero wheel cover + recessed brake cooling vents + anodized centre-lock nut (V in [700, 1024))
    orm[y >= 700] = (255.0, 96.0, 212.0)
    band(700, 1024, (34, 37, 42))
    band(705, 715, (186, 190, 196), h_delta=0.22)  # Machined alloy rim lip
    band(719, 726, (94, 98, 104), h_delta=-0.10)
    # Sculpted directional aero wheel cover spokes & brake-heat extraction vents
    slots = np.mod(phase * 20.0 + 0.0014 * (y - 740.0), 1.0)
    vent_m = (y >= 742) & (y < 868) & (slots < 0.44)
    rgb[vent_m] = (12, 14, 18)
    orm[vent_m] = (140.0, 180.0, 80.0)
    height[vent_m] -= 0.25
    edge_m = (y >= 742) & (y < 868) & (slots > 0.90)
    rgb[edge_m] = (92, 98, 108)
    height[edge_m] += 0.14
    # Center lock hub collar + red/gold anodized FIA quick-release locknut
    band(876, 884, (112, 116, 124), h_delta=0.16)
    band(900, 916, (148, 146, 142), h_delta=0.20)
    band(928, 982, (206, 52, 28), h_delta=0.24)
    nut_m = (y >= 928) & (y < 982) & (np.mod(phase * 12.0, 1.0) < 0.28)
    rgb[nut_m] = (98, 22, 12)
    height[nut_m] -= 0.18
    band(982, 1024, (16, 18, 20), h_delta=-0.20)

    normal_base = _height_to_normal(height, strength=2.8)
    norm_path = folder / "SlickNormal.png"
    Image.fromarray(normal_base).save(norm_path)

    # Angular prefiltering at speed prevents stroboscopic wagon-wheel aliasing while preserving crisp branding at low speed!
    for name, sigma in [("Slick", 0), ("Rolling", 34), ("Racing", 118)]:
        def save(a, suffix):
            if sigma:
                a = gaussian_filter1d(a, sigma, axis=1, mode="wrap", truncate=3)
            path = folder / (name + suffix + ".png")
            Image.fromarray(np.clip(a, 0, 255).astype("uint8")).save(path)
            return path

        fleet.mat(
            name,
            diffuse=save(rgb, "Color"),
            normal=norm_path if sigma == 0 else None,
            arm=save(orm, "ORM"),
            metal=1,
            rough=1,
        )


def wheel(fleet, width):
    """High-resolution 88-segment axle-centred slick (359 mm contact radius)."""
    half = width / 2.0
    face = [
        (0, 0.359, 256), (half - 0.046, 0.359, 454), (half - 0.026, 0.357, 481),
        (half - 0.012, 0.351, 497), (half - 0.004, 0.342, 521), (half, 0.325, 548),
        (half + 0.002, 0.297, 602), (half, 0.265, 671), (half - 0.004, 0.246, 691),
        (half - 0.012, 0.240, 697), (half - 0.010, 0.235, 706), (half - 0.008, 0.230, 713),
        (half - 0.012, 0.225, 719), (half - 0.024, 0.221, 728), (half - 0.029, 0.211, 742),
        (half - 0.034, 0.091, 868), (half - 0.029, 0.082, 880), (half - 0.012, 0.072, 903),
        (half - 0.010, 0.063, 916), (half - 0.016, 0.055, 925), (half - 0.004, 0.051, 933),
        (half, 0.043, 967), (half, 0.035, 980), (half - 0.014, 0.031, 987), (half - 0.015, 0.0001, 1010),
    ]
    rings = [(-ax, r, 512 - v if v <= 497 else v) for ax, r, v in reversed(face[1:])] + face
    pos, normals, uv, triangles = [], [], [], []
    segments = 88
    for j, (ax, r, v) in enumerate(rings):
        a, b = rings[max(0, j - 1)], rings[min(len(rings) - 1, j + 1)]
        nx, nr = a[1] - b[1], b[0] - a[0]
        norm = np.hypot(nx, nr)
        for i in range(segments + 1):
            u = i / segments
            c, s = np.cos(u * 2 * np.pi), np.sin(u * 2 * np.pi)
            pos.append([ax, r * c, r * s])
            normals.append([nx / norm, nr * c / norm, nr * s / norm])
            uv.append([u, v / 1024.0])
            if j and i:
                k = len(pos) - 1
                triangles.extend([(k - segments - 2, k - segments - 1, k), (k - segments - 2, k, k - 1)])
    return fleet.primitive(np.array(pos), np.array(normals), np.array(uv), np.array(triangles), "Slick")
