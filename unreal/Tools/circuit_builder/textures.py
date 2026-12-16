"""Offline photorealistic PBR texture library (cached in build/textures/) shared across all 23 circuits."""
from __future__ import annotations

from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

from .coords import ROOT

TEX_DIR = ROOT / "build/textures"
CC0_SRC = ROOT / "build/miami/sources"


def _height_to_normal(height: np.ndarray, strength: float = 2.4) -> np.ndarray:
    """Convert 2D float heightmap (0..1) to OpenGL tangent-space RGB normal map."""
    gx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * 0.5 * strength
    gy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * 0.5 * strength
    nz = np.ones_like(height)
    nx, ny = -gx, -gy
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
    rgb = np.stack([(nx * inv * 0.5 + 0.5), (ny * inv * 0.5 + 0.5), (nz * inv * 0.5 + 0.5)], axis=-1)
    return np.clip(rgb * 255.0, 0, 255).astype(np.uint8)


def _tileable_fbm(size: int, seed: int, octaves: tuple[tuple[int, float], ...]) -> np.ndarray:
    """Fast tileable multi-octave noise using FFT/periodic upsampling."""
    rng = np.random.default_rng(seed)
    acc = np.zeros((size, size), dtype=np.float32)
    w_sum = 0.0
    for grid, weight in octaves:
        base = rng.random((grid, grid), dtype=np.float32)
        im = Image.fromarray((base * 255).astype(np.uint8), mode="L").resize((size, size), Image.Resampling.BICUBIC)
        acc += (np.asarray(im, dtype=np.float32) / 255.0) * weight
        w_sum += weight
    return acc / max(1e-6, w_sum)


def _save_jpg(arr: np.ndarray, path: Path, quality: int = 91) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(arr, mode="RGB").save(path, quality=quality, optimize=True)
    return path


