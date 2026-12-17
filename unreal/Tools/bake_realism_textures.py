# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "pillow>=11", "scipy==1.18.1"]
# ///
"""Generate 100% offline PBR photographic texture sets for Monaco & Miami realism upgrades.

Outputs:
  build/monaco/
    - monaco_facade_belleepoque_{diffuse,normal,arm}.jpg   (1024x1024 seamless PBR)
    - monaco_facade_riviera_{diffuse,normal,arm}.jpg       (1024x1024 seamless PBR)
    - monaco_facade_tower_{diffuse,normal,arm}.jpg         (1024x1024 seamless PBR)
    - monaco_armco_{diffuse,normal,arm}.jpg                (1024x1024 seamless galvanized triple-rail Armco)
    - tecpro_{diffuse,normal,arm}.jpg                      (1024x512 seamless red/white FIA Tecpro barriers)
    - monaco_sponsors.png                                  (2048x1024 4-band Monaco GP sponsor boards)
    - monaco_sign.png                                      (2048x256 overhead Monaco GP gantry banner)
    - brake_boards.png                                     (1024x256 150 / 100 / 50 m braking markers)
  build/miami/
    - tecpro_{diffuse,normal,arm}.jpg                      (shared copy for Miami Tecpro barriers)
    - miami_sponsors.png                                   (2048x1024 4-band Miami GP sponsor boards)
    - brake_boards.png                                     (shared copy for Miami braking markers)
"""
from __future__ import annotations

import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont
from scipy.ndimage import gaussian_filter

ROOT = Path(__file__).resolve().parents[2]
MONACO_OUT = ROOT / "build/monaco"
MIAMI_OUT = ROOT / "build/miami"
MONACO_OUT.mkdir(parents=True, exist_ok=True)
MIAMI_OUT.mkdir(parents=True, exist_ok=True)


