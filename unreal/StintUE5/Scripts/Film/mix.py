# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy"]
# ///
"""Mix a continuous telemetry stem with two fixed stereo track microphones."""

import json
from pathlib import Path
import numpy as np
from scipy.signal import butter, sosfilt
from scipy.ndimage import gaussian_filter1d
from scipy.io.wavfile import write

work = Path(__file__).resolve().parents[4] / "build/raidillon"
data = json.loads((work / "cuts.json").read_text())
fs = 48000
source = np.fromfile(work / "field.f32", "<f4").reshape(-1, 2).astype(float)
x = np.fromfile(work / "poses.bin", "<u4").reshape(-1, 1024)
v = x.view("<f4")
track = v[:, 12 : 12 + 14 * 9].reshape(-1, 14, 9)[:, :, 1:4].astype(float)
hero = data["hero"]
t = np.arange(30 * fs) / fs
clock = np.arange(1800) / 60
stem = source[fs * 5 : fs * 35]


def band(sound, hz, kind="low"):
    return sosfilt(butter(2, hz, btype=kind, fs=fs, output="sos"), sound, axis=0)


def envelope(start, end, seconds=0.07):
    return 0.5 + 0.5 * np.sin(np.clip(np.minimum(t - start, end - t) / seconds, -1, 1) * np.pi / 2)


def delay(a, ms):
    out = np.zeros_like(a)
    n = round(ms * 0.001 * fs)
    out[n:] = a[:-n]
    return out


# Open air, a more enclosed mic under the halo and a short, asymmetric
# reflection from the pit wall. Keep the same running oscillator at cuts.
mid = stem.mean(1, keepdims=True)
bed = stem + 0.28 * (stem - mid)
bottom = band(band(mid, 34, "high"), 125)
top = band(stem, 2450, "high")
mix = bed + 0.47 * bottom + 0.17 * top
aboard = envelope(4.5, 12.5)[:, None]
inside = band(0.62 * stem + 0.38 * mid, 5300) + 0.64 * bottom + 0.09 * top
mix = mix * (1 - aboard) + inside * aboard
mix += (
    envelope(0, 7, 0.4)[:, None]
    * 0.12
    * band(np.stack((delay(mid[:, 0], 23), delay(mid[:, 0], 51)), axis=1), 3500)
)
# Weight at the bottom of the hill comes from change of grade times velocity.
load = np.gradient(gaussian_filter1d(v[:, 17 + hero * 9].astype(float), 6)) * 60 * v[:, 20 + hero * 9] / 9.81
mix += np.interp(t, clock, np.clip(load, 0, 2))[:, None] * bottom * 0.38
# Arrival time t + distance/c implicitly includes pitch change on approach
# and departure. Use several cars for a receding field behind the lead pair.
for a, b, eye in data["static"]:
    mask = envelope(a / 60, b / 60, 0.115)
    ii = np.flatnonzero(mask > 0)
    mic = np.zeros((len(ii), 2))
    axis = track[b - 1, hero] - track[a, hero]
    axis /= np.linalg.norm(axis)
    for j in range(track.shape[1]):
        rel = track[:, j] - eye
        dist = np.linalg.norm(rel, axis=1)
        emit = np.interp(t[ii], clock + dist / 343, clock)
        distance = np.interp(emit, clock, dist)
        pan = 0.79 * np.interp(emit, clock, (rel @ axis) / dist)
        # Distant cars reuse a decorrelated engine voice. Only the hero
        # has its own continuous telemetry mix.
        offset = 0 if j == hero else 0.057 * (j + 1)
        wave = np.interp((emit + offset + 5) * fs, np.arange(len(source)), source[:, 0])
        amp = (1 if j == hero else 0.36) * np.power(12 / np.maximum(7, distance), 0.86)
        mic += (wave * amp)[:, None] * np.sqrt(np.stack((1 - pan, 1 + pan), axis=1))
    mic = band(mic, 9700)
    mic += 0.22 * band(delay(mic[:, ::-1], 78), 2300)
    # Keep engine fundamentals underneath the long-lens cut as a sound bridge.
    retained = 0.11 * bottom[ii] + (0.11 if a < 600 else 0.22) * mix[ii]
    mix[ii] += (mic * 1.23 + retained - mix[ii]) * mask[ii, None]

mix = band(mix, 30, "high")
mix *= np.clip(t / 0.075, 0, 1)[:, None] * np.clip((30 - t) / 0.27, 0, 1)[:, None]
mix = 0.92 * np.tanh(mix * 1.42)
assert np.isfinite(mix).all()
print("sample peak dBFS", 20 * np.log10(abs(mix).max()), "RMS", 20 * np.log10(np.sqrt((mix * mix).mean())))
write(work / "Spa.wav", fs, mix.astype("f4"))