def _save_png_rgba(arr: np.ndarray, path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(arr, mode="RGBA").save(path, optimize=True)
    return path


def _build_asphalt_textures() -> dict[str, Path]:
    paths = {
        "asphalt_diff": TEX_DIR / "asphalt_main_diff.jpg",
        "asphalt_norm": TEX_DIR / "asphalt_main_norm.jpg",
        "asphalt_arm": TEX_DIR / "asphalt_main_arm.jpg",
        "asphalt_fresh_diff": TEX_DIR / "asphalt_fresh_diff.jpg",
        "asphalt_fresh_arm": TEX_DIR / "asphalt_fresh_arm.jpg",
    }
    if all(p.is_file() for p in paths.values()):
        return paths

    # Reuse high-res CC0 asphalt normal if available, else synthesize crisp 1024px stone aggregate
    sz = 1024
    macro = _tileable_fbm(sz, 101, ((8, 0.45), (24, 0.35), (64, 0.20)))
    fine = _tileable_fbm(sz, 102, ((128, 0.45), (256, 0.35), (512, 0.20)))
    rng = np.random.default_rng(103)
    pebbles = rng.normal(0.0, 0.07, size=(sz, sz)).astype(np.float32)
    # Subtle longitudinal tar-seam & tyre-polish streaks along V
    streaks = np.asarray(
        Image.fromarray((rng.random((16, 128)) * 255).astype(np.uint8)).resize((sz, sz), Image.Resampling.BICUBIC),
        dtype=np.float32,
    ) / 255.0

    # Weathered racing tarmac (rich medium-dark mineral grey with pebble contrast)
    base_luma = 0.20 + 0.08 * macro + 0.07 * fine + 0.03 * (streaks - 0.5) + pebbles * 0.45
    base_luma = np.clip(base_luma, 0.09, 0.42)
    diff = np.stack([base_luma * 0.98, base_luma * 0.99, base_luma * 1.03], axis=-1)
    _save_jpg(np.clip(diff * 255, 0, 255).astype(np.uint8), paths["asphalt_diff"])

    # Freshly resurfaced 2026 tarmac (darker bitumen, finer uniform aggregate, slightly richer micro-sheen)
    fresh_luma = 0.11 + 0.04 * macro + 0.05 * fine + pebbles * 0.30
    fresh_luma = np.clip(fresh_luma, 0.05, 0.26)
    fresh = np.stack([fresh_luma * 0.97, fresh_luma * 0.99, fresh_luma * 1.04], axis=-1)
    _save_jpg(np.clip(fresh * 255, 0, 255).astype(np.uint8), paths["asphalt_fresh_diff"])

    height = np.clip(0.30 * macro + 0.45 * fine + 0.25 * (0.5 + pebbles * 2.0), 0, 1)
    _save_jpg(_height_to_normal(height, strength=3.4), paths["asphalt_norm"])

    # ARM: R=AO, G=Roughness, B=Metallic
    ao = np.clip(0.75 + 0.25 * fine, 0.45, 1.0)
    rough = np.clip(0.72 + 0.18 * (1.0 - streaks) - 0.08 * macro + pebbles * 0.35, 0.48, 0.95)
    metal = np.zeros_like(ao)
    _save_jpg(np.clip(np.stack([ao, rough, metal], axis=-1) * 255, 0, 255).astype(np.uint8), paths["asphalt_arm"])

    fresh_rough = np.clip(0.62 + 0.16 * fine + pebbles * 0.25, 0.42, 0.88)
    _save_jpg(np.clip(np.stack([ao, fresh_rough, metal], axis=-1) * 255, 0, 255).astype(np.uint8), paths["asphalt_fresh_arm"])
    return paths


def _build_facade_style(
    name: str,
    wall_rgb: tuple[int, int, int],
    trim_rgb: tuple[int, int, int],
    glass_rgb: tuple[int, int, int],
    lit_rgb: tuple[int, int, int],
    balcony: bool,
    curtain_wall: bool,
    night_lit_prob: float,
    seed: int,
) -> dict[str, Path]:
    p_diff = TEX_DIR / f"facade_{name}_diff.jpg"
    p_norm = TEX_DIR / f"facade_{name}_norm.jpg"
    p_arm = TEX_DIR / f"facade_{name}_arm.jpg"
    if p_diff.is_file() and p_norm.is_file() and p_arm.is_file():
        return {f"facade_{name}_diff": p_diff, f"facade_{name}_norm": p_norm, f"facade_{name}_arm": p_arm}

    sz = 1024
    rng = np.random.default_rng(seed)
    plaster = _tileable_fbm(sz, seed + 1, ((12, 0.5), (48, 0.35), (192, 0.15)))
    diff = np.zeros((sz, sz, 3), dtype=np.float32)
    for c in range(3):
        diff[:, :, c] = np.clip(wall_rgb[c] * (0.86 + 0.26 * plaster), 0, 255)

    height = np.full((sz, sz), 0.72, dtype=np.float32) + (plaster - 0.5) * 0.08
    rough = np.full((sz, sz), 0.78 if not curtain_wall else 0.24, dtype=np.float32)
    metal = np.full((sz, sz), 0.04 if not curtain_wall else 0.45, dtype=np.float32)
    ao = np.full((sz, sz), 0.94, dtype=np.float32)

    floors = 8
    cols = 8 if not curtain_wall else 10
    fh = sz // floors
    cw = sz // cols

    for fl in range(floors):
        y0 = fl * fh
        # Floor cornice / horizontal slab band
        slab_h = max(8, fh // 10)
        diff[y0 : y0 + slab_h, :] = np.array(trim_rgb, dtype=np.float32) * (0.94 + 0.12 * plaster[y0 : y0 + slab_h, :, None])
        height[y0 : y0 + slab_h, :] = 0.88
        ao[y0 + slab_h : min(sz, y0 + slab_h + 7), :] *= 0.72

        for co in range(cols):
            x0 = co * cw
            pad_x = 4 if curtain_wall else int(cw * 0.17)
            pad_top = int(fh * (0.14 if curtain_wall else 0.22))
            pad_bot = int(fh * (0.10 if curtain_wall else 0.18))
            wx0, wx1 = x0 + pad_x, (co + 1) * cw - pad_x
            wy0, wy1 = y0 + pad_top, (fl + 1) * fh - pad_bot
            if wx1 <= wx0 + 4 or wy1 <= wy0 + 4:
                continue

            # Window recess frame
            diff[wy0 - 3 : wy1 + 3, wx0 - 3 : wx1 + 3] = np.array(trim_rgb, dtype=np.float32) * 0.85
            height[wy0 - 3 : wy1 + 3, wx0 - 3 : wx1 + 3] = 0.80

            # Interior / reflective glass gradient (sky reflect at top, darker room below, or warm night glow)
            is_lit = rng.random() < night_lit_prob
            grad = np.linspace(1.18, 0.70, wy1 - wy0, dtype=np.float32)[:, None, None]
            if is_lit:
                col_win = np.array(lit_rgb, dtype=np.float32) * (0.85 + 0.30 * rng.random())
                diff[wy0:wy1, wx0:wx1] = np.clip(col_win * (0.9 + 0.15 * grad), 0, 255)
                rough[wy0:wy1, wx0:wx1] = 0.14
                metal[wy0:wy1, wx0:wx1] = 0.18
            else:
                tint = 0.82 + 0.36 * rng.random()
                col_win = np.array(glass_rgb, dtype=np.float32) * tint
                diff[wy0:wy1, wx0:wx1] = np.clip(col_win * grad, 0, 255)
                rough[wy0:wy1, wx0:wx1] = 0.12
                metal[wy0:wy1, wx0:wx1] = 0.55 if curtain_wall else 0.22
            height[wy0:wy1, wx0:wx1] = 0.28
            ao[wy0 : min(wy1, wy0 + 8), wx0:wx1] *= 0.65

            # Mullion crossbars
            mx = (wx0 + wx1) // 2
            my = wy0 + (wy1 - wy0) // 3
            diff[wy0:wy1, mx - 1 : mx + 2] = np.array(trim_rgb, dtype=np.float32) * 0.65
            diff[my - 1 : my + 2, wx0:wx1] = np.array(trim_rgb, dtype=np.float32) * 0.65
            height[wy0:wy1, mx - 1 : mx + 2] = 0.60
            height[my - 1 : my + 2, wx0:wx1] = 0.60

            # Balcony parapet & shadow cast below
            if balcony and fl < floors - 1:
                bh = max(12, int((wy1 - wy0) * 0.34))
                by0 = wy1 - bh
                diff[by0 : wy1 + 4, wx0 - 6 : wx1 + 6] = np.array(trim_rgb, dtype=np.float32) * 0.78
                # Vertical iron/glass balustrade bars
                for bx in range(wx0 - 4, wx1 + 4, 8):
                    diff[by0 + 2 : wy1 + 2, bx : bx + 2] *= 0.45
                height[by0 : wy1 + 4, wx0 - 6 : wx1 + 6] = 0.95
                ao[wy1 + 4 : min(sz, wy1 + 14), wx0 - 6 : wx1 + 6] *= 0.58

    _save_jpg(np.clip(diff, 0, 255).astype(np.uint8), p_diff)
    _save_jpg(_height_to_normal(height, strength=3.0), p_norm)
    arm = np.clip(np.stack([ao, rough, metal], axis=-1) * 255, 0, 255).astype(np.uint8)
    _save_jpg(arm, p_arm)
    return {f"facade_{name}_diff": p_diff, f"facade_{name}_norm": p_norm, f"facade_{name}_arm": p_arm}


def _build_trackside_textures() -> dict[str, Path]:
    out: dict[str, Path] = {}
    sz = 512

    # 1. Galvanized triple-rail Armco guardrail
    p_ad, p_an, p_aa = TEX_DIR / "armco_diff.jpg", TEX_DIR / "armco_norm.jpg", TEX_DIR / "armco_arm.jpg"
    if not p_ad.is_file():
        y = np.linspace(0, 1, sz, dtype=np.float32)[:, None]
        wave = np.sin(y * 6.0 * np.pi) * 0.5 + 0.5
        grain = _tileable_fbm(sz, 201, ((16, 0.5), (64, 0.35), (128, 0.15)))
        galv = np.clip(0.58 + 0.16 * wave + 0.10 * (grain - 0.5), 0.32, 0.86)
        # Vertical post seam lines every 128 px
        posts = np.zeros((sz, sz), dtype=np.float32)
        posts[:, ::128] = 1.0
        posts[:, 1::128] = 1.0
        diff = np.stack([galv * 0.96, galv * 0.98, galv * 1.02], axis=-1)
        diff[posts > 0] *= 0.55
        _save_jpg(np.clip(diff * 255, 0, 255).astype(np.uint8), p_ad)
        h = np.clip(0.25 + 0.65 * wave - 0.25 * posts, 0, 1)
        _save_jpg(_height_to_normal(h, strength=4.2), p_an)
        arm = np.stack([
            np.clip(0.75 + 0.25 * wave - 0.3 * posts, 0.35, 1.0),
            np.clip(0.36 + 0.18 * grain, 0.22, 0.65),
            np.full((sz, sz), 0.82, dtype=np.float32),
        ], axis=-1)
        _save_jpg(np.clip(arm * 255, 0, 255).astype(np.uint8), p_aa)
    out.update(armco_diff=p_ad, armco_norm=p_an, armco_arm=p_aa)

    # 2. Weathered concrete barrier wall
    p_cd, p_cn, p_ca = TEX_DIR / "concrete_diff.jpg", TEX_DIR / "concrete_norm.jpg", TEX_DIR / "concrete_arm.jpg"
    if not p_cd.is_file():
        fbm = _tileable_fbm(sz, 202, ((8, 0.45), (32, 0.35), (128, 0.20)))
        # Vertical precast block joints + lower tyre-scuff darkening
        y = np.linspace(0, 1, sz, dtype=np.float32)[:, None]
        scuff = 1.0 - 0.28 * np.exp(-((y - 0.78) / 0.18) ** 2)
        base = np.clip((0.64 + 0.14 * (fbm - 0.5)) * scuff, 0.25, 0.84)
        joints = np.zeros((sz, sz), dtype=np.float32)
        joints[:, ::128] = 1.0
        joints[:, 1::128] = 0.7
        base *= (1.0 - 0.35 * joints)
        diff = np.stack([base * 1.01, base * 1.00, base * 0.96], axis=-1)
        _save_jpg(np.clip(diff * 255, 0, 255).astype(np.uint8), p_cd)
        _save_jpg(_height_to_normal(np.clip(fbm - 0.3 * joints, 0, 1), strength=2.6), p_cn)
        arm = np.stack([
            np.clip(0.88 - 0.35 * joints, 0.4, 1.0),
            np.clip(0.82 + 0.12 * (fbm - 0.5), 0.65, 0.96),
            np.zeros((sz, sz), dtype=np.float32),
        ], axis=-1)
        _save_jpg(np.clip(arm * 255, 0, 255).astype(np.uint8), p_ca)
    out.update(concrete_diff=p_cd, concrete_norm=p_cn, concrete_arm=p_ca)

    # 3. Red/White FIA Tecpro impact barrier
    p_td, p_tn = TEX_DIR / "tecpro_diff.jpg", TEX_DIR / "tecpro_norm.jpg"
    if not p_td.is_file():
        fbm = _tileable_fbm(sz, 203, ((16, 0.6), (64, 0.4)))
        diff = np.zeros((sz, sz, 3), dtype=np.float32)
        h = np.full((sz, sz), 0.75, dtype=np.float32)
        blk = sz // 4
        for b in range(4):
            x0, x1 = b * blk, (b + 1) * blk
            col = np.array([208, 28, 34]) if b % 2 == 0 else np.array([232, 232, 234])
            diff[:, x0:x1] = col * (0.90 + 0.16 * fbm[:, x0:x1, None])
            # Molded vertical ribs & seams
            diff[:, x0 : x0 + 4] *= 0.45
            h[:, x0 : x0 + 4] = 0.25
            for r in range(x0 + 20, x1 - 12, 28):
                h[:, r : r + 8] = 0.92
        _save_jpg(np.clip(diff, 0, 255).astype(np.uint8), p_td)
        _save_jpg(_height_to_normal(h, strength=3.0), p_tn)
    out.update(tecpro_diff=p_td, tecpro_norm=p_tn)

    # 4. Catch fence (alpha-masked chainlink mesh + horizontal tension cables + stanchions)
    p_cf = TEX_DIR / "catch_fence_rgba.png"
    if not p_cf.is_file():
        img = Image.new("RGBA", (sz, sz), (0, 0, 0, 0))
        dr = ImageDraw.Draw(img)
        # Fine diagonal diamond chainlink wires
        step = 16
        wire_col = (145, 152, 160, 175)
        for o in range(-sz, sz * 2, step):
            dr.line([(o, 0), (o + sz, sz)], fill=wire_col, width=1)
            dr.line([(o, sz), (o + sz, 0)], fill=wire_col, width=1)
        # Horizontal high-tensile FIA steel catch cables
        for cy in (48, 128, 212, 296, 380, 464):
            dr.line([(0, cy), (sz, cy)], fill=(86, 92, 98, 235), width=3)
        # Vertical galvanized support posts
        for px in (0, sz // 2):
            dr.rectangle([px, 0, px + 10, sz], fill=(120, 126, 134, 255))
        img.save(p_cf, optimize=True)
    out["catch_fence"] = p_cf

    # 5. Upgraded realistic grandstand spectator crowd texture (varied outfits, heads, depth rows)
    p_sp = TEX_DIR / "spectators_diff.jpg"
    if not p_sp.is_file():
        w, h = 1024, 512
        img = Image.new("RGB", (w, h), (38, 42, 48))
        dr = ImageDraw.Draw(img)
        rng = np.random.default_rng(205)
        # Authentic F1 race-day clothing palette (Ferrari red, McLaren papaya, Mercedes teal/black, RBR navy, white, denim, caps)
        shirts = [
            (198, 28, 34), (235, 122, 18), (28, 46, 96), (22, 146, 136),
            (236, 236, 234), (44, 48, 56), (56, 92, 146), (186, 172, 146),
            (32, 92, 54), (168, 44, 54), (82, 86, 94), (218, 192, 44),
        ]
        skins = [(222, 184, 152), (196, 152, 118), (146, 102, 74), (238, 204, 178), (112, 76, 54)]
        hairs = [(34, 28, 24), (84, 58, 38), (168, 138, 86), (188, 188, 192), (24, 24, 28)]
        rows = 8
        rh = h // rows
        for r in range(rows):
            ry = r * rh
            # Concrete bleacher riser + aisle shadow
            dr.rectangle([0, ry, w, ry + rh], fill=(54, 58, 66))
            dr.rectangle([0, ry + rh - 12, w, ry + rh], fill=(28, 30, 36))
            x = 6
            while x < w - 18:
                if rng.random() < 0.14:
                    # Occasional empty seat showing colored grandstand shell
                    dr.rounded_rectangle([x + 2, ry + 18, x + 22, ry + rh - 10], radius=4, fill=(78, 84, 96))
                    x += 26
                    continue
                sh = shirts[int(rng.integers(0, len(shirts)))]
                sk = skins[int(rng.integers(0, len(skins)))]
                hr = hairs[int(rng.integers(0, len(hairs)))]
                jy = int(rng.integers(-3, 4))
                # Torso / shoulders
                dr.rounded_rectangle([x, ry + 20 + jy, x + 22, ry + rh - 6], radius=7, fill=sh)
                # Subtle shoulder shading
                dr.line([(x + 2, ry + rh - 8), (x + 20, ry + rh - 8)], fill=(int(sh[0]*0.6), int(sh[1]*0.6), int(sh[2]*0.6)), width=3)
                # Head
                dr.ellipse([x + 5, ry + 6 + jy, x + 17, ry + 20 + jy], fill=sk)
                # Hair or F1 team cap
                if rng.random() < 0.35:
                    cap = shirts[int(rng.integers(0, 6))]
                    dr.pieslice([x + 4, ry + 4 + jy, x + 18, ry + 16 + jy], 180, 360, fill=cap)
                else:
                    dr.pieslice([x + 5, ry + 5 + jy, x + 17, ry + 16 + jy], 180, 360, fill=hr)
                x += int(rng.integers(22, 28))
        img = img.filter(ImageFilter.GaussianBlur(radius=0.35))
        img.save(p_sp, quality=90, optimize=True)
    out["spectators_diff"] = p_sp

    # 6. Sponsor board ribbon (authentic neutral F1 broadcast palette)
    p_sb = TEX_DIR / "sponsor_board_diff.jpg"
    if not p_sb.is_file():
        w, h = 1024, 128
        img = Image.new("RGB", (w, h), (16, 22, 34))
        dr = ImageDraw.Draw(img)
        panels = [
            ((12, 84, 52), (236, 204, 88), "GRAND PRIX"),
            ((220, 220, 222), (206, 24, 30), "MOTORSPORT"),
            ((14, 32, 68), (242, 244, 248), "WORLD CHAMPIONSHIP"),
            ((204, 28, 32), (246, 246, 246), "CHRONOGRAPH"),
        ]
        pw = w // len(panels)
        for i, (bg, fg, txt) in enumerate(panels):
            dr.rectangle([i * pw, 0, (i + 1) * pw, h], fill=bg)
            dr.rectangle([i * pw, 0, (i + 1) * pw, 8], fill=fg)
            dr.rectangle([i * pw, h - 8, (i + 1) * pw, h], fill=fg)
            # Clean geometric typographic stripes
            cx = i * pw + pw // 2
            dr.rectangle([cx - 82, 46, cx + 82, 56], fill=fg)
            dr.rectangle([cx - 58, 66, cx + 58, 76], fill=fg)
        img.save(p_sb, quality=92, optimize=True)
    out["sponsor_diff"] = p_sb

    # 7. Water micro-ripple normal map
    p_wn = TEX_DIR / "water_normal.jpg"
    if not p_wn.is_file():
        w1 = _tileable_fbm(sz, 206, ((12, 0.45), (32, 0.35), (96, 0.20)))
        w2 = _tileable_fbm(sz, 207, ((18, 0.50), (48, 0.30), (128, 0.20)))
        _save_jpg(_height_to_normal(0.55 * w1 + 0.45 * w2, strength=1.8), p_wn)
    out["water_norm"] = p_wn

    return out


def ensure_textures() -> dict[str, Path]:
    """Generate and cache all shared offline PBR textures, returning a lookup dict."""
    TEX_DIR.mkdir(parents=True, exist_ok=True)
    tex: dict[str, Path] = {}
    tex.update(_build_asphalt_textures())
    tex.update(_build_trackside_textures())

    # 6 distinct architectural facade PBR suites
    styles = [
        ("belleepoque", (218, 194, 152), (238, 228, 206), (52, 72, 92), (248, 212, 138), True, False, 0.08, 301),
        ("riviera",     (228, 178, 138), (242, 232, 214), (48, 74, 94), (246, 208, 132), True, False, 0.06, 302),
        ("tower",       (168, 176, 184), (212, 218, 224), (62, 96, 128), (244, 226, 176), False, True, 0.14, 303),
        ("subtropical", (232, 230, 224), (206, 208, 212), (56, 88, 114), (244, 224, 168), True, False, 0.08, 304),
        ("paddock",     (216, 220, 224), (48, 54, 62),    (38, 56, 76),  (242, 240, 224), False, True, 0.35, 305),
        ("night_tower", (46, 52, 64),    (78, 86, 102),   (28, 42, 62),  (252, 220, 148), False, True, 0.58, 306),
    ]
    for args in styles:
        tex.update(_build_facade_style(*args))

    # Prefer CC0 PolyHaven normals if already cached in build/miami/sources/
    for key, cc0_rel in (
        ("cc0_asphalt_norm", "asphalt_track/nor_gl.jpg"),
        ("cc0_concrete_norm", "precast_concrete_wall/nor_gl.jpg"),
    ):
        p = CC0_SRC / cc0_rel
        if p.is_file():
            tex[key] = p

    # W3-MAT shared library (new keys only, never generated here): see build_shared() below.
    try:
        tex.update(shared_textures())
    except Exception:  # pragma: no cover - a broken shared folder must never break a circuit build
        pass
    return tex


# =============================================================================
# W3-MAT shared material library: unreal/Assets/_shared/textures
# =============================================================================
# The legacy keys above (asphalt_diff, concrete_norm, facade_*_diff, ...) keep their file names and content:
# wave-2 circuit builds embed them in <Stem>Venue.glb. Everything below is NEW and lives under its own keys
# ("shared_<name>") and file names. It is built once by
#
#     cd unreal/Tools && uv run --with numpy --with pillow --with scipy --with pyproj \
#         python -m circuit_builder.textures --shared [--force] [--check]
#
# which downloads CC0 scans (Poly Haven, licence CC0-1.0) into build/textures/cc0/ and writes the processed set
# plus manifest.json into unreal/Assets/_shared/textures/. UE imports it with
# unreal/StintUE5/Content/Python/import_details.py (sRGB/compression per manifest entry) into
# /Game/Stint/Effects/Surfaces and the M_* materials in build_surfaces.py / cinema_materials.py /
# ground_materials.py sample it. ensure_textures() only REPORTS shared files that already exist (no network,
# no generation), so concurrent circuit builds never race on it.
#
# Normal-map convention: every shared *_N texture is DirectX (UE, green = -Y, "Y-"), imported directly with
# TC_NORMALMAP and no green flip. glTF-embedded normals (normalTexture) are flipped by UE's Interchange glTF
# translator (OpenGL -> DirectX), so they must be OpenGL. See normal_convention() and check_normals().

import hashlib as _hashlib
import json as _json
import os as _os
import urllib.request as _urlreq
import zlib as _zlib

SHARED_DIR = ROOT / "unreal/Assets/_shared/textures"
CC0_CACHE = TEX_DIR / "cc0"
SHARED_VERSION = 1
_PH_FILES = "https://api.polyhaven.com/files/{}"

# Poly Haven asset -> (resolution, maps, real-world tile edge in metres). All CC0-1.0.
CC0_ASSETS: dict[str, tuple[str, tuple[str, ...], float]] = {
    "asphalt_track": ("2k", ("Diffuse", "arm", "nor_dx", "Displacement"), 2.0),
    "asphalt_04": ("2k", ("Diffuse", "arm", "nor_dx", "Displacement"), 4.04),
    "clean_asphalt": ("2k", ("Diffuse", "arm", "nor_dx", "Displacement"), 2.1),
    "painted_concrete": ("2k", ("Diffuse", "arm", "nor_dx"), 2.0),
    "concrete_wall_004": ("2k", ("Diffuse", "arm", "nor_dx"), 2.0),
    "metal_plate_02": ("1k", ("Diffuse", "arm", "nor_dx"), 2.0),
    "leafy_grass": ("2k", ("Diffuse", "nor_dx"), 2.0),
    "withered_grass": ("2k", ("Diffuse", "nor_dx"), 2.0),
    "coast_sand_01": ("2k", ("Diffuse", "nor_dx"), 15.0),
    "forest_leaves_02": ("2k", ("Diffuse", "nor_dx"), 3.0),
    "gravel_floor_03": ("2k", ("Diffuse", "nor_dx"), 2.5),
    "dry_ground_01": ("2k", ("Diffuse", "nor_dx"), 4.0),
    "white_plaster_rough_01": ("1k", ("Diffuse", "nor_dx"), 1.0),
    "painted_plaster_wall": ("1k", ("Diffuse", "nor_dx"), 2.0),
    "beige_wall_001": ("1k", ("Diffuse", "nor_dx"), 3.0),
    "brick_wall_001": ("1k", ("Diffuse", "nor_dx"), 3.0),
    "concrete_tile_facade": ("1k", ("Diffuse", "nor_dx"), 2.09),
    "rectangular_facade_tiles": ("1k", ("Diffuse", "nor_dx"), 2.0),
    "corrugated_iron": ("1k", ("Diffuse", "nor_dx"), 1.12),
}

# ambientCG (CC0-1.0) photographed facades used for some atlas cells: asset -> tile height in metres (square tiles).
ACG_FACADES: dict[str, tuple[str, float]] = {
    "glass_office": ("Facade006", 28.8),
    "italian_brick": ("Facade018A", 19.8),
    "tower": ("Facade019A", 21.6),
    "night_tower": ("Facade024A", 40.0),
    "hotel": ("Facade025A", 48.0),
}
_ACG_URL = "https://ambientcg.com/get?file={}_1K-JPG.zip"

# Facade atlas: 4 x 4 cells, each cell = one building UV tile (22 m wide x 24 m tall, environment._extrude).
# Cell order is the contract with M_Streetfront (cinema_materials.py: the "Style" index and the fam[] families).
FACADE_ARCHETYPES: tuple[str, ...] = (
    "glass_office", "concrete_grandstand", "metal_pit_building", "european_residential",
    "japanese", "gulf", "riviera", "industrial",
    "exhibition_hall", "hotel", "belle_epoque", "subtropical",
    "night_tower", "italian_brick", "tower", "paddock",
)

# Fictional, generic trackside creatives (no real brands, marks or logos). Word marks are invented.
BOARD_BRANDS: tuple[tuple[str, str, tuple[int, int, int], tuple[int, int, int], tuple[int, int, int]], ...] = (
    ("ZELVORA", "PRECISION TIMING", (18, 22, 30), (236, 238, 242), (214, 36, 44)),
    ("QUANDRIX", "MOBILITY", (246, 206, 24), (20, 20, 22), (20, 20, 22)),
    ("AEROLUNE", "AIRWAYS", (14, 46, 102), (244, 246, 250), (120, 190, 255)),
    ("FENNOX", "LUBRICANTS", (206, 22, 32), (250, 250, 250), (250, 200, 40)),
    ("BRIVANT", "ENERGY", (0, 90, 140), (246, 248, 246), (180, 230, 60)),
    ("TALVEX", "TELECOM", (90, 30, 150), (250, 250, 252), (255, 170, 40)),
    ("CORVANTA", "BANKING", (10, 10, 12), (226, 190, 92), (226, 190, 92)),
    ("LUMIVEX", "ELECTRONICS", (240, 240, 242), (16, 60, 160), (230, 40, 60)),
    ("NORDAXA", "LOGISTICS", (232, 92, 18), (255, 255, 255), (30, 30, 34)),
    ("VELDRANO", "TYRES", (40, 40, 46), (250, 250, 250), (60, 200, 120)),
    ("VANTRIK", "CLOUD", (24, 160, 220), (255, 255, 255), (10, 40, 80)),
    ("SOLENNA", "MINERAL WATER", (226, 244, 252), (0, 96, 170), (0, 160, 220)),
    ("OKTAVIO", "WATCHES", (70, 22, 44), (226, 228, 232), (226, 228, 232)),
    ("HELIX9", "PAYMENTS", (20, 24, 60), (120, 240, 200), (255, 255, 255)),
    ("MARVENT", "MOTOR OIL", (30, 30, 30), (255, 90, 20), (255, 255, 255)),
    ("ISKRAVA", "BEVERAGES", (240, 120, 0), (255, 255, 255), (40, 20, 10)),
)
# Generic event words per circuit language (plain words, no event marks).
BOARD_EVENT_WORDS: tuple[str, ...] = ("GRAND PRIX", "GRAN PREMIO", "GRANDE PRÊMIO", "GROSSER PREIS", "GROTE PRIJS",
                                      "NAGYDÍJ", "WORLD CHAMPIONSHIP", "RACE DAY")


def _seed32(tag: str) -> int:
    return _zlib.crc32(tag.encode("utf-8")) & 0x7FFFFFFF


def _srgb_to_lin(a: np.ndarray) -> np.ndarray:
    a = np.asarray(a, dtype=np.float32)
    return np.where(a <= 0.04045, a / 12.92, ((a + 0.055) / 1.055) ** 2.4).astype(np.float32)


def _lin_to_srgb(a: np.ndarray) -> np.ndarray:
    a = np.clip(np.asarray(a, dtype=np.float32), 0.0, 1.0)
    return np.where(a <= 0.0031308, a * 12.92, 1.055 * np.power(a, 1 / 2.4) - 0.055).astype(np.float32)


def _lum(lin_rgb: np.ndarray) -> np.ndarray:
    return lin_rgb[..., 0] * 0.2126 + lin_rgb[..., 1] * 0.7152 + lin_rgb[..., 2] * 0.0722


def _atomic_save(img: Image.Image, path: Path, **kw) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.stem}.{_os.getpid()}.tmp{path.suffix}")
    img.save(tmp, **kw)
    _os.replace(tmp, path)
    return path


def _save_lin_albedo(lin: np.ndarray, path: Path) -> Path:
    arr = np.clip(_lin_to_srgb(lin) * 255.0 + 0.5, 0, 255).astype(np.uint8)
    return _atomic_save(Image.fromarray(arr, "RGB"), path, quality=93, optimize=True)


def _save_u8(arr01: np.ndarray, path: Path, mode: str) -> Path:
    arr = np.clip(np.asarray(arr01) * 255.0 + 0.5, 0, 255).astype(np.uint8)
    kw = {"optimize": True} if path.suffix == ".png" else {"quality": 93, "optimize": True}
    return _atomic_save(Image.fromarray(arr, mode), path, **kw)


def _load_rgb01(path: Path, size: int | None = None) -> np.ndarray:
    im = Image.open(path).convert("RGB")
    if size and im.size != (size, size):
        im = im.resize((size, size), Image.Resampling.LANCZOS)
    return np.asarray(im, dtype=np.float32) / 255.0


def _load_l01(path: Path, size: int | None = None) -> np.ndarray:
    im = Image.open(path)
    if im.mode in ("I;16", "I;16B", "I;16L", "I", "F"):
        a = np.asarray(im, dtype=np.float32)
        a = (a - a.min()) / max(1e-6, float(a.max() - a.min()))
        if size and a.shape != (size, size):
            a = np.asarray(Image.fromarray(a, "F").resize((size, size), Image.Resampling.BILINEAR), dtype=np.float32)
        return a
    im = im.convert("L")
    if size and im.size != (size, size):
        im = im.resize((size, size), Image.Resampling.LANCZOS)
    return np.asarray(im, dtype=np.float32) / 255.0


# ---------------------------------------------------------------------------
# Normal maps: generation with an explicit convention + blind convention detection
# ---------------------------------------------------------------------------
def height_to_normal(height: np.ndarray, strength: float = 2.4, convention: str = "dx") -> np.ndarray:
    """Tileable height (rows = +V downwards in the image) -> uint8 RGB tangent-space normal map.

    convention "dx": DirectX / Unreal (green = -dh/drow: the side of a bump facing the top of the image is dark).
    convention "gl": OpenGL / glTF (green = +dh/drow: the top-facing side is bright).
    The legacy _height_to_normal() above writes the "dx" form (its docstring says OpenGL; it is not)."""
    gx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * 0.5 * strength
    gy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * 0.5 * strength
    nx = -gx
    ny = -gy if convention == "dx" else gy
    nz = np.ones_like(height)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    rgb = np.stack([nx * inv, ny * inv, nz * inv], axis=-1) * 0.5 + 0.5
    return np.clip(rgb * 255.0 + 0.5, 0, 255).astype(np.uint8)


def normal_convention(path_or_arr, max_px: int = 1024) -> dict:
    """Blind DirectX/OpenGL detection of a tangent-space normal map (integrability test).

    A height field h gives a curl-free gradient. In image coordinates (col, row) a DirectX map stores
    (-dh/dcol, -dh/drow), an OpenGL map (-dh/dcol, +dh/drow). The convention whose implied gradient field
    has the smaller curl energy is the encoded one. Returns {"convention", "ratio", "confidence"}; ratio =
    curl_gl / curl_dx (> 1 means DirectX)."""
    if isinstance(path_or_arr, (str, Path)):
        im = Image.open(path_or_arr).convert("RGB")
        if max(im.size) > max_px:
            im = im.resize((max_px, max_px * im.size[1] // im.size[0]), Image.Resampling.BOX)
        a = np.asarray(im, dtype=np.float32) / 255.0
    else:
        a = np.asarray(path_or_arr, dtype=np.float32)
        if a.max() > 1.5:
            a = a / 255.0
    nx = a[..., 0] * 2 - 1
    ny = a[..., 1] * 2 - 1
    nz = np.maximum(a[..., 2] * 2 - 1, 0.15)
    gx, gy = -nx / nz, -ny / nz  # dx hypothesis: g = (dh/dcol, dh/drow)

    def curl(px, py):
        dpy_dc = (np.roll(py, -1, 1) - np.roll(py, 1, 1)) * 0.5
        dpx_dr = (np.roll(px, -1, 0) - np.roll(px, 1, 0)) * 0.5
        return float(np.mean((dpy_dc - dpx_dr) ** 2))

    c_dx = curl(gx, gy)
    c_gl = curl(gx, -gy)
    ratio = c_gl / max(c_dx, 1e-12)
    conv = "dx" if ratio > 1.0 else "gl"
    conf = abs(np.log(max(ratio, 1e-9)))
    return {"convention": conv, "ratio": round(ratio, 4), "confidence": round(float(conf), 4),
            "flat": bool(max(c_dx, c_gl) < 1e-7)}


def bump_selftest() -> dict:
    """Known-bump test: a hemispherical bump through height_to_normal must decode with the stated convention,
    and the detector must recover it. Also checks the DirectX rule on the bump's top half (green < 0.5)."""
    n = 256
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    r = np.hypot(xx - n / 2, yy - n / 2) / (n * 0.3)
    h = np.sqrt(np.clip(1 - r * r, 0, 1))
    out = {}
    for conv in ("dx", "gl"):
        nm = height_to_normal(h, strength=40.0, convention=conv)
        top = nm[int(n * 0.30):int(n * 0.42), n // 2 - 4:n // 2 + 4, 1].mean() / 255.0
        bottom = nm[int(n * 0.58):int(n * 0.70), n // 2 - 4:n // 2 + 4, 1].mean() / 255.0
        det = normal_convention(nm)
        out[conv] = {"green_top": round(float(top), 3), "green_bottom": round(float(bottom), 3), "detected": det}
    ok = (out["dx"]["green_top"] < 0.5 < out["dx"]["green_bottom"] and out["gl"]["green_top"] > 0.5 > out["gl"]["green_bottom"]
          and out["dx"]["detected"]["convention"] == "dx" and out["gl"]["detected"]["convention"] == "gl")
    legacy = _height_to_normal(h, strength=40.0)
    out["legacy_height_to_normal"] = normal_convention(legacy)
    out["pass"] = bool(ok)
    return out


# ---------------------------------------------------------------------------
# CC0 download cache
# ---------------------------------------------------------------------------
def _get(url: str, timeout: int) -> bytes:
    req = _urlreq.Request(url, headers={"User-Agent": "texture-fetch/1.0"})
    with _urlreq.urlopen(req, timeout=timeout) as r:
        return r.read()


def _fetch_cc0(asset: str, res: str, maps: tuple[str, ...]) -> dict[str, Path]:
    d = CC0_CACHE / asset
    d.mkdir(parents=True, exist_ok=True)
    listing = d / "files.json"
    if not listing.is_file():
        listing.write_bytes(_get(_PH_FILES.format(asset), 60))
    files = _json.loads(listing.read_text())
    out: dict[str, Path] = {}
    for m in maps:
        ext = "png" if m == "Displacement" else "jpg"
        entry = files[m][res][ext]
        p = d / f"{m}_{res}.{ext}"
        if not p.is_file() or _hashlib.md5(p.read_bytes()).hexdigest() != entry.get("md5", ""):
            tmp = p.with_suffix(p.suffix + ".part")
            tmp.write_bytes(_get(entry["url"], 300))
            _os.replace(tmp, p)
        out[m] = p
    return out


def _cc0(asset: str) -> dict[str, Path]:
    res, maps, _tile = CC0_ASSETS[asset]
    return _fetch_cc0(asset, res, maps)


# ---------------------------------------------------------------------------
# Tileable spectral noise
# ---------------------------------------------------------------------------
def _spectral_noise(n: int, seed: int, f0: float, f1: float, slope: float = 1.0, aniso: tuple[float, float] = (1.0, 1.0)) -> np.ndarray:
    """Tileable band-limited noise, frequencies f0..f1 cycles per tile, power ~ f^-slope. Zero mean, unit std."""
    rng = np.random.default_rng(seed)
    w = rng.normal(size=(n, n)).astype(np.float32)
    F = np.fft.rfft2(w)
    fy = np.fft.fftfreq(n)[:, None] * n * aniso[1]
    fx = np.fft.rfftfreq(n)[None, :] * n * aniso[0]
    f = np.hypot(fx, fy)
    band = np.exp(-((np.log(np.maximum(f, 1e-6)) - np.log(np.sqrt(f0 * f1))) / max(1e-3, np.log(f1 / f0) * 0.6)) ** 2)
    amp = band * np.power(np.maximum(f, 1.0), -slope * 0.5)
    amp[0, 0] = 0.0
    out = np.fft.irfft2(F * amp, s=(n, n)).astype(np.float32)
    return (out - out.mean()) / max(1e-6, float(out.std()))


def _fbm(n: int, seed: int, lo: float = 2.0, hi: float = 128.0) -> np.ndarray:
    return _spectral_noise(n, seed, lo, hi, slope=2.0)


def _resize01(a: np.ndarray, w: int, h: int) -> np.ndarray:
    return np.asarray(Image.fromarray(a.astype(np.float32), "F").resize((w, h), Image.Resampling.BICUBIC), dtype=np.float32)


# ---------------------------------------------------------------------------
# Individual shared outputs
# ---------------------------------------------------------------------------
def _calibrate(rgb01: np.ndarray, target_y: float, tint=(1.0, 1.0, 1.0), gamma: float = 1.0) -> np.ndarray:
    """sRGB [0..1] scan -> linear albedo with mean luminance target_y, neutralised cast times tint, and the
    luminance contrast scaled by gamma in log space (gamma < 1 compresses)."""
    lin = _srgb_to_lin(rgb01)
    y = np.maximum(_lum(lin), 1e-5)
    m = lin.reshape(-1, 3).mean(0)
    chroma = lin / np.maximum(y[..., None], 1e-5)
    mean_chroma = m / max(1e-6, float(_lum(m[None, :])[0]))
    t = np.asarray(tint, np.float32)
    t = t / float(_lum(t[None, :])[0])
    chroma = chroma / mean_chroma * t
    ylog = np.log(y)
    ynew = np.exp((ylog - ylog.mean()) * gamma)
    ynew = ynew / ynew.mean() * target_y
    return np.clip(chroma * ynew[..., None], 0.0, 1.0)


def _build_asphalt_sets(out: dict) -> None:
    # name, source, target mean linear luminance, tint, log-contrast
    sets = (
        ("AsphaltMain", "asphalt_track", 0.082, (1.03, 1.0, 0.95), 0.80),
        ("AsphaltStreet", "asphalt_04", 0.092, (1.02, 1.0, 0.96), 0.85),
        ("AsphaltFresh", "clean_asphalt", 0.064, (1.0, 1.0, 0.985), 0.90),
    )
    for name, src, ty, tint, g in sets:
        f = _cc0(src)
        n = 2048
        alb = _calibrate(_load_rgb01(f["Diffuse"], n), ty, tint, g)
        _save_lin_albedo(alb, SHARED_DIR / f"T_{name}_D.jpg")
        nrm = np.asarray(Image.open(f["nor_dx"]).convert("RGB").resize((n, n), Image.Resampling.LANCZOS))
        _atomic_save(Image.fromarray(nrm, "RGB"), SHARED_DIR / f"T_{name}_N.png", optimize=True)
        arm = _load_rgb01(f["arm"], n)
        disp = _load_l01(f["Displacement"], n)
        disp = (disp - disp.min()) / max(1e-6, float(disp.max() - disp.min()))
        m = np.dstack([arm[..., 0], arm[..., 1], disp, np.ones((n, n), np.float32)])
        _save_u8(m, SHARED_DIR / f"T_{name}_M.png", "RGBA")
        out[name] = {"albedo_mean_linear": round(float(_lum(alb).mean()), 4),
                     "albedo_mean_rgb_linear": [round(float(v), 4) for v in alb.reshape(-1, 3).mean(0)],
                     "roughness_mean": round(float(arm[..., 1].mean()), 3), "tile_m": CC0_ASSETS[src][2], "source": f"polyhaven:{src}"}


def _build_noise(out: dict) -> None:
    n = 1024
    r = _fbm(n, 9101, 2, 96)
    g = _fbm(n, 9102, 3, 160)
    blot = _spectral_noise(n, 9103, 3, 12, slope=1.0)
    b = 1.0 / (1.0 + np.exp(-(blot - 0.6) * 3.0))
    a = _spectral_noise(n, 9104, 200, 480, slope=0.0)
    arr = np.dstack([0.5 + 0.17 * r, 0.5 + 0.17 * g, b, 0.5 + 0.17 * a])
    _save_u8(np.clip(arr, 0, 1), SHARED_DIR / "T_Noise.png", "RGBA")
    out["Noise"] = {"channels": "R fbm(2-96/tile) G fbm(3-160) B blotches(3-12) A speckle(200-480)"}


def _build_kerb_detail(out: dict) -> None:
    """World-space 1 m kerb surface detail: chipped paint over concrete. DX normal + mask."""
    n = 1024
    f = _cc0("painted_concrete")
    base_n = np.asarray(Image.open(f["nor_dx"]).convert("RGB").resize((n, n), Image.Resampling.LANCZOS), np.float32) / 255.0
    chips_src = _spectral_noise(n, 9201, 18, 90, slope=0.5)
    chips = np.clip((chips_src - 1.55) * 2.5, 0, 1)
    smear = np.clip((_spectral_noise(n, 9202, 4, 20, slope=1.0) - 0.7) * 1.6, 0, 1)
    grit = np.clip(0.5 + 0.25 * _spectral_noise(n, 9203, 60, 300, slope=0.3), 0, 1)
    height = 0.6 - 0.35 * chips + 0.04 * _spectral_noise(n, 9204, 30, 200, slope=0.5)
    chip_n = height_to_normal(height, strength=6.0, convention="dx").astype(np.float32) / 255.0
    nn = (base_n * 2 - 1) * np.array([0.6, 0.6, 1.0]) + (chip_n * 2 - 1) * np.array([1.0, 1.0, 0.0])
    nn /= np.linalg.norm(nn, axis=-1, keepdims=True)
    _save_u8(nn * 0.5 + 0.5, SHARED_DIR / "T_KerbDetail_N.png", "RGB")
    _save_u8(np.dstack([chips, smear, grit, np.clip(height, 0, 1)]), SHARED_DIR / "T_KerbDetail_M.png", "RGBA")
    out["KerbDetail"] = {"tile_m": 1.0, "mask": "R paint chips, G rubber smear, B grit, A height"}


def _barrier_canvas(w: int = 2048, h: int = 512):
    """u in metres along (0..4), v in metres up (0..1.05); image row 0 = V 0 = bottom of the barrier."""
    u = (np.arange(w, dtype=np.float32) + 0.5) / w * 4.0
    v = (np.arange(h, dtype=np.float32) + 0.5) / h
    return np.meshgrid(u, v)


def _build_armco(out: dict) -> None:
    w, h = 2048, 512
    U, V = _barrier_canvas(w, h)
    vm = V * 1.05
    # zinc spangle: band-limited speckle (2-8 mm crystals) plus faint mill streaks along the rail
    spang = _spectral_noise(w, 9300, 300, 900, slope=0.0)[:h, :w] * 0.7 + 0.3 * _resize01(_spectral_noise(512, 9303, 2, 30, aniso=(4.0, 1.0)), w, h)
    spang = (spang - spang.mean()) / max(1e-6, spang.std())
    # three W-beam rails (each 0.31 m, two corrugations), posts behind every 2 m, splice bolts every 4 m
    rails = ((0.10, 0.41), (0.42, 0.73), (0.74, 1.05))
    rail = np.zeros_like(vm)
    height = np.full_like(vm, 0.15)
    for a, b in rails:
        m = (vm >= a) & (vm < b)
        t = (vm - a) / (b - a)
        rail[m] = 1.0
        height[m] = 0.55 + 0.42 * np.sin(np.pi * 2 * t[m] - np.pi / 2) * 0.5 + 0.21 * (1 - np.abs(2 * t[m] - 1) ** 6)
    post = (np.abs(((U + 1.0) % 2.0) - 1.0) < 0.075) & (rail < 0.5)
    height[post] = 0.30
    bolts = np.zeros_like(vm)
    for a, b in rails:
        for vc in (a + 0.08 * (b - a) + 0.07, b - 0.08 * (b - a) - 0.07):
            for uc in (0.0, 0.07, 0.14, 2.0):
                for uu in (uc, uc + 4.0):
                    d = np.hypot((U - uu) / 1.0, vm - vc)
                    bolts = np.maximum(bolts, np.clip(1 - d / 0.012, 0, 1))
    height = height + 0.05 * bolts
    grime = np.clip(1.0 - vm / 0.55, 0, 1) ** 1.5
    streak = np.clip(0.5 + 0.5 * _resize01(_spectral_noise(512, 9301, 2, 40, aniso=(3.0, 1.0)), w, h), 0, 1)
    tyre = np.clip((_resize01(_spectral_noise(512, 9302, 3, 30, aniso=(6.0, 1.0)), w, h) - 1.2) * 1.2, 0, 1) * np.exp(-((vm - 0.3) / 0.12) ** 2)
    zinc = np.array([0.56, 0.57, 0.585], np.float32)
    base = zinc[None, None, :] * (1.0 + 0.07 * spang[..., None]) * (1.0 - 0.18 * (grime * streak)[..., None])
    base = base * (1 - 0.65 * tyre[..., None]) + np.array([0.02, 0.02, 0.02]) * 0.65 * tyre[..., None]
    gap = (rail < 0.5) & ~post
    base[gap] = base[gap] * 0.25
    base[post] = np.array([0.32, 0.33, 0.34])
    metal = np.where(gap, 0.0, 1.0) * (1 - 0.8 * tyre)
    rough = np.clip(0.34 + 0.06 * spang + 0.22 * grime * streak + 0.3 * tyre, 0.18, 0.9)
    ao = np.clip(1.0 - 0.55 * (rail < 0.5) - 0.25 * (height < 0.45) * rail, 0.25, 1.0)
    _save_lin_albedo(base, SHARED_DIR / "T_Armco_D.jpg")
    _atomic_save(Image.fromarray(height_to_normal(height, strength=26.0, convention="dx"), "RGB"), SHARED_DIR / "T_Armco_N.png", optimize=True)
    _save_u8(np.dstack([ao, rough, metal, np.clip(height, 0, 1)]), SHARED_DIR / "T_Armco_M.png", "RGBA")
    out["Armco"] = {"tile_m": [4.0, 1.05], "uv": "U along 4 m, V up 1.05 m (V0 bottom)", "albedo_mean_linear": round(float(_lum(base).mean()), 3)}


def _build_concrete(out: dict) -> None:
    w, h = 2048, 512
    U, V = _barrier_canvas(w, h)
    vm = V * 1.05
    f = _cc0("concrete_wall_004")
    tile = _load_rgb01(f["Diffuse"], 1024)
    nrm = np.asarray(Image.open(f["nor_dx"]).convert("RGB").resize((1024, 1024), Image.Resampling.LANCZOS), np.float32) / 255.0
    # 2 m scan tile -> 4 m x 1.05 m canvas: 2 repeats along, 0.525 of a tile vertically (rows 0..537)
    rows = int(1024 * 0.525)
    t2 = np.concatenate([tile[:rows], tile[:rows]], axis=1)
    n2 = np.concatenate([nrm[:rows], nrm[:rows]], axis=1)
    t2 = np.asarray(Image.fromarray((t2 * 255).astype(np.uint8)).resize((w, h), Image.Resampling.LANCZOS), np.float32) / 255.0
    n2 = np.asarray(Image.fromarray((n2 * 255).astype(np.uint8)).resize((w, h), Image.Resampling.LANCZOS), np.float32) / 255.0
    alb = _calibrate(t2, 0.30, (1.02, 1.0, 0.95), 0.9)
    joint = np.clip(1 - np.minimum(U, 4.0 - U) / 0.012, 0, 1)
    top = np.clip((vm - 1.0) / 0.05, 0, 1)
    grime = np.clip(1.0 - vm / 0.6, 0, 1) ** 1.4 * np.clip(0.6 + 0.4 * _resize01(_spectral_noise(256, 9401, 2, 20, aniso=(3.0, 1)), w, h), 0, 1)
    rub_n = _resize01(_spectral_noise(512, 9402, 2, 60, aniso=(6.0, 1.0)), w, h)
    tyre = np.clip((rub_n - 1.0) * 0.9, 0, 1) * np.exp(-((vm - 0.22) / 0.12) ** 2)
    alb = alb * (1 - 0.35 * grime[..., None]) * (1 - 0.55 * joint[..., None])
    alb = alb * (1 - 0.85 * tyre[..., None]) + 0.025 * 0.85 * tyre[..., None]
    height = 0.6 - 0.5 * joint - 0.2 * top
    jn = height_to_normal(height, strength=10.0, convention="dx").astype(np.float32) / 255.0
    nn = (n2 * 2 - 1) * np.array([0.8, 0.8, 1.0]) + (jn * 2 - 1) * np.array([1.0, 1.0, 0.0])
    nn /= np.linalg.norm(nn, axis=-1, keepdims=True)
    rough = np.clip(0.82 + 0.08 * grime - 0.25 * tyre, 0.5, 0.95)
    ao = np.clip(1 - 0.6 * joint - 0.15 * grime, 0.3, 1)
    _save_lin_albedo(alb, SHARED_DIR / "T_Concrete_D.jpg")
    _save_u8(nn * 0.5 + 0.5, SHARED_DIR / "T_Concrete_N.png", "RGB")
    _save_u8(np.dstack([ao, rough, np.zeros_like(ao), np.clip(height, 0, 1)]), SHARED_DIR / "T_Concrete_M.png", "RGBA")
    out["Concrete"] = {"tile_m": [4.0, 1.05], "albedo_mean_linear": round(float(_lum(alb).mean()), 3)}


def _build_tecpro(out: dict) -> None:
    w, h = 2048, 512
    U, V = _barrier_canvas(w, h)
    vm = V * 1.08
    block = np.floor(U / 1.0).astype(int)
    fu = U - block
    red = np.array(_srgb_to_lin(np.array([200, 24, 30]) / 255.0))
    white = np.array(_srgb_to_lin(np.array([226, 228, 230]) / 255.0))
    col = np.where((block % 2 == 0)[..., None], red[None, None, :], white[None, None, :])
    seam = np.clip(1 - np.minimum(fu, 1 - fu) / 0.02, 0, 1)
    ribs = 0.5 + 0.5 * np.cos(2 * np.pi * vm / 0.18)
    strap = np.exp(-((vm - 0.27) / 0.025) ** 2) + np.exp(-((vm - 0.81) / 0.025) ** 2)
    height = 0.55 + 0.12 * ribs * (1 - seam) - 0.4 * seam - 0.08 * strap
    rough = np.clip(0.52 + 0.05 * _resize01(_spectral_noise(256, 9501, 4, 60), w, h) + 0.2 * strap, 0.35, 0.9)
    dirt = np.clip(1 - vm / 0.5, 0, 1) ** 1.6 * 0.4
    alb = col * (1 - 0.6 * seam[..., None]) * (1 - dirt[..., None]) * (1 - 0.75 * strap[..., None]) + 0.02 * strap[..., None]
    _save_lin_albedo(alb, SHARED_DIR / "T_Tecpro_D.jpg")
    _atomic_save(Image.fromarray(height_to_normal(height, strength=14.0, convention="dx"), "RGB"), SHARED_DIR / "T_Tecpro_N.png", optimize=True)
    _save_u8(np.dstack([np.clip(1 - 0.5 * seam, 0.3, 1), rough, np.zeros_like(rough), np.clip(height, 0, 1)]), SHARED_DIR / "T_Tecpro_M.png", "RGBA")
    out["Tecpro"] = {"tile_m": [4.0, 1.08], "block_m": 1.0}


def _build_water(out: dict) -> None:
    """Tileable wind-wave height (directional spectrum) -> DX normal. Sampled world-aligned in 3 octaves."""
    n = 1024
    rng = np.random.default_rng(9601)
    fy = np.fft.fftfreq(n)[:, None] * n
    fx = np.fft.fftfreq(n)[None, :] * n
    k = np.hypot(fx, fy) + 1e-6
    kp = 9.0
    spec = np.exp(-(kp / k) ** 2 * 1.25) * k ** -3.5 * (0.35 + 0.65 * (np.abs(fx) / k) ** 2)
    spec[0, 0] = 0
    ph = rng.normal(size=(n, n)) + 1j * rng.normal(size=(n, n))
    hgt = np.real(np.fft.ifft2(ph * np.sqrt(spec))).astype(np.float32)
    hgt = (hgt - hgt.mean()) / hgt.std()
    _atomic_save(Image.fromarray(height_to_normal(hgt * 0.5 + 0.5, strength=3.0, convention="dx"), "RGB"), SHARED_DIR / "T_WaterN.png", optimize=True)
    out["WaterN"] = {"tile_m": "world-aligned, shader octaves 1.6 / 7 / 31 m"}


def _build_ripples(out: dict) -> None:
    """Rain ripple flipbook: 4x4 frames of 256 px (one 0.6 m tile), DX normals, rings expand and fade."""
    fr, n = 4, 256
    rng = np.random.default_rng(9701)
    drops = rng.random((60, 3)).astype(np.float32)  # x, y, phase
    yy, xx = (np.mgrid[0:n, 0:n].astype(np.float32) + 0.5) / n
    atlas = np.zeros((n * fr, n * fr, 3), np.uint8)
    for f in range(fr * fr):
        t = f / (fr * fr)
        hgt = np.zeros((n, n), np.float32)
        for x0, y0, p in drops:
            age = (t - p) % 1.0
            if age > 0.6:
                continue
            dx = (xx - x0 + 0.5) % 1.0 - 0.5
            dy = (yy - y0 + 0.5) % 1.0 - 0.5
            r = np.hypot(dx, dy)
            rad = 0.02 + age * 0.16
            hgt += np.cos((r - rad) * 90.0) * np.exp(-((r - rad) / 0.018) ** 2) * (1 - age / 0.6) ** 2
        nm = height_to_normal(hgt * 0.5 + 0.5, strength=5.0, convention="dx")
        r0, c0 = (f // fr) * n, (f % fr) * n
        atlas[r0:r0 + n, c0:c0 + n] = nm
    _atomic_save(Image.fromarray(atlas, "RGB"), SHARED_DIR / "T_Ripples_N.png", optimize=True)
    out["Ripples"] = {"frames": 16, "layout": "4x4", "tile_m": 0.6}


def _build_terrain_layers(out: dict) -> None:
    layers = (
        ("GrassLeafy", "leafy_grass", None), ("GrassDry", "withered_grass", None), ("Sand", "coast_sand_01", None),
        ("Forest", "forest_leaves_02", None), ("Gravel", "gravel_floor_03", 0.26), ("Scrub", "dry_ground_01", None),
    )
    for name, src, target in layers:
        f = _cc0(src)
        n = 2048
        rgb = _load_rgb01(f["Diffuse"], n)
        if target is not None:
            lin = _calibrate(rgb, target, (1.03, 1.0, 0.92), 1.0)
            _save_lin_albedo(lin, SHARED_DIR / f"T_{name}_D.jpg")
        else:
            _save_u8(rgb, SHARED_DIR / f"T_{name}_D.jpg", "RGB")
            lin = _srgb_to_lin(rgb)
        nrm = Image.open(f["nor_dx"]).convert("RGB").resize((n, n), Image.Resampling.LANCZOS)
        _atomic_save(nrm, SHARED_DIR / f"T_{name}_N.png", optimize=True)
        out[name] = {"tile_m": CC0_ASSETS[src][2], "albedo_mean_linear": round(float(_lum(lin).mean()), 4), "source": f"polyhaven:{src}"}


def _font(size: int, prefer=("/System/Library/Fonts/Supplemental/Arial Black.ttf",
                             "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
                             "/System/Library/Fonts/Supplemental/DIN Condensed Bold.ttf")):
    for p in prefer:
        if Path(p).is_file():
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                continue
    return ImageFont.load_default()


def _build_boards(out: dict) -> None:
    """Generic signage atlas: 2 columns x 16 rows of 1024x128 creatives (8:1). Fictional word marks only."""
    W, H, cw, ch = 2048, 2048, 1024, 128
    img = Image.new("RGB", (W, H), (20, 20, 24))
    dr = ImageDraw.Draw(img)
    fonts = ["/System/Library/Fonts/Supplemental/Arial Black.ttf", "/System/Library/Fonts/Supplemental/DIN Condensed Bold.ttf",
             "/System/Library/Fonts/Supplemental/Futura.ttc", "/System/Library/Fonts/Supplemental/Impact.ttf",
             "/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Avenir Next.ttc"]
    creatives = []
    for i, (word, sub, bg, fg, acc) in enumerate(BOARD_BRANDS):
        creatives.append(("brand", word, sub, bg, fg, acc, fonts[i % len(fonts)]))
    for i, ev in enumerate(BOARD_EVENT_WORDS):
        bg = ((16, 20, 30), (230, 232, 236), (196, 18, 30), (12, 60, 40), (250, 200, 20), (30, 30, 34), (10, 40, 90), (240, 90, 20))[i]
        fg = (255, 255, 255) if sum(bg) < 400 else (16, 16, 18)
        creatives.append(("event", ev, "2026", bg, fg, (214, 24, 30) if sum(bg) > 400 else (250, 200, 20), fonts[(i + 2) % len(fonts)]))
    for k in range(32 - len(creatives)):
        word, sub, bg, fg, acc = BOARD_BRANDS[(k * 5 + 3) % len(BOARD_BRANDS)]
        creatives.append(("brand_alt", word, sub, fg if sum(fg) < 600 else bg, bg if sum(fg) < 600 else fg, acc, fonts[(k + 1) % len(fonts)]))
    for idx, (kind, word, sub, bg, fg, acc, fp) in enumerate(creatives[:32]):
        c, r = idx % 2, idx // 2
        x0, y0 = c * cw, r * ch
        dr.rectangle([x0, y0, x0 + cw - 1, y0 + ch - 1], fill=bg)
        dr.rectangle([x0, y0, x0 + cw - 1, y0 + 7], fill=acc)
        dr.rectangle([x0, y0 + ch - 8, x0 + cw - 1, y0 + ch - 1], fill=acc)
        try:
            f_big = ImageFont.truetype(fp, 78) if Path(fp).is_file() else _font(78)
        except Exception:
            f_big = _font(78)
        f_small = _font(22, ("/System/Library/Fonts/Supplemental/Arial Bold.ttf",))
        # simple geometric emblem (no real logo): chevron / disc / bars chosen by index
        ex = x0 + 30
        if idx % 3 == 0:
            dr.polygon([(ex, y0 + 30), (ex + 60, y0 + 64), (ex, y0 + 98), (ex + 18, y0 + 64)], fill=acc)
        elif idx % 3 == 1:
            dr.ellipse([ex, y0 + 30, ex + 68, y0 + 98], fill=acc)
            dr.ellipse([ex + 18, y0 + 48, ex + 50, y0 + 80], fill=bg)
        else:
            for b in range(4):
                dr.rectangle([ex + b * 16, y0 + 30 + b * 6, ex + b * 16 + 10, y0 + 98], fill=acc)
        tb = dr.textbbox((0, 0), word, font=f_big)
        tw, th = tb[2] - tb[0], tb[3] - tb[1]
        scale = min(1.0, (cw - 260) / max(1, tw))
        if scale < 1.0:
            try:
                f_big = ImageFont.truetype(fp, int(78 * scale)) if Path(fp).is_file() else _font(int(78 * scale))
            except Exception:
                f_big = _font(int(78 * scale))
            tb = dr.textbbox((0, 0), word, font=f_big)
            tw, th = tb[2] - tb[0], tb[3] - tb[1]
        tx = x0 + 120 + (cw - 260 - tw) // 2
        dr.text((tx - tb[0], y0 + (ch - th) // 2 - tb[1] - 8), word, font=f_big, fill=fg)
        sb = dr.textbbox((0, 0), sub, font=f_small)
        dr.text((x0 + cw - 30 - (sb[2] - sb[0]), y0 + ch - 40), sub, font=f_small, fill=fg)
    _atomic_save(img, SHARED_DIR / "T_Boards.png", optimize=True)
    out["Boards"] = {"layout": "2 cols x 16 rows, 1024x128 each (8:1)", "creatives": [c[1] for c in creatives[:32]],
                     "trademark_policy": "invented word marks and generic event words only"}


# --- facade atlas -------------------------------------------------------------
_FACADE_SPEC: dict[str, dict] = {
    # wall scan, wall tint (sRGB), storey m, bay m, window w/h fraction, glass tint (sRGB), frame (sRGB), extras
    "glass_office": dict(wall="concrete_tile_facade", tint=(150, 156, 162), storey=3.6, bay=1.5, win=(0.94, 0.86), glass=(52, 78, 96), frame=(70, 74, 80), curtain=True),
    "concrete_grandstand": dict(wall="concrete_wall_004", tint=(178, 176, 168), storey=4.0, bay=5.5, win=(0.0, 0.0), glass=(40, 44, 50), frame=(120, 120, 120), vents=True),
    "metal_pit_building": dict(wall="corrugated_iron", tint=(208, 212, 218), storey=4.0, bay=4.0, win=(0.9, 0.45), glass=(36, 52, 68), frame=(40, 44, 50), band=True),
    "european_residential": dict(wall="painted_plaster_wall", tint=(226, 206, 176), storey=3.1, bay=3.0, win=(0.42, 0.55), glass=(46, 58, 70), frame=(240, 236, 226), shutters=(76, 104, 74), balcony=True),
    "japanese": dict(wall="rectangular_facade_tiles", tint=(206, 202, 194), storey=3.2, bay=2.6, win=(0.6, 0.42), glass=(60, 72, 84), frame=(150, 150, 150), ac=True),
    "gulf": dict(wall="beige_wall_001", tint=(220, 196, 156), storey=3.6, bay=3.4, win=(0.5, 0.6), glass=(40, 60, 72), frame=(200, 180, 140), lattice=True),
    "riviera": dict(wall="white_plaster_rough_01", tint=(242, 238, 228), storey=3.0, bay=3.6, win=(0.62, 0.66), glass=(60, 86, 104), frame=(236, 236, 232), balcony=True, curved=True),
    "industrial": dict(wall="corrugated_iron", tint=(168, 172, 176), storey=8.0, bay=11.0, win=(0.5, 0.12), glass=(52, 60, 66), frame=(90, 90, 90)),
    "exhibition_hall": dict(wall="concrete_tile_facade", tint=(214, 214, 210), storey=6.0, bay=6.0, win=(0.96, 0.3), glass=(44, 66, 86), frame=(60, 64, 70), band=True),
    "hotel": dict(wall="white_plaster_rough_01", tint=(232, 226, 214), storey=3.2, bay=3.2, win=(0.55, 0.62), glass=(50, 72, 92), frame=(180, 176, 170), balcony=True),
    "belle_epoque": dict(wall="beige_wall_001", tint=(226, 206, 168), storey=3.8, bay=3.0, win=(0.40, 0.62), glass=(40, 52, 64), frame=(236, 228, 210), shutters=(70, 96, 80), cornice=True),
    "subtropical": dict(wall="white_plaster_rough_01", tint=(236, 232, 222), storey=3.2, bay=3.0, win=(0.55, 0.55), glass=(54, 84, 104), frame=(220, 220, 216), louvres=True),
    "night_tower": dict(wall="concrete_tile_facade", tint=(70, 76, 88), storey=3.6, bay=1.6, win=(0.92, 0.84), glass=(24, 36, 54), frame=(40, 44, 52), curtain=True),
    "italian_brick": dict(wall="brick_wall_001", tint=(170, 92, 70), storey=3.6, bay=3.2, win=(0.40, 0.58), glass=(40, 50, 58), frame=(220, 214, 200), shutters=(86, 60, 40)),
    "tower": dict(wall="concrete_tile_facade", tint=(176, 180, 184), storey=3.6, bay=2.2, win=(0.7, 0.66), glass=(58, 88, 112), frame=(150, 156, 162)),
    "paddock": dict(wall="concrete_tile_facade", tint=(228, 230, 232), storey=4.2, bay=3.0, win=(0.9, 0.62), glass=(30, 46, 62), frame=(46, 50, 58), band=True),
}


def _facade_cell(name: str, n: int, seed: int, walls: dict) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """One 22 m x 24 m cell: linear albedo, height, mask (R glass, G rough, B window id, A AO)."""
    sp = _FACADE_SPEC[name]
    rng = np.random.default_rng(seed)
    W_M, H_M = 22.0, 24.0
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32)
    um = (xx + 0.5) / n * W_M            # metres across
    vm = (yy + 0.5) / n * H_M            # metres DOWN from the top of the tile (image rows)
    wall_rgb = walls[sp["wall"]]
    reps = max(1, int(round(W_M / 2.5)))
    wall = np.tile(wall_rgb, (reps, reps, 1))
    wall = np.asarray(Image.fromarray((wall * 255).astype(np.uint8)).resize((n, n), Image.Resampling.BILINEAR), np.float32) / 255.0
    tint_lin = _srgb_to_lin(np.array(sp["tint"], np.float32) / 255.0)
    alb = _calibrate(wall, float(_lum(tint_lin[None, :])[0]), tuple(float(v) for v in tint_lin), 0.7)
    height = np.full((n, n), 0.6, np.float32)
    glass = np.zeros((n, n), np.float32)
    rough = np.full((n, n), 0.82, np.float32)
    wid = np.zeros((n, n), np.float32)
    ao = np.ones((n, n), np.float32)
    storey, bay = sp["storey"], sp["bay"]
    ww, wh = sp["win"]
    floors = int(np.floor(H_M / storey + 1e-6))
    bays = max(1, int(round(W_M / bay)))
    bay = W_M / bays
    fl = np.floor(vm / storey)
    bx = np.floor(um / bay)
    fu = (um - bx * bay) / bay
    fv = (vm - fl * storey) / storey
    gl = _srgb_to_lin(np.array(sp["glass"], np.float32) / 255.0)
    fr = _srgb_to_lin(np.array(sp["frame"], np.float32) / 255.0)
    if sp.get("curtain"):
        # spandrel band every storey, mullions every bay
        mull = (np.minimum(fu, 1 - fu) * bay < 0.06) | (np.minimum(fv, 1 - fv) * storey < 0.09)
        spandrel = (fv > 0.80)
        win = ~mull & ~spandrel
    elif ww > 0:
        win = (np.abs(fu - 0.5) < ww * 0.5) & (np.abs(fv - 0.45) < wh * 0.5)
        mull = np.zeros_like(win)
        spandrel = np.zeros_like(win)
    else:
        win = np.zeros((n, n), bool)
        mull = spandrel = win
    if sp.get("band"):
        win = win & (fl >= 0)
    # ground floor shopfront band (bottom storey of the tile only when the tile meets the ground: v near H_M)
    cell_rand = rng.random((int(floors) + 2, bays + 2)).astype(np.float32)
    rid = cell_rand[fl.astype(int).clip(0, floors + 1), bx.astype(int).clip(0, bays + 1)]
    frame_m = 0.07
    frame_band = (np.abs(fu - 0.5) < ww * 0.5 + frame_m / bay) & (np.abs(fv - 0.45) < wh * 0.5 + frame_m / storey) & ~win if (ww > 0 and not sp.get("curtain")) else np.zeros_like(win)
    # glass appearance: sky reflection gradient + dark interior + random blinds
    blinds = (rid > 0.7) & (fv < 0.45 - wh * 0.5 + (rid - 0.7) * 2.2 * wh)
    gcol = gl[None, None, :] * (0.75 + 0.5 * rid[..., None]) * (1.25 - 0.5 * fv[..., None])
    gcol = np.where(blinds[..., None], np.array([0.42, 0.40, 0.36]) * (0.6 + 0.4 * rid[..., None]), gcol)
    alb = np.where(win[..., None], gcol, alb)
    alb = np.where((frame_band | mull)[..., None], fr[None, None, :] * (0.9 + 0.2 * rid[..., None]), alb)
    if sp.get("curtain"):
        alb = np.where(spandrel[..., None], gl[None, None, :] * 0.55 + fr[None, None, :] * 0.25, alb)
        glass = np.where(win | spandrel, 1.0, 0.0)
    else:
        glass = np.where(win & ~blinds, 1.0, 0.0)
    rough = np.where(glass > 0.5, 0.06, np.where(frame_band | mull, 0.45, rough))
    wid = np.where(win, 0.05 + 0.95 * rid, 0.0)
    height = np.where(win, 0.25, height)
    height = np.where(frame_band | mull, 0.75, height)
    ao = np.where(win, 0.7 + 0.3 * np.clip((fv - (0.45 - wh * 0.5)) / max(wh, 1e-3), 0, 1), ao)
    if sp.get("shutters") is not None:
        sh = _srgb_to_lin(np.array(sp["shutters"], np.float32) / 255.0)
        side = (np.abs(np.abs(fu - 0.5) - (ww * 0.5 + 0.14 / bay * 3)) < (0.14 / bay * 3)) & (np.abs(fv - 0.45) < wh * 0.5)
        slats = 0.85 + 0.15 * np.cos(vm * 2 * np.pi / 0.06)
        alb = np.where(side[..., None], sh[None, None, :] * slats[..., None], alb)
        height = np.where(side, 0.7 + 0.05 * slats, height)
        rough = np.where(side, 0.6, rough)
    if sp.get("balcony"):
        slab = (fv > 0.86) & (fv < 0.93)
        rail = (fv > 0.66) & (fv <= 0.86) & ((np.abs(fu - 0.5) < 0.48) if not sp.get("curved") else (np.abs(fu - 0.5) < 0.5))
        bars = rail & ((um % 0.12) < 0.025)
        solid = rail & bool(sp.get("curved"))
        balc_col = _srgb_to_lin(np.array(sp["frame"], np.float32) / 255.0)
        alb = np.where(slab[..., None], balc_col[None, None, :] * 0.95, alb)
        alb = np.where(solid[..., None], balc_col[None, None, :] * (0.92 + 0.08 * np.cos((fu - 0.5) * 3.0))[..., None], alb)
        alb = np.where(bars[..., None] & ~solid[..., None], np.array([0.05, 0.05, 0.05]), alb)
        height = np.where(slab, 0.95, np.where(solid | bars, 0.9, height))
        glass = np.where(solid | bars, 0.0, glass)
        wid = np.where(solid, 0.0, wid)
        ao = np.where((fv > 0.93) & (fv < 0.98), ao * 0.55, ao)
    if sp.get("cornice"):
        cor = (fv < 0.06)
        alb = np.where(cor[..., None], alb * 1.08, alb)
        height = np.where(cor, 0.95, height)
        ao = np.where((fv >= 0.06) & (fv < 0.1), ao * 0.6, ao)
    if sp.get("louvres"):
        lv = (fv > 0.12) & (fv < 0.2) & (np.abs(fu - 0.5) < ww * 0.55)
        alb = np.where(lv[..., None], alb * 0.85, alb)
        height = np.where(lv, 0.85, height)
    if sp.get("vents"):
        vent = (fv > 0.15) & (fv < 0.3) & (np.abs(fu - 0.5) < 0.18) & ((vm % 0.1) < 0.05)
        alb = np.where(vent[..., None], alb * 0.4, alb)
        height = np.where(vent, 0.3, height)
    if sp.get("ac"):
        acu = (fv > 0.70) & (fv < 0.82) & (np.abs(fu - 0.18) < 0.07) & (rid > 0.35)
        alb = np.where(acu[..., None], np.array([0.55, 0.55, 0.53]), alb)
        height = np.where(acu, 0.95, height)
    if sp.get("lattice"):
        lat = win & (((um * 9).astype(int) + (vm * 9).astype(int)) % 2 == 0)
        alb = np.where(lat[..., None], fr[None, None, :] * 0.9, alb)
        glass = np.where(lat, 0.0, glass)
        height = np.where(lat, 0.6, height)
    # weathering: dirt below sills, storey streaks
    streak = np.clip(0.5 + 0.5 * _resize01(_spectral_noise(256, seed + 7, 3, 30, aniso=(1.0, 5.0)), n, n), 0, 1)
    alb = np.where(glass[..., None] > 0.5, alb, alb * (0.9 + 0.12 * streak[..., None]))
    m = np.dstack([glass, rough, wid, ao])
    return np.clip(alb, 0, 1), height, m


def _fetch_acg(asset: str) -> dict[str, Path]:
    import io as _io
    import zipfile as _zip
    d = CC0_CACHE / "ambientcg" / asset
    if not (d / f"{asset}_1K-JPG_Color.jpg").is_file():
        d.mkdir(parents=True, exist_ok=True)
        z = _zip.ZipFile(_io.BytesIO(_get(_ACG_URL.format(asset), 300)))
        for nm in z.namelist():
            if nm.endswith(".jpg"):
                (d / nm).write_bytes(z.read(nm))
    return {k: d / f"{asset}_1K-JPG_{k}.jpg" for k in ("Color", "NormalDX", "Roughness", "Emission")
            if (d / f"{asset}_1K-JPG_{k}.jpg").is_file()}


def _acg_cell(asset: str, n: int, seed: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    f = _fetch_acg(asset)
    alb = _srgb_to_lin(_load_rgb01(f["Color"], n))
    nrm = np.asarray(Image.open(f["NormalDX"]).convert("RGB").resize((n, n), Image.Resampling.LANCZOS), np.uint8)
    rough = _load_l01(f["Roughness"], n) if "Roughness" in f else np.full((n, n), 0.6, np.float32)
    emis = _lum(_srgb_to_lin(_load_rgb01(f["Emission"], n))) if "Emission" in f else np.zeros((n, n), np.float32)
    glass = (rough < 0.3).astype(np.float32)
    lit = emis > 0.02
    var = np.clip(0.5 + 0.5 * _resize01(_spectral_noise(128, seed, 4, 24), n, n), 0, 1)
    wid = np.where(lit, 0.72 + 0.28 * np.clip(emis / max(1e-3, float(np.percentile(emis[lit], 95)) if lit.any() else 1.0), 0, 1),
                   np.where(glass > 0.5, 0.05 + 0.6 * var, 0.0))
    # the photographed lit windows carry their light in the albedo: keep the daytime albedo dark glass
    if lit.any():
        dark = np.array([0.03, 0.035, 0.04], np.float32)
        alb = np.where(lit[..., None], dark * (0.8 + 0.4 * var[..., None]), alb)
        glass = np.where(lit, 1.0, glass)
        rough = np.where(lit, 0.08, rough)
    m = np.dstack([glass, rough, wid, np.ones((n, n), np.float32)])
    return np.clip(alb, 0, 1), nrm, m


def _build_facade_atlas(out: dict) -> None:
    n = 1024
    walls = {}
    for key in {sp["wall"] for name, sp in _FACADE_SPEC.items() if name not in ACG_FACADES}:
        f = _cc0(key)
        walls[key] = _load_rgb01(f["Diffuse"], 256)
    D = np.zeros((n * 4, n * 4, 3), np.float32)
    N = np.zeros((n * 4, n * 4, 3), np.uint8)
    M = np.zeros((n * 4, n * 4, 4), np.float32)
    stats = {}
    tiles = []
    for i, name in enumerate(FACADE_ARCHETYPES):
        r, c = divmod(i, 4)
        if name in ACG_FACADES:
            asset, tm = ACG_FACADES[name]
            alb, nrm, m = _acg_cell(asset, n, 9850 + i)
            tile = (tm, tm)
            src = f"ambientcg:{asset}"
        else:
            alb, hgt, m = _facade_cell(name, n, 9800 + i, walls)
            nrm = height_to_normal(hgt, strength=3.0, convention="dx")
            tile = (22.0, 24.0)
            src = f"procedural ({_FACADE_SPEC[name]['wall']} wall scan)"
        D[r * n:(r + 1) * n, c * n:(c + 1) * n] = alb
        N[r * n:(r + 1) * n, c * n:(c + 1) * n] = nrm
        M[r * n:(r + 1) * n, c * n:(c + 1) * n] = m
        tiles.append(tile)
        wall = m[..., 0] < 0.5
        stats[name] = {"cell": i, "tile_m": list(tile), "source": src,
                       "albedo_wall_mean_linear": round(float(_lum(alb[wall]).mean()) if wall.any() else 0.0, 3),
                       "glass_fraction": round(float(m[..., 0].mean()), 3)}
    _save_lin_albedo(D, SHARED_DIR / "T_FacadeAtlas_D.jpg")
    _atomic_save(Image.fromarray(N, "RGB"), SHARED_DIR / "T_FacadeAtlas_N.png", optimize=True)
    _save_u8(M, SHARED_DIR / "T_FacadeAtlas_M.png", "RGBA")
    out["FacadeAtlas"] = {"layout": "4x4 cells, row-major", "cell_tile_m": tiles, "archetypes": stats,
                          "mask": "R glass, G roughness, B window id (0 none; lit at night when B > 1 - share)", "licence": "CC0-1.0 (Poly Haven, ambientCG)"}


# texture name -> (UE compression, sRGB). Contract with import_details.py.
SHARED_IMPORT: dict[str, tuple[str, bool]] = {}


def _register_imports() -> None:
    for p in sorted(SHARED_DIR.glob("T_*")):
        stem = p.stem
        if stem.endswith("_N") or stem in ("T_WaterN", "T_Ripples_N"):
            SHARED_IMPORT[stem] = ("TC_NORMALMAP", False)
        elif stem.endswith("_D") or stem == "T_Boards":
            SHARED_IMPORT[stem] = ("TC_DEFAULT", True)
        else:
            SHARED_IMPORT[stem] = ("TC_MASKS", False)


def build_shared(force: bool = False, only: list[str] | None = None) -> dict:
    """Build the shared material library (network on first run). Returns the manifest dict."""
    SHARED_DIR.mkdir(parents=True, exist_ok=True)
    man_path = SHARED_DIR / "manifest.json"
    manifest = _json.loads(man_path.read_text()) if man_path.is_file() else {}
    stats = manifest.get("stats", {})
    steps = {
        "asphalt": _build_asphalt_sets, "noise": _build_noise, "kerb": _build_kerb_detail, "armco": _build_armco,
        "concrete": _build_concrete, "tecpro": _build_tecpro, "water": _build_water, "ripples": _build_ripples,
        "terrain": _build_terrain_layers, "boards": _build_boards, "facade": _build_facade_atlas,
    }
    for key, fn in steps.items():
        if only and key not in only:
            continue
        print(f"[textures] shared: {key}", flush=True)
        fn(stats)
    _register_imports()
    files = {}
    for p in sorted(SHARED_DIR.glob("T_*")):
        comp, srgb = SHARED_IMPORT.get(p.stem, ("TC_DEFAULT", True))
        entry = {"file": p.name, "compression": comp, "srgb": srgb, "bytes": p.stat().st_size}
        if comp == "TC_NORMALMAP":
            entry["normal_convention"] = normal_convention(p)
        files[p.stem] = entry
    manifest = {
        "version": SHARED_VERSION,
        "generator": "unreal/Tools/circuit_builder/textures.py build_shared()",
        "licence": "Scans: Poly Haven CC0-1.0 (https://polyhaven.com/license). Procedural parts: generated here.",
        "sources": {k: {"polyhaven": k, "resolution": v[0], "maps": list(v[1]), "tile_m": v[2]} for k, v in CC0_ASSETS.items()},
        "ue_folder": "/Game/Stint/Effects/Surfaces",
        "files": files,
        "stats": stats,
    }
    _atomic_save_text(man_path, _json.dumps(manifest, indent=1))
    return manifest


def _atomic_save_text(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.{_os.getpid()}.tmp")
    tmp.write_text(text)
    _os.replace(tmp, path)


def shared_textures() -> dict[str, Path]:
    """Existing shared files as {"shared_<stem>": path}. No generation, no network."""
    if not SHARED_DIR.is_dir():
        return {}
    return {f"shared_{p.stem}": p for p in sorted(SHARED_DIR.glob("T_*")) if not p.name.startswith(".")}


def check_normals(paths: list[Path] | None = None) -> dict:
    """Convention audit of the normal maps that ship. glTF-embedded maps must encode OpenGL (UE flips them on
    import); directly imported maps (shared T_*_N, Turf/Soil/Stones nor_dx) must encode DirectX."""
    rows = []
    for p in sorted(SHARED_DIR.glob("T_*_N.png")) + [SHARED_DIR / "T_WaterN.png"]:
        if p.is_file():
            d = normal_convention(p)
            rows.append({"file": str(p.relative_to(ROOT)), "path": "direct", "expect": "dx", **d, "pass": d["convention"] == "dx" or d["flat"]})
    for key in ("grass_ground", "sparse_grass", "gravel_floor_02"):
        p = CC0_SRC / key / "nor_dx.jpg"
        if p.is_file():
            d = normal_convention(p)
            rows.append({"file": str(p.relative_to(ROOT)), "path": "direct", "expect": "dx", **d, "pass": d["convention"] == "dx" or d["flat"]})
    return {"rows": rows, "pass": all(r["pass"] for r in rows)}


def _cli() -> None:
    import argparse
    ap = argparse.ArgumentParser(description="Stint shared texture library")
    ap.add_argument("--shared", action="store_true", help="build unreal/Assets/_shared/textures (downloads CC0 scans)")
    ap.add_argument("--only", nargs="*", default=None, help="subset: asphalt noise kerb armco concrete tecpro water ripples terrain boards facade")
    ap.add_argument("--check", action="store_true", help="normal-map convention audit + known-bump test")
    a = ap.parse_args()
    if a.shared:
        m = build_shared(only=a.only)
        print(_json.dumps(m.get("stats", {}), indent=1)[:4000])
    if a.check:
        print(_json.dumps({"bump": bump_selftest(), "normals": check_normals()}, indent=1))


if __name__ == "__main__":
    _cli()
