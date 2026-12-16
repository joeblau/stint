# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "scipy>=1.14", "pillow>=11"]
# ///
"""Standalone fast baker for the shared 2026 F1 articulated fleet (MiamiFleet.glb)."""
from __future__ import annotations

import math
import struct
import sys
from pathlib import Path

import numpy as np
from PIL import Image

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from miami_glb import GLB  # noqa: E402
from miami_wheels import bake_materials, wheel  # noqa: E402
from fleet_detail import hardware  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
VENUE = ROOT / "unreal/Assets/miami"
TMP = ROOT / "build/miami"
TMP.mkdir(parents=True, exist_ok=True)


def main() -> None:
    fleet = GLB()
    bake_materials(fleet, TMP)
    front = wheel(fleet, 0.326)
    fleet.mesh("Wheel_Front", [front])
    fleet.mesh("Wheel_Rear", [wheel(fleet, 0.405)])
    for name in ("Rolling", "Racing"):
        fleet.mesh("Wheel_" + name, [dict(front, material=fleet.materials[name])])

    fleet.mat("TailLED", color=(0.90, 0.025, 0.012), rough=0.20)
    fleet.doc["materials"][-1]["emissiveFactor"] = [1.0, 0.03, 0.005]

    car = (ROOT / "apple/Stint/Resources/Car/car-detail.meshbin").read_bytes()
    assert car[:4] == b"CAR1"
    cursor = 4
    parts = []
    for i, offset in enumerate([(0, 0, 0), (0, 0.922, 2.181)]):
        n, k = struct.unpack_from("<II", car, cursor)
        cursor += 8
        vertices = np.frombuffer(car, "<f4", n * 12, cursor).reshape(-1, 12)
        cursor += 48 * n
        indices = np.frombuffer(car, "<u2", k, cursor).reshape(-1, 3)
        cursor += 2 * k
        if i == 0:
            centers = vertices[indices, :3].mean(axis=1)
            indices = indices[~((centers[:, 2] > 2.404) & (np.abs(centers[:, 0]) < 0.05))]
        parts.append(fleet.primitive(vertices[:, :3] + offset, vertices[:, 3:6], vertices[:, 6:8], indices, "Slick", vertices[:, 8:]))

    def rain_light():
        pos, norm, uv, indices = [], [], [], []
        for row in range(5):
            for col in range(3):
                center = np.array([0.031 * (col - 1), 0.283 + 0.037 * row, 2.406])
                for i in range(10):
                    a = i * math.pi / 5
                    c, s = math.cos(a), math.sin(a)
                    k_idx = len(pos)
                    pos.append(center + [0.012 * c, 0.014 * s, 0])
                    norm.append([0.28 * c, 0.28 * s, 0.96])
                    uv.append([0.5 + 0.5 * c, 0.5 + 0.5 * s])
                    if i >= 2:
                        indices.append([k_idx - i, k_idx - 1, k_idx])
        return fleet.primitive(np.array(pos), np.array(norm), np.array(uv), np.array(indices), "TailLED")

    parts.append(hardware(fleet))
    led = rain_light()

    # PaintORM: R=AO, G=Roughness, B=Metallic
    # Swatches 0..10: BASE, INK, DETAIL, CARBON, BLACK, ALLOY, WHITE, RED, HELMET, VISOR, LIGHT
    orm = np.full((512, 512, 3), [255, 62, 68], dtype=np.uint8)
    swatch_rm = [
        (58, 72),   # 0: BASE glossy metallic clear-coat paint
        (68, 62),   # 1: INK secondary paint
        (56, 78),   # 2: DETAIL accent paint
        (134, 24),  # 3: CARBON satin 2x2 twill composite (triggers procedural weave in M_Bodywork!)
        (168, 10),  # 4: BLACK matte cockpit/duct/rubber
        (52, 238),  # 5: ALLOY polished titanium exhaust & suspension joints
        (64, 32),   # 6: WHITE crisp decals/stripes
        (46, 36),   # 7: RED brake calipers & aero accents
        (44, 72),   # 8: HELMET gloss shell
        (18, 224),  # 9: VISOR mirror-iridescent tinted visor
        (72, 42),   # 10: LIGHT T-cam & cockpit OLED
    ]
    for j, (rough, metal) in enumerate(swatch_rm):
        orm[448:, j * 32 : j * 32 + 32, 1:] = [rough, metal]
    Image.fromarray(orm).save(TMP / "PaintORM.png")

    atlases = sorted(TMP.glob("[A-Z][A-Z][A-Z].png"))
    assert len(atlases) >= 20, f"Expected driver livery PNGs in {TMP}, found {len(atlases)}"
    for atlas in atlases:
        key = atlas.stem
        fleet.mat(key, diffuse=atlas, metal=1, rough=1, arm=TMP / "PaintORM.png")
        fleet.mesh("Car_" + key, [dict(part, material=fleet.materials[key]) for part in parts] + [led])

    fleet.write(VENUE / "MiamiFleet.glb")


if __name__ == "__main__":
    main()
