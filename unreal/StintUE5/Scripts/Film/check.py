# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy"]
# ///
"""Verify timebase, decode every delivery frame and check for holds or black frames."""

import json
from pathlib import Path
import subprocess
import numpy as np

dst = Path(__file__).resolve().parents[4] / "build/raidillon"
movie = dst / "review/Raidillon.mp4"
probe = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_streams", "-of", "json", movie]))
video, audio = probe["streams"]
assert (video["width"], video["height"], video["r_frame_rate"], video["nb_frames"]) == (
    2560,
    1080,
    "60/1",
    "1800",
)
assert (audio["channels"], audio["sample_rate"]) == (2, "48000")
assert all(abs(float(s["duration"]) - 30) < 0.001 for s in (video, audio))
assert all(abs(float(s["start_time"])) < 0.001 for s in (video, audio))
samples = np.frombuffer(
    subprocess.check_output(["ffmpeg", "-v", "error", "-i", movie, "-map", "0:a", "-f", "f32le", "pipe:1"]),
    "<f4",
).reshape(-1, 2)
assert np.isfinite(samples).all() and abs(samples).max() <= 1
print("Peak", abs(samples).max(), "L/R rms", np.mean(samples**2, axis=0) ** 0.5)
raw = subprocess.check_output(
    [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        movie,
        "-map",
        "0:v",
        "-vf",
        "scale=256:108,format=gray",
        "-fps_mode",
        "passthrough",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
)
f = np.frombuffer(raw, "u1").reshape(-1, 108, 256)
assert f.shape[0] == 1800
assert f.mean((1, 2)).min() > 8
diff = abs(np.diff(f.astype(np.int16), axis=0)).mean((1, 2))
assert diff.min() > 0.03, int(diff.argmin())
cuts = json.loads((dst / "cuts.json").read_text())["cuts"]
for a, b in zip(cuts, cuts[1:]):
    changes = diff[a : b - 1]
    print(
        a,
        b,
        "min/median/peak change",
        np.quantile(changes, [0, 0.5, 1]).round(2),
        "peak frame",
        a + changes.argmax() + 1,
    )
print("Verified 1800 frames, 60 Hz, 30 seconds, 48 kHz stereo.")