def load_font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = (
        [
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
            "/System/Library/Fonts/Supplemental/Futura.ttc",
            "/System/Library/Fonts/HelveticaNeue.ttc",
        ]
        if bold
        else [
            "/System/Library/Fonts/Supplemental/Georgia Bold.ttf",
            "/System/Library/Fonts/Supplemental/Times New Roman Bold.ttf",
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        ]
    )
    for path in candidates:
        if Path(path).is_file():
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def fbm_tileable(h: int, w: int, seed: int, octaves=(4, 8, 16, 32, 64)) -> np.ndarray:
    """Fast tileable 2D value noise via FFT/periodic Gaussian filtering."""
    rng = np.random.default_rng(seed)
    acc = np.zeros((h, w), dtype=np.float32)
    amp = 1.0
    total = 0.0
    for freq in octaves:
        grid = rng.random((freq, max(1, freq * w // h)), dtype=np.float32)
        im = Image.fromarray((grid * 255).astype(np.uint8)).resize((w, h), Image.Resampling.BICUBIC)
        acc += (np.asarray(im, dtype=np.float32) / 255.0) * amp
        total += amp
        amp *= 0.52
    acc /= max(total, 1e-6)
    return np.clip(acc, 0.0, 1.0)


def height_to_normal(height: np.ndarray, strength: float = 3.5) -> Image.Image:
    """Convert periodic heightfield [0..1] to OpenGL tangent-space normal map (+Y up)."""
    dx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * 0.5 * strength
    dy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * 0.5 * strength
    nx = -dx
    ny = dy  # glTF OpenGL normal convention (+Y points upward on texture)
    nz = np.ones_like(height)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz + 1e-8)
    rgb = np.stack([(nx * inv * 0.5 + 0.5), (ny * inv * 0.5 + 0.5), (nz * inv * 0.5 + 0.5)], axis=-1)
    return Image.fromarray(np.clip(rgb * 255.0 + 0.5, 0, 255).astype(np.uint8), "RGB")


def save_pbr_triplet(
    out_dir: Path,
    prefix: str,
    diffuse: np.ndarray,
    height: np.ndarray,
    ao: np.ndarray,
    rough: np.ndarray,
    metal: np.ndarray,
    normal_strength: float = 4.0,
) -> None:
    Image.fromarray(np.clip(diffuse * 255.0, 0, 255).astype(np.uint8), "RGB").save(
        out_dir / f"{prefix}_diffuse.jpg", quality=90, optimize=True
    )
    height_to_normal(height, strength=normal_strength).save(
        out_dir / f"{prefix}_normal.jpg", quality=100, subsampling=0, optimize=True
    )
    arm = np.stack([np.clip(ao, 0, 1), np.clip(rough, 0, 1), np.clip(metal, 0, 1)], axis=-1)
    Image.fromarray(np.clip(arm * 255.0 + 0.5, 0, 255).astype(np.uint8), "RGB").save(
        out_dir / f"{prefix}_arm.jpg", quality=100, subsampling=0, optimize=True
    )


def bake_facade_style(style: str, seed: int) -> None:
    """Bake a 1024x1024 seamless PBR Monte-Carlo architectural facade (4 bays x 4 stories)."""
    S = 1024
    bays_x, floors_y = 4, 4
    cell_w, cell_h = S // bays_x, S // floors_y  # 256 x 256 px per window bay (3m x 3m real world)
    rng = np.random.default_rng(seed)

    noise_fine = fbm_tileable(S, S, seed, octaves=(8, 16, 32, 64, 128))
    noise_macro = fbm_tileable(S, S, seed + 17, octaves=(4, 8, 16))
    # Subtle vertical rain-streak weathering
    streak_col = fbm_tileable(32, S, seed + 31, octaves=(4, 16, 64))
    streaks = np.asarray(
        Image.fromarray((streak_col * 255).astype(np.uint8)).resize((S, S), Image.Resampling.BILINEAR),
        dtype=np.float32,
    ) / 255.0

    if style == "belleepoque":
        # Warm cream Monte-Carlo carved limestone + sage-grey louvered shutters + wrought-iron Juliette balconies
        base_wall = np.array([0.82, 0.77, 0.67], dtype=np.float32)
        trim_col = np.array([0.90, 0.87, 0.80], dtype=np.float32)
        shutter_col = np.array([0.36, 0.44, 0.40], dtype=np.float32)
        iron_col = np.array([0.10, 0.11, 0.13], dtype=np.float32)
    elif style == "riviera":
        # Classic La Condamine golden-ochre / terracotta stucco + Riviera blue-sage shutters + awnings
        base_wall = np.array([0.84, 0.64, 0.44], dtype=np.float32)
        trim_col = np.array([0.91, 0.84, 0.72], dtype=np.float32)
        shutter_col = np.array([0.24, 0.38, 0.42], dtype=np.float32)
        iron_col = np.array([0.11, 0.12, 0.13], dtype=np.float32)
    else:  # "tower"
        # Modern Monte-Carlo coastal luxury glass & travertine tower with continuous cantilevered balconies
        base_wall = np.array([0.78, 0.77, 0.74], dtype=np.float32)
        trim_col = np.array([0.88, 0.88, 0.86], dtype=np.float32)
        shutter_col = np.array([0.22, 0.25, 0.28], dtype=np.float32)
        iron_col = np.array([0.26, 0.28, 0.31], dtype=np.float32)

    weather = 0.88 + 0.16 * noise_fine + 0.08 * (noise_macro - 0.5) - 0.06 * (streaks - 0.5)
    diff = np.clip(base_wall[None, None, :] * weather[:, :, None], 0.0, 1.0)
    height = 0.56 + 0.05 * noise_fine
    ao = np.full((S, S), 0.94, dtype=np.float32)
    rough = np.clip(0.82 + 0.10 * (noise_fine - 0.5), 0.65, 0.96)
    metal = np.zeros((S, S), dtype=np.float32)

    if style == "belleepoque":
        # Subtle carved ashlar stone course grooves every 32 px vertically
        for y in range(0, S, 32):
            height[y : y + 2, :] -= 0.04
            diff[y : y + 2, :] *= 0.94
            ao[y : y + 2, :] *= 0.90

    for fy in range(floors_y):
        y0 = fy * cell_h
        # Horizontal floor cornice / slab band
        if style == "tower":
            # Crisp cantilevered white travertine balcony floor slab (38 px thick) + shadow beneath
            slab_y0, slab_y1 = y0 + 210, y0 + 248
            diff[slab_y0:slab_y1, :] = trim_col * (0.94 + 0.08 * noise_fine[slab_y0:slab_y1, :, None])
            height[slab_y0:slab_y1, :] = 0.92
            rough[slab_y0:slab_y1, :] = 0.72
            # Deep overhang drop shadow below balcony slab
            for dy in range(28):
                sy = (slab_y1 + dy) % S
                fade = 1.0 - dy / 28.0
                diff[sy, :] *= (1.0 - 0.52 * fade)
                ao[sy, :] *= (1.0 - 0.62 * fade)
            # Continuous brushed-aluminum glass balcony railing above slab
            rail_y0, rail_y1 = y0 + 150, y0 + 210
            diff[rail_y0:rail_y1, :] = diff[rail_y0:rail_y1, :] * 0.45 + np.array([0.16, 0.28, 0.34]) * 0.55
            rough[rail_y0:rail_y1, :] = 0.12
            metal[rail_y0:rail_y1, :] = 0.28
            height[rail_y0:rail_y1, :] = 0.82
            # Top handrail bar
            diff[rail_y0 : rail_y0 + 5, :] = np.array([0.62, 0.65, 0.68])
            rough[rail_y0 : rail_y0 + 5, :] = 0.28
            metal[rail_y0 : rail_y0 + 5, :] = 0.85
            height[rail_y0 : rail_y0 + 5, :] = 0.95
        else:
            # Classical molded stone stringcourse cornice between floors
            c0, c1 = y0 + 232, y0 + 250
            diff[c0:c1, :] = trim_col * (0.93 + 0.09 * noise_fine[c0:c1, :, None])
            height[c0:c1, :] = 0.78
            rough[c0:c1, :] = 0.78
            # Shadow directly under cornice
            for dy in range(14):
                sy = (c1 + dy) % S
                fade = 1.0 - dy / 14.0
                diff[sy, :] *= (1.0 - 0.36 * fade)
                ao[sy, :] *= (1.0 - 0.44 * fade)

        for bx in range(bays_x):
            x0 = bx * cell_w
            if style == "tower":
                # Floor-to-ceiling tinted curtain-wall sliding glass doors with recessed depth
                wx0, wx1 = x0 + 14, x0 + cell_w - 14
                wy0, wy1 = y0 + 16, y0 + 208
                # Interior depth variation per room (curtains, blinds, warm ceiling bounce)
                curtain = rng.uniform(0.0, 1.0)
                room_tint = np.array(
                    [
                        rng.uniform(0.05, 0.13),
                        rng.uniform(0.09, 0.17),
                        rng.uniform(0.13, 0.22),
                    ],
                    dtype=np.float32,
                )
                # Vertical gradient inside glass (sky reflection top, dark room bottom)
                gy = np.linspace(1.35, 0.55, wy1 - wy0, dtype=np.float32)[:, None, None]
                glass_patch = np.clip(room_tint[None, None, :] * gy, 0.02, 0.35)
                if curtain > 0.45:
                    # Subtle sunlit sheer interior blind covering upper portion
                    blind_h = int((wy1 - wy0) * rng.uniform(0.25, 0.65))
                    glass_patch[:blind_h, :] = glass_patch[:blind_h, :] * 0.55 + np.array([0.42, 0.40, 0.36]) * 0.45
                diff[wy0:wy1, wx0:wx1] = glass_patch
                height[wy0:wy1, wx0:wx1] = 0.20
                rough[wy0:wy1, wx0:wx1] = 0.08
                metal[wy0:wy1, wx0:wx1] = 0.32
                ao[wy0:wy1, wx0:wx1] = 0.62
                # Vertical aluminum sliding-door mullions
                for mx in (wx0, (wx0 + wx1) // 2 - 2, wx1 - 6):
                    diff[wy0:wy1, mx : mx + 6] = iron_col
                    height[wy0:wy1, mx : mx + 6] = 0.42
                    rough[wy0:wy1, mx : mx + 6] = 0.32
                    metal[wy0:wy1, mx : mx + 6] = 0.80
                # Re-overlay glass balcony rail in front of lower glass
                rail_y0, rail_y1 = y0 + 150, y0 + 210
                diff[rail_y0:rail_y1, wx0:wx1] = diff[rail_y0:rail_y1, wx0:wx1] * 0.55 + np.array([0.24, 0.38, 0.45]) * 0.45
                height[rail_y0:rail_y1, wx0:wx1] = 0.82
                diff[rail_y0 : rail_y0 + 5, wx0:wx1] = np.array([0.62, 0.65, 0.68])
                height[rail_y0 : rail_y0 + 5, wx0:wx1] = 0.95
                # Vertical balcony divider stanchion
                diff[y0 + 150 : y0 + 212, x0 + 2 : x0 + 8] = np.array([0.55, 0.58, 0.62])
                height[y0 + 150 : y0 + 212, x0 + 2 : x0 + 8] = 0.94
                continue

            # --- Classical Belle Epoque & Riviera tall French windows + shutters + balconies ---
            wx0, wx1 = x0 + 70, x0 + 186
            wy0, wy1 = y0 + 36, y0 + 206

            # Carved limestone window surround / architrave
            pad = 12
            diff[wy0 - pad : wy1 + 8, wx0 - pad : wx1 + pad] = trim_col * (
                0.92 + 0.08 * noise_fine[wy0 - pad : wy1 + 8, wx0 - pad : wx1 + pad, None]
            )
            height[wy0 - pad : wy1 + 8, wx0 - pad : wx1 + pad] = 0.68
            # Pediment lintel above window
            diff[wy0 - pad - 10 : wy0 - pad + 2, wx0 - pad - 8 : wx1 + pad + 8] = trim_col * 0.98
            height[wy0 - pad - 10 : wy0 - pad + 2, wx0 - pad - 8 : wx1 + pad + 8] = 0.82
            ao[wy0 - pad + 2 : wy0 - pad + 10, wx0 - pad : wx1 + pad] *= 0.72

            # Recessed dark window cavity & reflective French glass panes
            room_var = rng.uniform(0.75, 1.30)
            glass_base = np.array([0.055, 0.085, 0.115], dtype=np.float32) * room_var
            gy = np.linspace(0.65, 1.25, wy1 - wy0, dtype=np.float32)[:, None, None]
            glass_img = np.clip(glass_base[None, None, :] * gy, 0.02, 0.25)
            # Warm sunlit linen drapes on 40% of windows
            if rng.random() < 0.42:
                drape_w = int((wx1 - wx0) * rng.uniform(0.18, 0.34))
                warm_drape = np.array([0.62, 0.56, 0.46], dtype=np.float32) * rng.uniform(0.7, 1.0)
                glass_img[:, :drape_w] = glass_img[:, :drape_w] * 0.42 + warm_drape * 0.58
                glass_img[:, -drape_w:] = glass_img[:, -drape_w:] * 0.42 + warm_drape * 0.58
            elif rng.random() < 0.22:
                # Subtle warm interior lit room (looks super alive even in daylight shadow)
                warm_int = np.array([0.48, 0.36, 0.21], dtype=np.float32)
                glass_img = glass_img * 0.55 + warm_int * 0.45

            diff[wy0:wy1, wx0:wx1] = glass_img
            height[wy0:wy1, wx0:wx1] = 0.16
            rough[wy0:wy1, wx0:wx1] = 0.08
            metal[wy0:wy1, wx0:wx1] = 0.24
            ao[wy0:wy1, wx0:wx1] = 0.52
            # Deep top recess shadow inside window reveal
            for dy in range(18):
                fade = 1.0 - dy / 18.0
                diff[wy0 + dy, wx0:wx1] *= (1.0 - 0.55 * fade)
                ao[wy0 + dy, wx0:wx1] *= (1.0 - 0.55 * fade)

            # White/cream painted wooden French casement frame & muntin bars
            frame_col = np.array([0.88, 0.86, 0.82], dtype=np.float32)
            cx = (wx0 + wx1) // 2
            for f_slice in (
                (slice(wy0, wy1), slice(wx0, wx0 + 6)),
                (slice(wy0, wy1), slice(wx1 - 6, wx1)),
                (slice(wy0, wy1), slice(cx - 3, cx + 3)),
                (slice(wy0, wy0 + 6), slice(wx0, wx1)),
                (slice(wy0 + 52, wy0 + 57), slice(wx0, wx1)),
                (slice(wy0 + 108, wy0 + 113), slice(wx0, wx1)),
                (slice(wy1 - 6, wy1), slice(wx0, wx1)),
            ):
                diff[f_slice] = frame_col
                height[f_slice] = 0.34
                rough[f_slice] = 0.48
                metal[f_slice] = 0.02

            # Open louvered Riviera wooden shutters flanking both sides of the window!
            sh_w = 38
            closed = rng.random() < 0.16  # 16% of windows have shutters folded shut for photographic variety!
            if closed:
                regions = [(wx0 + 2, cx - 1), (cx + 1, wx1 - 2)]
            else:
                regions = [(wx0 - sh_w - 4, wx0 - 4), (wx1 + 4, wx1 + sh_w + 4)]
            for sx0, sx1 in regions:
                sx0c, sx1c = max(x0 + 4, sx0), min(x0 + cell_w - 4, sx1)
                if sx1c <= sx0c:
                    continue
                sh_tint = shutter_col * rng.uniform(0.92, 1.08)
                diff[wy0:wy1, sx0c:sx1c] = sh_tint
                height[wy0:wy1, sx0c:sx1c] = 0.72
                rough[wy0:wy1, sx0c:sx1c] = 0.56
                metal[wy0:wy1, sx0c:sx1c] = 0.0
                # Horizontal louver slats every 6 px
                for ly in range(wy0 + 6, wy1 - 6, 6):
                    diff[ly : ly + 2, sx0c + 4 : sx1c - 4] *= 0.68
                    height[ly : ly + 2, sx0c + 4 : sx1c - 4] = 0.62
                    ao[ly : ly + 2, sx0c + 4 : sx1c - 4] *= 0.76
                # Shutter side shadow on plaster
                sh_edge = sx1c if sx0c < wx0 else sx0c - 5
                if 0 <= sh_edge < S - 5:
                    diff[wy0 + 4 : wy1, sh_edge : sh_edge + 5] *= 0.76
                    ao[wy0 + 4 : wy1, sh_edge : sh_edge + 5] *= 0.74

            # Wrought-iron Juliette balcony + stone sill corbels on lower third of French door!
            bal_y0, bal_y1 = y0 + 142, y0 + 210
            bx0, bx1 = x0 + 54, x0 + 202
            # Stone balcony sill slab
            diff[bal_y1 : bal_y1 + 14, bx0 - 6 : bx1 + 6] = trim_col * 0.94
            height[bal_y1 : bal_y1 + 14, bx0 - 6 : bx1 + 6] = 0.90
            # Shadow beneath balcony slab
            for dy in range(14):
                sy = min(S - 1, bal_y1 + 14 + dy)
                fade = 1.0 - dy / 14.0
                diff[sy, bx0 - 4 : bx1 + 4] *= (1.0 - 0.45 * fade)
                ao[sy, bx0 - 4 : bx1 + 4] *= (1.0 - 0.52 * fade)
            # Wrought-iron top & bottom rail + vertical balusters
            for ry in (bal_y0, bal_y0 + 12, bal_y1 - 4):
                diff[ry : ry + 4, bx0:bx1] = iron_col
                height[ry : ry + 4, bx0:bx1] = 0.94
                rough[ry : ry + 4, bx0:bx1] = 0.34
                metal[ry : ry + 4, bx0:bx1] = 0.82
            for ix in range(bx0, bx1, 14):
                diff[bal_y0:bal_y1, ix : ix + 3] = iron_col
                height[bal_y0:bal_y1, ix : ix + 3] = 0.92
                rough[bal_y0:bal_y1, ix : ix + 3] = 0.36
                metal[bal_y0:bal_y1, ix : ix + 3] = 0.80

            # Occasional striped Riviera cloth sun awning on Riviera apartments!
            if style == "riviera" and rng.random() < 0.26:
                aw_y0, aw_y1 = wy0 - 4, wy0 + 30
                aw_col_a = np.array([0.74, 0.16, 0.14], dtype=np.float32) if rng.random() < 0.5 else np.array([0.14, 0.42, 0.28], dtype=np.float32)
                aw_col_b = np.array([0.92, 0.90, 0.84], dtype=np.float32)
                for ax in range(wx0 - 6, wx1 + 6):
                    stripe = ((ax - wx0) // 10) % 2 == 0
                    diff[aw_y0:aw_y1, ax] = (aw_col_a if stripe else aw_col_b) * (0.95 - 0.12 * np.linspace(0, 1, aw_y1 - aw_y0)[:, None])
                height[aw_y0:aw_y1, wx0 - 6 : wx1 + 6] = 0.96
                rough[aw_y0:aw_y1, wx0 - 6 : wx1 + 6] = 0.88
                metal[aw_y0:aw_y1, wx0 - 6 : wx1 + 6] = 0.0
                # Awning shadow cast onto window below
                diff[aw_y1 : aw_y1 + 20, wx0 - 4 : wx1 + 4] *= 0.58
                ao[aw_y1 : aw_y1 + 20, wx0 - 4 : wx1 + 4] *= 0.55

    save_pbr_triplet(MONACO_OUT, f"monaco_facade_{style}", diff, height, ao, rough, metal, normal_strength=5.0)
    print(f"[Textures] Baked monaco_facade_{style}_{{diffuse,normal,arm}}.jpg (1024x1024)")


def bake_monaco_armco() -> None:
    """Bake 1024x1024 seamless galvanized triple-rail steel Armco guardrail PBR set."""
    S = 1024
    # Horizontal: 2.0 m tile (1 vertical I-beam post every 512 px = 1.0 m or 2 posts per tile)
    # Vertical: 1.15 m barrier height containing 3 stacked corrugated steel W-beams!
    zinc = fbm_tileable(S, S, 701, octaves=(16, 32, 64, 128))
    micro = fbm_tileable(S, S, 709, octaves=(32, 64, 128, 256))
    scuff = fbm_tileable(S, S, 719, octaves=(4, 8, 16, 32))

    # Galvanized brushed zinc steel base (metallic grey-silver)
    galv = np.stack([0.62 + 0.12 * zinc, 0.64 + 0.12 * zinc, 0.66 + 0.12 * zinc], axis=-1).astype(np.float32)
    height = np.full((S, S), 0.25, dtype=np.float32)
    ao = np.full((S, S), 0.72, dtype=np.float32)
    rough = np.clip(0.38 + 0.18 * micro, 0.26, 0.65).astype(np.float32)
    metal = np.full((S, S), 0.86, dtype=np.float32)

    # Dark recess behind gaps between the 3 steel rails
    diff = galv * 0.22

    # Vertical galvanized steel I-beam support posts behind rails every 256 px
    for px in range(64, S, 256):
        diff[:, px : px + 34] = galv[:, px : px + 34] * 0.55
        height[:, px : px + 34] = 0.42
        ao[:, px : px + 34] = 0.65

    # 3 stacked corrugated W-beam Armco rails (top, mid, bottom)
    rail_bands = [(48, 330), (368, 650), (688, 970)]
    for r0, r1 in rail_bands:
        bh = r1 - r0
        t = np.linspace(0.0, 1.0, bh, dtype=np.float32)[:, None]
        # Authentic W-beam cross-section profile: two protruding crests with a deep center valley!
        # crests at t=0.25 and t=0.75, valley at t=0.50, beveled edges at t=0 and t=1
        crest1 = np.exp(-((t - 0.24) / 0.14) ** 2)
        crest2 = np.exp(-((t - 0.76) / 0.14) ** 2)
        lip = np.clip(np.minimum(t / 0.10, (1.0 - t) / 0.10), 0.0, 1.0)
        profile = (0.35 + 0.58 * np.maximum(crest1, crest2) - 0.18 * np.exp(-((t - 0.50) / 0.09) ** 2)) * lip
        h_band = 0.35 + 0.60 * profile

        # Subtle metallic light variation along the W-beam profile
        shade = 0.78 + 0.26 * profile
        diff[r0:r1, :] = np.clip(galv[r0:r1, :] * shade[:, :, None], 0.0, 1.0)
        height[r0:r1, :] = h_band
        ao[r0:r1, :] = 0.66 + 0.32 * profile

        # Subtle horizontal rubber tire scuff marks on middle & bottom rails
        if r0 > 300:
            scuff_mask = np.clip((scuff[r0:r1, :] - 0.56) * 2.4, 0.0, 0.58)
            diff[r0:r1, :] *= (1.0 - scuff_mask[:, :, None] * 0.62)
            rough[r0:r1, :] = np.clip(rough[r0:r1, :] + scuff_mask * 0.42, 0.26, 0.92)
            metal[r0:r1, :] = np.clip(metal[r0:r1, :] - scuff_mask * 0.65, 0.10, 0.90)

        # Splice seam & galvanized hex bolt heads at each post column
        mid_y = (r0 + r1) // 2
        for px in range(80, S, 256):
            # Vertical rail lap splice shadow every 512 px
            if px % 512 == 80:
                diff[r0:r1, px - 2 : px + 2] *= 0.68
                height[r0:r1, px - 2 : px + 2] -= 0.08
            # Pair of round button-head carriage bolts in the center valley
            for by in (mid_y - 16, mid_y + 16):
                yy, xx = np.ogrid[by - 10 : by + 10, px - 10 : px + 10]
                dist2 = (yy - by) ** 2 + (xx - px) ** 2
                mask = dist2 <= 42
                sub_h = height[by - 10 : by + 10, px - 10 : px + 10]
                sub_d = diff[by - 10 : by + 10, px - 10 : px + 10]
                sub_h[mask] = 0.96
                sub_d[mask] = np.array([0.80, 0.82, 0.84])

    # Soft bottom ground-contact grime
    grad_bot = np.linspace(0.0, 1.0, 96, dtype=np.float32)[:, None, None]
    diff[-96:, :] *= (1.0 - 0.35 * grad_bot)
    ao[-96:, :] *= (1.0 - 0.40 * grad_bot[:, :, 0])

    save_pbr_triplet(MONACO_OUT, "monaco_armco", diff, height, ao, rough, metal, normal_strength=7.5)
    print("[Textures] Baked monaco_armco_{diffuse,normal,arm}.jpg (1024x1024)")


def bake_tecpro() -> None:
    """Bake 1024x512 seamless alternating crimson-red & white FIA Tecpro barrier PBR set."""
    W, H = 1024, 512
    grain = fbm_tileable(H, W, 811, octaves=(16, 32, 64))
    scuff = fbm_tileable(H, W, 823, octaves=(4, 8, 16, 32))

    # 2 interlocking blocks across width: left = FIA red, right = crisp white
    diff = np.zeros((H, W, 3), dtype=np.float32)
    height = np.full((H, W), 0.78, dtype=np.float32)
    ao = np.full((H, W), 0.92, dtype=np.float32)
    rough = np.clip(0.32 + 0.08 * grain, 0.24, 0.48).astype(np.float32)
    metal = np.full((H, W), 0.03, dtype=np.float32)

    red = np.array([0.82, 0.075, 0.065], dtype=np.float32)
    white = np.array([0.92, 0.92, 0.90], dtype=np.float32)

    for idx, col in enumerate((red, white)):
        x0, x1 = idx * 512, (idx + 1) * 512
        diff[:, x0:x1] = col[None, None, :] * (0.95 + 0.08 * grain[:, x0:x1, None])
        # Deep vertical interlocking seam between adjacent Tecpro modules
        seam = 16
        height[:, x0 : x0 + seam] = 0.20
        height[:, x1 - seam : x1] = 0.20
        ao[:, x0 : x0 + seam] = 0.35
        ao[:, x1 - seam : x1] = 0.35
        diff[:, x0 : x0 + seam] *= 0.45
        diff[:, x1 - seam : x1] *= 0.45

        # Molded vertical structural stiffening ribs (3 ribs per block)
        for rx in (x0 + 128, x0 + 256, x0 + 384):
            height[44:452, rx - 14 : rx + 14] = 0.56
            ao[44:452, rx - 14 : rx + 14] = 0.72
            diff[44:452, rx - 14 : rx + 14] *= 0.88

        # Top molded interlocking lip & recessed lifting slot
        height[:36, x0 + 20 : x1 - 20] = 0.94
        height[14:30, x0 + 180 : x0 + 332] = 0.32
        ao[14:30, x0 + 180 : x0 + 332] = 0.45

        # Heavy black nylon/steel coupling straps across horizontal mid bands
        for sy in (140, 355):
            diff[sy : sy + 24, x0:x1] = np.array([0.09, 0.095, 0.105])
            height[sy : sy + 24, x0:x1] = 0.90
            rough[sy : sy + 24, x0:x1] = 0.65
            metal[sy : sy + 24, x0:x1] = 0.18

    # Black rubber scuff marks smoothly tapered toward bottom third
    scuff_fade = np.linspace(0.0, 1.0, H - 250, dtype=np.float32)[:, None] ** 1.4
    scuff_zone = np.clip((scuff[250:, :] - 0.56) * 2.5, 0.0, 0.65) * scuff_fade
    diff[250:, :] *= (1.0 - scuff_zone[:, :, None] * 0.72)
    rough[250:, :] = np.clip(rough[250:, :] + scuff_zone * 0.45, 0.24, 0.92)
    # Dark rubber base bumper strip
    diff[-32:, :] = np.array([0.07, 0.075, 0.08])
    rough[-32:, :] = 0.82
    height[-32:, :] = 0.64

    for out_dir in (MONACO_OUT, MIAMI_OUT):
        save_pbr_triplet(out_dir, "tecpro", diff, height, ao, rough, metal, normal_strength=6.0)
    print("[Textures] Baked tecpro_{diffuse,normal,arm}.jpg (1024x512) for Monaco & Miami")


def draw_centered_text(draw: ImageDraw.ImageDraw, box: tuple[int, int, int, int], text: str, font, fill) -> None:
    x0, y0, x1, y1 = box
    bb = draw.textbbox((0, 0), text, font=font)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    tx = x0 + (x1 - x0 - tw) // 2
    ty = y0 + (y1 - y0 - th) // 2 - bb[1] // 2
    draw.text((tx, ty), text, fill=fill, font=font)


def bake_monaco_sign_and_sponsors() -> None:
    """Bake authentic Monaco GP gantry banner, 4-band sponsor wall atlas, Miami 4-band atlas & braking markers."""
    # 1. Overhead Monaco GP Gantry Banner (2048 x 256)
    img = Image.new("RGB", (2048, 256), (16, 20, 28))
    d = ImageDraw.Draw(img)
    # Iconic Monaco Principality red/white lozenge diamond pattern on both wings
    for wing_x in (0, 1568):
        d.rectangle([wing_x, 0, wing_x + 480, 256], fill=(246, 246, 248))
        step = 64
        for ry in range(-step, 256 + step, step):
            for rx in range(wing_x - step, wing_x + 480 + step, step):
                if ((rx // step) + (ry // step)) % 2 == 0:
                    d.polygon(
                        [(rx, ry - 32), (rx + 32, ry), (rx, ry + 32), (rx - 32, ry)],
                        fill=(206, 17, 38),
                    )
    d.rectangle([480, 0, 1568, 256], fill=(15, 19, 27))
    d.rectangle([480, 0, 1568, 16], fill=(206, 17, 38))
    d.rectangle([480, 240, 1568, 256], fill=(212, 175, 55))
    draw_centered_text(d, (480, 24, 1568, 168), "MONACO GRAND PRIX", load_font(86, True), (250, 250, 252))
    draw_centered_text(d, (480, 164, 1568, 234), "PRINCIPALITY STREET CIRCUIT  ·  2026", load_font(34, True), (222, 190, 92))
    img.save(MONACO_OUT / "monaco_sign.png")

    # 2. Monaco Race-Weekend Trackside Sponsor Atlas (2048 x 1024 = 4 horizontal bands x 256 px)
    ms = Image.new("RGB", (2048, 1024), (16, 18, 22))
    dm = ImageDraw.Draw(ms)
    # Band 0 (y=0..256): ZELVORA (invented mark) · charcoal + red/green geometric crest
    dm.rectangle([0, 0, 2048, 256], fill=(20, 22, 26))
    dm.rectangle([0, 0, 2048, 14], fill=(214, 24, 34))
    dm.rectangle([0, 242, 2048, 256], fill=(0, 128, 72))
    for rx in (0, 1024):
        dm.polygon([(rx + 54, 48), (rx + 184, 48), (rx + 184, 148), (rx + 119, 204), (rx + 54, 148)], fill=(60, 62, 70))
        dm.polygon([(rx + 54, 126), (rx + 184, 126), (rx + 184, 148), (rx + 119, 204), (rx + 54, 148)], fill=(200, 200, 210))
        draw_centered_text(dm, (rx + 54, 62, rx + 184, 130), "ZV", load_font(40, True), (252, 252, 252))
        draw_centered_text(dm, (rx + 204, 30, rx + 980, 155), "ZELVORA", load_font(86, True), (248, 248, 250))
        draw_centered_text(dm, (rx + 204, 152, rx + 980, 228), "PRECISION TIMING", load_font(34, True), (210, 212, 218))

    # Band 1 (y=256..512): AEROLUNE (invented mark) · green & gold
    dm.rectangle([0, 256, 2048, 512], fill=(20, 40, 70))
    dm.rectangle([0, 256, 2048, 272], fill=(214, 176, 68))
    dm.rectangle([0, 496, 2048, 512], fill=(214, 176, 68))
    for rx in (0, 1024):
        # Generic gold ring-and-bar emblem (no real-world mark)
        cx, cy = rx + 130, 384
        dm.ellipse([cx - 46, cy - 46, cx + 46, cy + 46], outline=(230, 192, 82), width=9)
        dm.rectangle([cx - 30, cy - 6, cx + 30, cy + 6], fill=(230, 192, 82))
        draw_centered_text(dm, (rx + 210, 286, rx + 970, 416), "AEROLUNE", load_font(96, False), (250, 248, 240))
        draw_centered_text(dm, (rx + 210, 412, rx + 970, 486), "MONTE-CARLO  ·  GRAND PRIX", load_font(34, True), (232, 198, 96))

    # Band 2 (y=512..768): two invented marks (VELDRANO + NORDAXA) split board
    dm.rectangle([0, 512, 1024, 768], fill=(18, 18, 20))
    dm.rectangle([0, 512, 1024, 536], fill=(24, 64, 140))
    dm.rectangle([0, 744, 1024, 768], fill=(218, 24, 30))
    dm.rectangle([60, 558, 964, 722], fill=(236, 236, 240))
    draw_centered_text(dm, (60, 562, 964, 718), "VELDRANO", load_font(112, True), (24, 64, 140))
    dm.rectangle([1024, 512, 2048, 768], fill=(64, 40, 96))
    dm.rectangle([1024, 512, 2048, 530], fill=(236, 120, 40))
    dm.rectangle([1024, 750, 2048, 768], fill=(236, 120, 40))
    draw_centered_text(dm, (1060, 550, 2010, 728), "NORDAXA", load_font(108, True), (248, 250, 252))

    # Band 3 (y=768..1024): event board crimson/white + SOLENNA (invented mark) navy/gold
    dm.rectangle([0, 768, 1024, 1024], fill=(198, 16, 36))
    for i in range(6):
        x = i * 40
        dm.polygon([(x, 1024), (x + 22, 1024), (x + 48, 768), (x + 26, 768)], fill=(248, 248, 250))
    draw_centered_text(dm, (240, 790, 990, 922), "MONACO GP", load_font(92, True), (252, 252, 252))
    draw_centered_text(dm, (240, 922, 990, 998), "STREET CIRCUIT  ·  MONACO", load_font(36, True), (245, 224, 180))
    dm.rectangle([1024, 768, 2048, 1024], fill=(12, 34, 74))
    dm.rectangle([1024, 768, 2048, 786], fill=(214, 176, 68))
    dm.rectangle([1024, 1006, 2048, 1024], fill=(214, 176, 68))
    draw_centered_text(dm, (1060, 796, 2010, 926), "SOLENNA", load_font(96, True), (250, 250, 252))
    draw_centered_text(dm, (1060, 926, 2010, 996), "PORT HERCULE  ·  MONTE-CARLO", load_font(34, True), (222, 190, 94))
    ms.save(MONACO_OUT / "monaco_sponsors.png")

    # 3. Miami Race-Weekend Trackside Sponsor Atlas (2048 x 1024 = 4 horizontal bands)
    mi = Image.new("RGB", (2048, 1024), (10, 32, 48))
    di = ImageDraw.Draw(mi)
    # Band 0: MIAMI GRAND PRIX · 2026 (teal + coral-pink Miami speed stripes)
    di.rectangle([0, 0, 2048, 256], fill=(10, 38, 54))
    for sx in (0, 1740):
        for k in range(6):
            c = (0, 190, 196) if k % 2 == 0 else (246, 98, 146)
            x0 = sx + k * 48
            di.polygon([(x0, 256), (x0 + 26, 256), (x0 + 68, 0), (x0 + 42, 0)], fill=c)
    draw_centered_text(di, (320, 28, 1720, 162), "MIAMI GRAND PRIX", load_font(94, True), (250, 252, 254))
    draw_centered_text(di, (320, 164, 1720, 232), "MIAMI INTERNATIONAL AUTODROME  ·  2026", load_font(34, True), (94, 232, 234))

    # Band 1: LUMIVEX (invented mark) · sapphire navy & white
    di.rectangle([0, 256, 2048, 512], fill=(8, 24, 62))
    di.rectangle([0, 256, 2048, 272], fill=(24, 152, 255))
    di.rectangle([0, 496, 2048, 512], fill=(24, 152, 255))
    for rx in (0, 1024):
        draw_centered_text(di, (rx + 40, 294, rx + 984, 424), "LUMIVEX", load_font(96, True), (250, 252, 255))
        draw_centered_text(di, (rx + 40, 422, rx + 984, 486), "TITLE PARTNER  ·  MIAMI GP", load_font(34, True), (120, 198, 255))

    # Band 2: VELDRANO + NORDAXA (invented marks)
    di.rectangle([0, 512, 1024, 768], fill=(18, 18, 20))
    di.rectangle([60, 558, 964, 722], fill=(236, 236, 240))
    draw_centered_text(di, (60, 562, 964, 718), "VELDRANO", load_font(112, True), (24, 64, 140))
    di.rectangle([1024, 512, 2048, 768], fill=(64, 40, 96))
    draw_centered_text(di, (1060, 550, 2010, 728), "NORDAXA", load_font(108, True), (248, 250, 252))

    # Band 3: MARVENT + AEROLUNE (invented marks)
    di.rectangle([0, 768, 1024, 1024], fill=(14, 14, 18))
    di.rectangle([0, 768, 1024, 788], fill=(238, 178, 42))
    di.rectangle([0, 1004, 1024, 1024], fill=(238, 178, 42))
    draw_centered_text(di, (40, 796, 984, 924), "MARVENT", load_font(96, True), (248, 212, 86))
    draw_centered_text(di, (40, 922, 984, 996), "MIAMI GARDENS  ·  MARINA", load_font(36, True), (244, 244, 246))
    di.rectangle([1024, 768, 2048, 1024], fill=(20, 40, 70))
    di.rectangle([1024, 768, 2048, 784], fill=(214, 176, 68))
    di.rectangle([1024, 1008, 2048, 1024], fill=(214, 176, 68))
    draw_centered_text(di, (1060, 804, 2010, 944), "AEROLUNE", load_font(100, False), (250, 248, 240))
    draw_centered_text(di, (1060, 938, 2010, 1000), "PRECISION TIMING", load_font(32, True), (232, 198, 96))
    mi.save(MIAMI_OUT / "miami_sponsors.png")

    # 4. FIA Distance Braking Marker Boards (1024 x 256 -> 3 square panels: 150 | 100 | 50)
    bb = Image.new("RGB", (1024, 256), (242, 202, 22))
    db = ImageDraw.Draw(bb)
    for idx, label in enumerate(("150", "100", "50")):
        x0 = int(idx * (1024 / 3))
        x1 = int((idx + 1) * (1024 / 3))
        bg = (242, 202, 22) if label != "50" else (216, 24, 28)
        fg = (16, 18, 20) if label != "50" else (250, 250, 252)
        db.rectangle([x0, 0, x1, 256], fill=bg)
        db.rectangle([x0 + 10, 10, x1 - 10, 246], outline=fg, width=8)
        draw_centered_text(db, (x0 + 10, 16, x1 - 10, 240), label, load_font(132, True), fg)
    for out_dir in (MONACO_OUT, MIAMI_OUT):
        bb.save(out_dir / "brake_boards.png")

    print("[Textures] Baked monaco_sign.png, monaco_sponsors.png, miami_sponsors.png, brake_boards.png")


def main() -> None:
    for style, seed in (("belleepoque", 101), ("riviera", 202), ("tower", 303)):
        bake_facade_style(style, seed)
    bake_monaco_armco()
    bake_tecpro()
    bake_monaco_sign_and_sponsors()


if __name__ == "__main__":
    main()
