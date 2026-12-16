# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow"]
# ///
"""Capture each pose once, synchronising on the stamped GPU readback, never the clock."""

import argparse
import fcntl
import json
import mmap
import plistlib
import struct
import subprocess
import tempfile
import time
from pathlib import Path
from PIL import Image

work = Path(__file__).resolve().parents[4] / "build/raidillon"
parser = argparse.ArgumentParser()
parser.add_argument("--proof", action="store_true")
parser.add_argument("--stage", type=Path, default=work / "project/StintUE5/Saved/StagedBuilds")
parser.add_argument("--frames", type=int, nargs="+")
parser.add_argument("--start", type=int, default=0)
parser.add_argument("--stop", type=int, default=1800)
parser.add_argument("--settle", type=int, default=1)
args = parser.parse_args()
content = args.stage / "Mac/StintUE5-Mac-Shipping.app/Contents"
binary = content / "MacOS" / plistlib.loads((content / "Info.plist").read_bytes())["CFBundleExecutable"]
w, h = (1280, 540) if args.proof else (2560, 1080)
path = work / ("proof" if args.proof else "negative")
path.mkdir(exist_ok=True)
packets = (work / "poses.bin").read_bytes()
cuts = json.loads((work / "cuts.json").read_text())["cuts"]
samples = [
    0,
    74,
    147,
    150,
    186,
    214,
    230,
    237,
    260,
    270,
    352,
    440,
    484,
    516,
    540,
    579,
    604,
    651,
    710,
    750,
    816,
    898,
    900,
    1000,
    1103,
    1104,
    1178,
    1240,
    1257,
    1271,
    1272,
    1410,
    1493,
    1494,
    1590,
    1720,
    1799,
]
indices = args.frames or (samples if args.proof else range(args.start, args.stop))


def capture(directory):
    with (directory / "state").open("w+b") as state, (directory / "video").open("w+b") as video:
        state.truncate(4096)
        video.truncate(16 + w * h * 4)
        out = mmap.mmap(video.fileno(), 0)

        def publish(i):
            fcntl.flock(state, fcntl.LOCK_EX)
            try:
                state.seek(0)
                state.write(packets[4096 * i : 4096 * (i + 1)])
                state.flush()
            finally:
                fcntl.flock(state, fcntl.LOCK_UN)

        publish(indices[0])
        cmd = [
            binary,
            "-Windowed",
            "-RenderOffscreen",
            "-ForceRes",
            f"-ResX={w}",
            f"-ResY={h}",
            "-NoSplash",
            "-NoSound",
            "-NoTextureStreaming",
            "-Unattended",
            "-StintBridge",
            "-StintFilm",
            "-StintMap=/Game/Maps/L_SpafrancorchampsGP",
        ]
        if args.proof:
            cmd.append("-StintProof")
        child = subprocess.Popen(
            cmd, stdin=(directory / "state").open("r+b"), stdout=(directory / "video").open("r+b")
        )
        last = 0

        def read(i, settle):
            nonlocal last
            deadline = time.monotonic() + (200 if not last else 35)
            initial = None
            while time.monotonic() < deadline:
                if child.poll() is not None:
                    raise RuntimeError(f"Unreal exited with {child.returncode}")
                if struct.unpack_from("<I", out, 4)[0] == last:
                    time.sleep(0.001)
                    continue
                fcntl.flock(video, fcntl.LOCK_SH)
                try:
                    magic, last, pose, height = struct.unpack_from("<4I", out)
                    assert magic == 0x53544631 and height == h
                    if pose != i + 1:
                        continue
                    if initial is None:
                        initial = last
                    if last - initial + 1 >= settle:
                        return out[16:]
                finally:
                    fcntl.flock(video, fcntl.LOCK_UN)
            raise TimeoutError(f"{i} last {last}, header {struct.unpack_from('<4I', out)}")

        try:
            t0 = time.monotonic()
            for j, i in enumerate(indices):
                publish(i)
                buf = read(i, 50 if j == 0 else 22 if i in cuts else 10 if args.proof else args.settle)
                if not args.proof:
                    tmp = path / f"pending-{i:04}.bgra"
                    tmp.write_bytes(buf)
                    tmp.replace(path / f"{i:04}.bgra")
                if args.proof or i in samples or i % 90 == 0 or j == 0:
                    im = Image.frombytes("RGBA", (w, h), buf, "raw", "BGRA").convert("RGB")
                    im.save(path / f"{i:04}.jpg", quality=96)
                if args.proof or i % 60 == 0 or i in cuts or j in (0, 10, len(indices) - 1):
                    print(f"pose {i}  readback {last}  elapsed {time.monotonic() - t0:.2f}", flush=True)
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(6)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            out.close()


with tempfile.TemporaryDirectory(prefix="StintFilm-") as d:
    capture(Path(d))
