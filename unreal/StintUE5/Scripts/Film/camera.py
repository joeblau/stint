# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy","scipy"]
# ///
"""One continuous 30 s negative, eight rigs. No time warps or camera resets mid-corner."""

import json
from pathlib import Path
import numpy as np
from scipy.ndimage import gaussian_filter1d as gaussian

work = Path(__file__).resolve().parents[4] / "build/raidillon"
frames = np.fromfile(work / "field.bin", "<u4").reshape(-1, 1024)[600:4200:2].copy()
assert len(frames) == 1800 and np.all(frames[:, 2] == 14)
v = frames.view("<f4")
hero = int.from_bytes(b"NOR", "big")
i = int(np.flatnonzero(frames[0, 12:228:9] == hero)[0])
assert np.all(frames[:, 12 + i * 9] == hero)
p = v[:, 13 + i * 9 : 16 + i * 9].astype(float)
heading, pitch = np.unwrap(v[:, 16 + i * 9].astype(float)), v[:, 17 + i * 9].astype(float)
speed = v[:, 20 + i * 9].astype(float)
time = np.arange(len(p)) / 60
assert np.linalg.norm(np.diff(p, axis=0), axis=1).max() < 1.8


def unit(a):
    return a / np.linalg.norm(a, axis=-1, keepdims=True)


def axes(h, g):
    f = np.stack([np.sin(h) * np.cos(g), np.sin(g), -np.cos(h) * np.cos(g)], axis=-1)
    r = np.stack([np.cos(h), np.zeros_like(h), np.sin(h)], axis=-1)
    return f, r, np.cross(r, f)


def project(d):
    side = unit(np.cross(d, [0.0, 1.0, 0.0]))
    return side, np.cross(side, d)


f, r, u = axes(heading, pitch)
# A cable rig lags into the bends. Keep the hero in frame under hard braking.
smooth = lambda a: gaussian(a, 6, axis=0, mode="nearest")
lag = smooth(heading) - np.clip(np.gradient(smooth(heading)) * 6, -0.055, 0.055)
ff, rr, uu = axes(lag, smooth(pitch))


def rig(x, y, z, boom=False):
    front, side, up = (ff, rr, uu) if boom else (f, r, u)
    return (
        p + np.asarray(x)[..., None] * side + np.asarray(y)[..., None] * up + np.asarray(z)[..., None] * front
    )


# Each cut has a constant absolute time and a continuous position spline.
cuts = [0, 150, 270, 750, 900, 1104, 1272, 1494, 1800]
static = []
frames[:, 1] = np.arange(1, len(p) + 1)
frames[:, 1001] = 120
v[:, 1007] = 0.22  # broken sky, dry as observed. Cloud fraction is art direction.
for j, (a, b) in enumerate(zip(cuts, cuts[1:])):
    z = np.clip((time - a / 60) * 60 / (b - a), 0, 1)
    drift = z * z * (3 - 2 * z)
    roll = -0.40 * np.sin(time * 1.9)
    mode = j + 5
    if j == 0:
        eye = rig(-1.43 + 0.84 * drift, 0.61 + 0.51 * drift, -3.86 - 1.52 * drift)
        target = rig(0.25 + 0.30 * drift, 0.52, 0.05 + 1.8 * drift)
        fov = 66 - 6 * drift
        roll = -2.1 + 2.2 * drift
    if j in (1, 5):
        # Focus pull and pan from a static tower, including the Doppler pass.
        mode = 2
        k = b - 33 if j == 1 else b + 29
        station = rig(13.1 if j == 1 else -10.1, 5.6 if j == 1 else 2.8, 0)[k]
        eye = np.broadcast_to(station, p.shape).copy()
        target = rig(0, 0.58, 0.9)
        dist = np.linalg.norm(target - eye, axis=1)
        fov = 30 + 19 * drift if j == 1 else 9.6 + 2.0 * drift
        roll = np.zeros_like(time)
        static.append([a, b, station.tolist()])
    if j == 2:
        mode = 1
        # One take through the compression, the right-hand climb and the blind left.
        buzz = (0.0025 * np.sin(time * 90) + 0.0018 * np.sin(time * 42)) * speed / 86
        eye = rig(0, 1.20 + buzz, 0.105)
        target = rig(0.06 * np.sin(time * 1.65), 0.30 + buzz * 3, 12)
        fov = 92 + np.clip((speed - 70) / 10, 0, 2)
        roll = -0.38 * gaussian(np.gradient(heading) * 60, 3)
    if j == 3:
        eye = rig(-1.26 + 0.75 * drift, 0.42 + 0.28 * drift, 4.46 + 0.78 * drift)
        target = rig(-0.31, 0.52 - 0.11 * drift, 0.95)
        roll = 1.10 - 0.96 * drift
        fov = 60 - 3 * drift
    if j == 4:
        eye = rig(1.68 - 1.30 * drift, 0.59 + 0.41 * drift, -4.38 - 0.83 * drift)
        target = rig(-0.10, 0.63, 1.6)
        fov = 66 - 5 * drift
        roll = 1.04 - 0.82 * drift
    if j == 6:
        eye = rig(0.52 - 1.45 * drift, 1.50 + 1.24 * drift, -5.65 - 1.54 * drift, True)
        target = rig(0.12, 0.45, 2.1, True)
        fov = 64 - 9 * drift
        roll = np.clip(-1.7 * np.gradient(smooth(heading)) * 60, -1.6, 1.6)
    if j == 7:
        eye = rig(-1.11, 0.92, -1.23)
        target = rig(-1.58, 0.65, 7.85)
        fov = 90 - 2 * drift
        roll = np.clip(-0.57 * np.gradient(smooth(heading)) * 60, -0.62, 0.62)
    d = unit(target - eye)
    right, up = project(d)
    focal = 0.5 / np.tan(np.radians(fov) * 0.5)
    shutter = 1 / 120
    travel = np.gradient(eye, axis=0) * 60 * 100 * shutter
    dot = lambda x, y: (x * y).sum(1)
    movement = np.stack(
        [
            -focal * dot(right, travel),
            focal * 2560 / 1080 * dot(up, travel),
            dot(d, travel),
            -focal * dot(right, np.gradient(d, axis=0)) * 60 * shutter,
        ],
        axis=1,
    )
    v[a:b, 4:7] = eye[a:b]
    v[a:b, 7:10] = target[a:b]
    v[a:b, 10] = fov[a:b]
    frames[a:b, 11] = (mode << 24) | hero
    v[a:b, 997:1001] = movement[a:b]
    v[a:b, 1023] = roll[a:b]
assert np.all(np.isfinite(v[:, 4:11]))
frames.tofile(work / "poses.bin")
(work / "cuts.json").write_text(json.dumps(dict(cuts=cuts, static=static, hero=i)))
print("Packed", len(p), "exposures at 60 fps. Speed range", speed.min(), speed.max())
