# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "pillow>=11"]
# ///
"""Repeatable Stint UE 5.9 FPS, Frame-Pacing, Zero-Copy IOSurface, and Screenshot Benchmark Suite.

Drives the staged app with synthetic motion or a saved stream of replay packets.
Records new frames seen at the IOSurface bridge, timing percentiles, memory and camera checks.

Looks match the Mac app (UnrealRenderer.swift). The defaults are:
- cinema for every circuit except Spa: launches with -StintCinema and drives on Content/FilmRoads/<Stem>Road.bin;
- spa for spafrancorchamps: launches with -StintSpa and Content/SpaSurvey.
If the film survey is missing, the default falls back to plain, as the app does. --plain is the
old behaviour: no flag, and the unreal/Assets road.
"""
from __future__ import annotations

import argparse
import ctypes
import fcntl
import json
import math
import mmap
import os
import struct
import subprocess
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
STAGE_APP = ROOT / "unreal/StintUE5/Saved/StagedBuilds/Mac/StintUE5-Mac-Shipping.app/Contents/MacOS/StintUE5-Mac-Shipping"
ASSETS = ROOT / "unreal/Assets"
# The staged game's content (what the renderer cooked) first, then the project's source copy.
STAGE_CONTENT = STAGE_APP.parents[1] / "UE/StintUE5/Content"
PROJECT_CONTENT = ROOT / "unreal/StintUE5/Content"
LOOKS = ("plain", "cinema", "spa")
W, H = 1600, 900
VIDEO_BYTES = 16 + W * H * 4

# Signature driver codes matching MiamiFleet.glb
DRIVERS = ["VER", "LEC", "NOR", "HAM", "RUS", "PIA", "ALO", "SAI"]


def driver_code(code: str) -> int:
    b = code.encode("ascii")[:3]
    return (b[0] << 16) | (b[1] << 8) | b[2]


def validate_resolution(width: int, height: int) -> tuple[int, int]:
    if not (16 <= width <= 7680 and 9 <= height <= 4320 and width * 9 == height * 16):
        raise ValueError("resolution must be 16:9 between 16x9 and 7680x4320")
    return width, height


def parse_resolution(value: str) -> tuple[int, int]:
    try:
        width, height = (int(part) for part in value.lower().split("x"))
        return validate_resolution(width, height)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("resolution must be WIDTHxHEIGHT, 16:9, between 16x9 and 7680x4320") from exc


def video_bytes(width: int, height: int) -> int:
    validate_resolution(width, height)
    return 16 + width * height * 4


class IOSurfaceHelper:
    """Minimal macOS IOSurface C-API wrapper via ctypes for testing zero-copy STV2 end-to-end."""

    def __init__(self, width: int = W, height: int = H) -> None:
        self.width, self.height = validate_resolution(width, height)
        self.cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        self.ios = ctypes.CDLL("/System/Library/Frameworks/IOSurface.framework/IOSurface")
        self.cf.CFDictionaryCreateMutable.restype = ctypes.c_void_p
        self.cf.CFDictionaryCreateMutable.argtypes = [ctypes.c_void_p, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
        self.cf.CFStringCreateWithCString.restype = ctypes.c_void_p
        self.cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
        self.cf.CFNumberCreate.restype = ctypes.c_void_p
        self.cf.CFNumberCreate.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
        self.cf.CFDictionarySetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
        self.cf.CFRelease.argtypes = [ctypes.c_void_p]
        self.ios.IOSurfaceCreate.restype = ctypes.c_void_p
        self.ios.IOSurfaceCreate.argtypes = [ctypes.c_void_p]
        self.ios.IOSurfaceGetID.restype = ctypes.c_uint32
        self.ios.IOSurfaceGetID.argtypes = [ctypes.c_void_p]
        self.ios.IOSurfaceLock.restype = ctypes.c_int32
        self.ios.IOSurfaceLock.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]
        self.ios.IOSurfaceUnlock.restype = ctypes.c_int32
        self.ios.IOSurfaceUnlock.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]
        self.ios.IOSurfaceGetBaseAddress.restype = ctypes.c_void_p
        self.ios.IOSurfaceGetBaseAddress.argtypes = [ctypes.c_void_p]
        self.ios.IOSurfaceGetBytesPerRow.restype = ctypes.c_size_t
        self.ios.IOSurfaceGetBytesPerRow.argtypes = [ctypes.c_void_p]
        self.kCFBooleanTrue = ctypes.c_void_p.in_dll(self.cf, "kCFBooleanTrue").value
        self.kCFTypeDictionaryKeyCallBacks = ctypes.addressof(ctypes.c_void_p.in_dll(self.cf, "kCFTypeDictionaryKeyCallBacks"))
        self.kCFTypeDictionaryValueCallBacks = ctypes.addressof(ctypes.c_void_p.in_dll(self.cf, "kCFTypeDictionaryValueCallBacks"))

    def create_ring(self, count: int = 3) -> tuple[list[int], list[int]]:
        refs, ids = [], []
        for _ in range(count):
            d = self.cf.CFDictionaryCreateMutable(None, 0, self.kCFTypeDictionaryKeyCallBacks, self.kCFTypeDictionaryValueCallBacks)
            for k, val in [
                (b"IOSurfaceWidth", self.width),
                (b"IOSurfaceHeight", self.height),
                (b"IOSurfaceBytesPerElement", 4),
                (b"IOSurfacePixelFormat", 0x42475241),
            ]:
                ks = self.cf.CFStringCreateWithCString(None, k, 0x08000100)
                num_v = ctypes.c_int32(val)
                vn = self.cf.CFNumberCreate(None, 3, ctypes.byref(num_v))  # kCFNumberSInt32Type=3
                self.cf.CFDictionarySetValue(d, ks, vn)
                self.cf.CFRelease(ks)
                self.cf.CFRelease(vn)
            ks_g = self.cf.CFStringCreateWithCString(None, b"IOSurfaceIsGlobal", 0x08000100)
            self.cf.CFDictionarySetValue(d, ks_g, self.kCFBooleanTrue)
            self.cf.CFRelease(ks_g)
            surf = self.ios.IOSurfaceCreate(d)
            self.cf.CFRelease(d)
            if not surf:
                raise RuntimeError("IOSurfaceCreate failed")
            refs.append(surf)
            ids.append(int(self.ios.IOSurfaceGetID(surf)))
        return refs, ids

    def read_rgb(self, surf_ref: int) -> np.ndarray:
        self.ios.IOSurfaceLock(surf_ref, 1, None)  # kIOSurfaceLockReadOnly=1
        try:
            addr = self.ios.IOSurfaceGetBaseAddress(surf_ref)
            bpr = int(self.ios.IOSurfaceGetBytesPerRow(surf_ref))
            buf = (ctypes.c_uint8 * (bpr * self.height)).from_address(addr)
            arr = np.frombuffer(buf, dtype=np.uint8).reshape(self.height, bpr)[:, : self.width * 4].reshape(self.height, self.width, 4)
            return arr[:, :, [2, 1, 0]].copy()  # BGRA -> RGB
        finally:
            self.ios.IOSurfaceUnlock(surf_ref, 1, None)

    def release(self, refs: list[int]) -> None:
        for r in refs:
            self.cf.CFRelease(r)


def default_look(cid: str) -> str:
    """The Mac app's choice: Spa-Francorchamps renders the LiveSpa set, every other venue the cinema set."""
    return "spa" if cid == "spafrancorchamps" else "cinema"


def survey_dir(cid: str) -> Path | None:
    """Folder holding the film road the app bundles for cinema mode (MiamiReplay.filmSurvey):
    Content/SpaSurvey for Spa, Content/FilmRoads otherwise; None when its three files are missing."""
    stem = cid[0].upper() + cid[1:]
    folder = "SpaSurvey" if cid == "spafrancorchamps" else "FilmRoads"
    files = (f"{cid}-track-manifest.json", f"{stem}Road.bin", f"{stem}Pit.bin")
    for base in (STAGE_CONTENT, PROJECT_CONTENT):
        d = base / folder
        if all((d / f).is_file() for f in files):
            return d
    return None


def resolve_look(cid: str, requested: str | None = None) -> tuple[str, Path | None, str | None]:
    """(look, road folder, warning). Like UnrealRenderer.swift, cinema/spa need the bundled film
    road; when it is missing the default falls back to plain, an explicit request keeps the flag."""
    look = requested or default_look(cid)
    if look not in LOOKS:
        raise ValueError(f"look must be one of {LOOKS}")
    if look == "plain":
        return look, None, None
    folder = survey_dir(cid)
    if folder is None:
        if requested is None:
            return "plain", None, f"no film road for {cid} in the staged game or Content; using --plain like the app"
        return look, None, f"no film road for {cid}; passing {look_args(look)} but placing cameras on the Assets road"
    return look, folder, None


def look_args(look: str) -> list[str]:
    """Launch flags exactly as UnrealRenderer.swift appends them."""
    return {"plain": [], "cinema": ["-StintCinema"], "spa": ["-StintSpa"]}[look]


def quality_flags(photoreal: bool) -> list[str]:
    """Match the Mac app's selected replay tier."""
    return ["-StintPhotoreal" if photoreal else "-noraytracing"]


def cvar_flags(cvars: str | None) -> list[str]:
    return [f"-StintCVars={cvars}"] if cvars else []


def log_values(line: str, prefix: str) -> dict[str, int | float | str]:
    values: dict[str, int | float | str] = {}
    for token in line.removeprefix(prefix).split():
        key, separator, value = token.partition("=")
        if not separator:
            continue
        try:
            values[key] = float(value) if "." in value else int(value)
        except ValueError:
            values[key] = value
    return values


def renderer_diagnostics(log_path: Path) -> dict:
    """Read the quality and GPU timing evidence emitted by -StintLookLog."""
    quality: dict[str, int | float | str] = {}
    effective_quality: dict[str, int | float | str] = {}
    gpu_windows = []
    for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("STINT_LOOK gi "):
            quality = log_values(line, "STINT_LOOK gi ")
        elif line.startswith("STINT_QUALITY "):
            effective_quality = log_values(line, "STINT_QUALITY ")
        elif line.startswith("STINT_GPU "):
            values = log_values(line, "STINT_GPU ")
            if {"p50", "p90", "screenPct"} <= values.keys():
                gpu_windows.append({
                    "p50Ms": float(values["p50"]),
                    "p90Ms": float(values["p90"]),
                    "screenPercentage": float(values["screenPct"]),
                })
    if not quality:
        lumen_mode = "unconfirmed"
    elif quality.get("hardwareLumen") == 1:
        lumen_mode = "hardware"
    elif quality.get("method") == 1:
        lumen_mode = "software"
    elif quality.get("method") == 0:
        lumen_mode = "disabled"
    else:
        lumen_mode = "unconfirmed"
    return {
        "lumenMode": lumen_mode,
        "quality": quality,
        "effectiveQuality": effective_quality,
        "gpuFrameTimeWindows": gpu_windows,
    }


def launch_command(cid: str, look: str, width: int = W, height: int = H) -> list[str]:
    validate_resolution(width, height)
    stem = cid[0].upper() + cid[1:]
    map_path = f"/Game/Maps/L_{stem}GP"
    return [str(STAGE_APP), "-RenderOffscreen", "-Windowed", "-ForceRes", "-NoSplash", "-NoSound",
            "-NoTextureStreaming", "-Unattended", f"-ResX={width}", f"-ResY={height}", "-StintBridge",
            f"-StintMap={map_path}"] + look_args(look)


def road_paths(cid: str, look: str = "plain") -> tuple[Path, Path]:
    """(Road.bin, manifest) used for camera placement: the film road in cinema/spa looks."""
    stem = cid[0].upper() + cid[1:]
    folder = resolve_look(cid, look)[1] if look != "plain" else None
    base = folder if folder is not None else ASSETS / cid
    return base / f"{stem}Road.bin", base / f"{cid}-track-manifest.json"


def load_road(cid: str, look: str = "plain") -> tuple[np.ndarray, np.ndarray]:
    raw = road_paths(cid, look)[0].read_bytes()
    arr = np.frombuffer(raw, dtype="<f4").reshape(-1, 5)
    cx = 0.5 * (arr[:, 0] + arr[:, 2])
    cz = 0.5 * (arr[:, 1] + arr[:, 3])
    cy = arr[:, 4]
    center = np.column_stack([cx, cy, cz])
    fwd = np.roll(center, -1, axis=0) - np.roll(center, 1, axis=0)
    fwd /= np.maximum(1e-6, np.linalg.norm(fwd, axis=1))[:, None]
    return center, fwd


def pack_state(
    buf: mmap.mmap,
    fd: int,
    seq: int,
    eye: tuple[float, float, float],
    target: tuple[float, float, float],
    fov: float,
    shot: int,
    cars: list[tuple[str, tuple[float, float, float], float, float, float, float, float]],
    daylight: bool,
    display_hz: int,
    surface_ids: tuple[int, int, int],
    travel: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0),
    wetness: float = 0.0,
    seconds: float = 0.0,
) -> None:
    pkt = bytearray(4096)
    struct.pack_into("<IIII", pkt, 0, 0x53544E32, seq, len(cars), 1 if daylight else 0)
    struct.pack_into("<fff", pkt, 16, *eye)
    struct.pack_into("<fff", pkt, 28, *target)
    struct.pack_into("<fI", pkt, 40, fov, shot)
    for i, (code, pos, hdg, grade, roll, steer, speed) in enumerate(cars[:24]):
        struct.pack_into("<Iffffffff", pkt, 48 + i * 36, driver_code(code), pos[0], pos[1], pos[2], hdg, grade, roll, steer, speed)
    # SparkCount = 0 at offset 912; shutter TravelX/Y/Z/Pan at offset 3988; DisplayHz at 4004; SurfaceIDs at 4008; Wetness at 4020
    struct.pack_into("<ffffI", pkt, 3988, *travel, display_hz)
    struct.pack_into("<IIIf", pkt, 4008, surface_ids[0], surface_ids[1], surface_ids[2], wetness)
    struct.pack_into("<ffff", pkt, 4024, seconds, min(1.0,wetness*1.6), 0.0, 0.0)
    fcntl.flock(fd, fcntl.LOCK_EX)
    buf[0:4096] = pkt
    fcntl.flock(fd, fcntl.LOCK_UN)


def replay_frames(path: Path) -> bytes:
    """Read a 60 Hz capture generated by MiamiFrame.publish, including camera cuts."""
    data = path.read_bytes()
    if not data or len(data) % 4096:
        raise ValueError("Expected complete 4096-byte Stint replay packets")
    for offset in range(0, len(data), 4096):
        magic, _, cars = struct.unpack_from("<III", data, offset)
        sparks, = struct.unpack_from("<I", data, offset + 912)
        if magic != 0x53544E32 or cars > 24 or sparks > 96:
            raise ValueError(f"Invalid replay packet at frame {offset // 4096}")
    return data


def benchmark_circuit(cid: str, out_dir: Path, duration_s: float = 6.0, use_iosurface: bool = True,
                      display_hz: int = 120, wetness: float = 0.0, start_fraction: float | None = None,
                      capture: bytes | None = None, look: str | None = None, photoreal: bool = False,
                      width: int = W, height: int = H, cvars: str | None = None) -> dict:
    width, height = validate_resolution(width, height)
    mapping_bytes = video_bytes(width, height)
    runtime_flags = quality_flags(photoreal) + cvar_flags(cvars)
    if capture is not None:
        display_hz = 60
        duration_s = len(capture) / (4096 * display_hz)
    stem = cid[0].upper() + cid[1:]
    map_path = f"/Game/Maps/L_{stem}GP"
    look, _, warning = resolve_look(cid, look)
    if warning:
        print(f"[Bench:{cid}] {warning}")
    center, fwd = load_road(cid, look)
    n = len(center)
    manifest = json.loads(road_paths(cid, look)[1].read_text())
    is_night = bool((manifest.get("lighting") or {}).get("night", False))
    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = out_dir / f"{cid}_renderer.log"

    ios = IOSurfaceHelper(width, height) if use_iosurface else None
    surf_refs, surf_ids = ios.create_ring(3) if ios else ([], [0, 0, 0])

    with tempfile.TemporaryDirectory(prefix=f"stint-bench-{cid}-") as td:
        s_path = Path(td) / "state"
        v_path = Path(td) / "video"
        s_fd = os.open(s_path, os.O_RDWR | os.O_CREAT, 0o600)
        v_fd = os.open(v_path, os.O_RDWR | os.O_CREAT, 0o600)
        os.ftruncate(s_fd, 4096)
        os.ftruncate(v_fd, mapping_bytes)
        s_mm = mmap.mmap(s_fd, 4096)
        v_mm = mmap.mmap(v_fd, mapping_bytes)

        env = os.environ.copy()
        env["STINT_UE5_MAP"] = map_path
        with open(s_path, "r+b") as f_in, open(v_path, "r+b") as f_out, open(log_path, "wb") as log:
            proc = subprocess.Popen(
                launch_command(cid, look, width, height) + runtime_flags + ["-StintLookLog"],
                stdin=f_in,
                stdout=f_out,
                stderr=log,
                env=env,
            )
            try:
                def build_cars(station_f: float, speed_mps: float = 62.0):
                    cars_out = []
                    for k, code in enumerate(DRIVERS):
                        sf = (station_f - k * 4.5) % n
                        i0 = int(sf)
                        i1 = (i0 + 1) % n
                        fr = sf - i0
                        p = center[i0] * (1 - fr) + center[i1] * fr
                        f = fwd[i0] * (1 - fr) + fwd[i1] * fr
                        f /= max(1e-6, float(np.linalg.norm(f)))
                        hdg = math.atan2(float(f[0]), float(-f[2]))
                        grade = math.asin(max(-0.5, min(0.5, float(f[1]))))
                        roll = float((station_f * 2.0) / 0.359)
                        cars_out.append((code, (float(p[0]), float(p[1]) + 0.02, float(p[2])), hdg, grade, roll, 0.0, speed_mps))
                    return cars_out

                # Wait for first rendered frame
                seq = 1
                start_station = 20.0 if start_fraction is None else n * start_fraction
                cars0 = build_cars(start_station)
                p0 = np.array(cars0[0][1])
                f0 = fwd[int(start_station) % n]
                eye0 = tuple((p0 - f0 * 7.8 + np.array([0, 2.6, 0])).tolist())
                tgt0 = tuple((p0 + f0 * 5.5).tolist())
                shot0 = driver_code("VER")

                t_start = time.perf_counter()
                last_pres = 0
                zero_copy_seen = False
                while time.perf_counter() - t_start < 45.0:
                    if proc.poll() is not None:
                        raise RuntimeError(f"Renderer exited with code {proc.returncode} while loading {cid}")
                    pack_state(s_mm, s_fd, seq, eye0, tgt0, 62.0, shot0, cars0, not is_night, display_hz, tuple(surf_ids), wetness=wetness)
                    seq += 1
                    fcntl.flock(v_fd, fcntl.LOCK_SH)
                    magic, pres, slot_or_w, id_or_h = struct.unpack_from("<IIII", v_mm, 0)
                    fcntl.flock(v_fd, fcntl.LOCK_UN)
                    if magic in (0x53545631, 0x53545632) and pres > 0:
                        last_pres = pres
                        zero_copy_seen = (magic == 0x53545632)
                        break
                    time.sleep(0.015)
                if last_pres == 0:
                    raise RuntimeError(f"Timeout waiting for first UE5 frame on {cid}")

                # Hold the first replay pose during warmup. Screen checks below
                # always use fixed synthetic positions for cross-build comparisons.
                t_warm = time.perf_counter()
                # Poll delivery independently of the physical speed. A slower
                # polling loop must not change the distance travelled.
                station_m = float(np.linalg.norm(np.roll(center,-1,axis=0)-center,axis=1).mean())
                frame_times: list[float] = []
                last_t = time.perf_counter()
                measuring = False
                t_meas_start = 0.0
                last_packet = -1
                while True:
                    now = time.perf_counter()
                    if proc.poll() is not None:
                        raise RuntimeError(f"Renderer exited with code {proc.returncode} during {cid} at {now-t_warm:.2f}s")
                    if not measuring and now - t_warm >= 1.5:
                        measuring = True
                        t_meas_start = now
                        last_t = now
                        frame_times.clear()
                        last_packet = -1
                    if measuring and now - t_meas_start >= duration_s:
                        break
                    clock_start = t_meas_start if capture is not None and measuring else t_warm
                    tick = math.floor((now - clock_start) * display_hz)
                    if tick != last_packet:
                        last_packet = tick
                        if capture is not None:
                            i = min(tick, len(capture) // 4096 - 1) if measuring else 0
                            packet = bytearray(capture[i * 4096:(i + 1) * 4096])
                            # Surface identifiers belong to this process only.
                            struct.pack_into("<I", packet, 4, seq)
                            struct.pack_into("<4I", packet, 4004, display_hz, *surf_ids)
                            fcntl.flock(s_fd, fcntl.LOCK_EX)
                            try:
                                s_mm[:] = packet
                            finally:
                                fcntl.flock(s_fd, fcntl.LOCK_UN)
                        else:
                            seconds = tick / display_hz
                            st = (start_station + seconds*65.0/station_m) % n
                            cars = build_cars(st, speed_mps=65.0)
                            p = np.array(cars[0][1])
                            f = fwd[int(st) % n]
                            eye = tuple((p - f * 7.6 + np.array([0, 2.55, 0])).tolist())
                            tgt = tuple((p + f * 5.6 - np.array([0, 0.3, 0])).tolist())
                            pack_state(s_mm, s_fd, seq, eye, tgt, 64.0, shot0, cars, not is_night, display_hz, tuple(surf_ids), travel=(0.0, 0.0, 48.0, 0.0), wetness=wetness, seconds=seconds)
                        seq += 1
                    fcntl.flock(v_fd, fcntl.LOCK_SH)
                    magic, pres, slot_or_w, _ = struct.unpack_from("<IIII", v_mm, 0)
                    fcntl.flock(v_fd, fcntl.LOCK_UN)
                    if magic in (0x53545631, 0x53545632) and pres != last_pres:
                        if measuring:
                            frame_times.append((now - last_t) * 1000.0)
                            last_t = now
                        last_pres = pres
                        if magic == 0x53545632:
                            zero_copy_seen = True
                    time.sleep(0.002)

                # Capture representative high-res screenshots for visual inspection!
                shots = _signature_shots(cid, center, fwd, n)
                captured = []
                for sname, s_station, mode_id, custom_eye, custom_tgt, sfov in shots:
                    cars = build_cars(s_station, speed_mps=58.0)
                    p = np.array(cars[0][1])
                    f = fwd[int(s_station) % n]
                    if custom_eye is not None:
                        eye, tgt = custom_eye, custom_tgt
                    elif mode_id == 1:  # Onboard T-Cam
                        eye = tuple((p + f * 0.12 + np.array([0, 1.17, 0])).tolist())
                        tgt = tuple((p + f * 12.0 - np.array([0, 0.07, 0])).tolist())
                    else:  # Chase
                        eye = tuple((p - f * 7.4 + np.array([0, 2.45, 0])).tolist())
                        tgt = tuple((p + f * 5.6 - np.array([0, 0.25, 0])).tolist())
                    shot_w = (mode_id << 24) | driver_code("VER")
                    # Wait 14 rendered frames after switching camera so TSR, exposure, and IOSurface ring flush completely
                    start_p = last_pres
                    deadline = time.perf_counter() + 15
                    while last_pres - start_p < 14:
                        if proc.poll() is not None:
                            raise RuntimeError(f"Renderer exited with code {proc.returncode} during {cid} {sname}")
                        if time.perf_counter() > deadline:
                            raise RuntimeError(f"Frame delivery stalled during {cid} {sname}")
                        pack_state(s_mm, s_fd, seq, eye, tgt, sfov, shot_w, cars, not is_night, display_hz, tuple(surf_ids), travel=(0.0, 0.0, 38.0 if mode_id == 0 else 0.0, 0.0), wetness=wetness, seconds=2.0)
                        seq += 1
                        fcntl.flock(v_fd, fcntl.LOCK_SH)
                        magic, pres, slot_or_w, _ = struct.unpack_from("<IIII", v_mm, 0)
                        fcntl.flock(v_fd, fcntl.LOCK_UN)
                        if pres != last_pres:
                            last_pres = pres
                        time.sleep(0.01)
                    # Grab pixels from zero-copy IOSurface or mmap
                    fcntl.flock(v_fd, fcntl.LOCK_SH)
                    magic, pres, slot_or_w, _ = struct.unpack_from("<IIII", v_mm, 0)
                    if magic == 0x53545632 and ios is not None:
                        rgb = ios.read_rgb(surf_refs[slot_or_w % 3])
                    else:
                        raw_px = np.frombuffer(v_mm[16 : 16 + width * height * 4], dtype=np.uint8).reshape(height, width, 4)
                        rgb = raw_px[:, :, [2, 1, 0]].copy()
                    fcntl.flock(v_fd, fcntl.LOCK_UN)
                    img_path = out_dir / f"{cid}_{sname}.jpg"
                    Image.fromarray(rgb, mode="RGB").save(img_path, quality=92)
                    captured.append(str(img_path))

                # Measure RSS memory of StintUE5 process
                rss_mb = 0.0
                try:
                    ps_out = subprocess.check_output(["ps", "-o", "rss=", "-p", str(proc.pid)], text=True).strip()
                    rss_mb = int(ps_out) / 1024.0
                except Exception:
                    pass
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
        s_mm.close(); v_mm.close(); os.close(s_fd); os.close(v_fd)
    if ios and surf_refs:
        ios.release(surf_refs)

    ft = np.asarray(frame_times, dtype=np.float64)
    fps = float(len(ft) / duration_s) if len(ft) else 0.0
    diagnostics = renderer_diagnostics(log_path)
    res = {
        "circuitID": cid,
        "look": look,
        "launchFlags": look_args(look) + runtime_flags,
        "resolution": [width, height],
        "rendererLog": str(log_path),
        "lumenMode": diagnostics["lumenMode"],
        "renderQuality": diagnostics["quality"],
        "effectiveQuality": diagnostics["effectiveQuality"],
        "gpuFrameTimeWindows": diagnostics["gpuFrameTimeWindows"],
        "motion": "replay" if capture is not None else "synthetic",
        "targetHz": display_hz,
        "durationSeconds": duration_s,
        "wetness": wetness if capture is None else None,
        "startFraction": start_fraction,
        "zeroCopyIOSurface": zero_copy_seen,
        "deliveredFrames": int(len(ft)),
        "deliveredFPS": round(fps, 1),
        "p50Ms": round(float(np.percentile(ft, 50)), 2) if len(ft) else 0.0,
        "p95Ms": round(float(np.percentile(ft, 95)), 2) if len(ft) else 0.0,
        "p99Ms": round(float(np.percentile(ft, 99)), 2) if len(ft) else 0.0,
        "rssMB": round(rss_mb, 1),
        "screenshots": captured,
    }
    print(
        f"[Bench:{cid}] {'IOSurface(STV2)' if zero_copy_seen else 'mmap(STV1)'} | "
        f"{res['deliveredFPS']} FPS | p50={res['p50Ms']}ms p95={res['p95Ms']}ms p99={res['p99Ms']}ms | RSS={res['rssMB']} MB | "
        f"Lumen={res['lumenMode']}"
    )
    return res


def _signature_shots(cid: str, center: np.ndarray, fwd: np.ndarray, n: int):
    """Return list of (name, station, cameraMode, customEye, customTarget, fov)."""
    shots = [
        ("chase", n * 0.06, 0, None, None, 63.0),
        ("onboard", n * 0.28, 1, None, None, 88.0),
    ]
    if cid == "monaco":
        # Nouvelle Chicane harbor-side overview showing OPEN Av. JFK escape road + 2026 T10 wing + Tunnel exit!
        shots.append(("nouvelle_chicane", n * 0.370, 2, (348.0, 22.0, -172.0), (316.0, 3.8, -244.0), 48.0))
        shots.append(("port_hercule", n * 0.72, 2, (345.0, 44.0, 95.0), (215.0, 3.5, -35.0), 50.0))
        shots.append(("tunnel_exit", n * 0.347, 0, None, None, 64.0))
    elif cid == "miami":
        # Hard Rock Stadium + spires + elevated Turnpike + temporary marina
        shots.append(("hard_rock_stadium", n * 0.14, 2, (-380.0, 88.0, -140.0), (-145.0, 26.0, 130.0), 46.0))
        shots.append(("marina_infield", n * 0.34, 2, (340.0, 38.0, -140.0), (260.0, 3.0, -40.0), 48.0))
    else:
        c_mid = center.mean(axis=0)
        shots.append(("overview", n * 0.50, 2, (float(c_mid[0]) + 180.0, float(c_mid[1]) + 115.0, float(c_mid[2]) - 140.0), (float(c_mid[0]), float(c_mid[1]) + 2.0, float(c_mid[2])), 46.0))
    if cid == "spafrancorchamps":
        # Road/terrain clipping on the climb and forest alpha at Kemmel.
        shots.extend([
            ("eau_rouge", n * .133, 0, None, None, 64.0),
            ("kemmel", n * .263, 0, None, None, 64.0),
        ])
    return shots


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("circuits", nargs="*", default=["monaco", "miami"])
    parser.add_argument("--out", default=str(ROOT / "build/benchmarks/v2"))
    parser.add_argument("--duration", type=float, default=6.0)
    parser.add_argument("--resolution", type=parse_resolution, default=(W, H), metavar="WIDTHxHEIGHT",
                        help="Output resolution, 16:9 from 16x9 through 7680x4320 (default: 1600x900)")
    parser.add_argument("--wetness", type=float, default=0.0, help="Dry (0) through heavy rain (1)")
    parser.add_argument("--start-fraction", type=float, help="Start the moving test at this fraction of a lap")
    parser.add_argument("--replay-frames", type=Path, help="Use a 60 Hz Stint packet file for the timed run, with its original duration and weather")
    looks = parser.add_mutually_exclusive_group()
    looks.add_argument("--cinema", dest="look", action="store_const", const="cinema",
                       help="Launch with -StintCinema and the FilmRoads road (default for every circuit except Spa)")
    looks.add_argument("--spa", dest="look", action="store_const", const="spa",
                       help="Launch with -StintSpa and the SpaSurvey road (default for spafrancorchamps)")
    looks.add_argument("--plain", dest="look", action="store_const", const="plain",
                       help="Old behaviour: no cinema flag, Assets road")
    parser.add_argument("--photoreal", action="store_true", help="Measure full-resolution replays with hardware Lumen where available")
    parser.add_argument("--cvars", metavar="NAME=VALUE,...",
                        help="Comma-separated Unreal overrides passed as -StintCVars for controlled A/B tests")
    args = parser.parse_args()
    capture = None
    if args.replay_frames:
        if len(args.circuits) != 1 or args.start_fraction is not None or args.wetness:
            parser.error("Specify one circuit for the capture and omit the start fraction and wetness")
        try:
            capture = replay_frames(args.replay_frames)
        except (OSError, ValueError) as exc:
            parser.error(str(exc))
    if args.start_fraction is not None and not 0 <= args.start_fraction < 1:
        parser.error("--start-fraction must be in [0, 1)")
    if not 0 <= args.wetness <= 1:
        parser.error("--wetness must be between 0 and 1")

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    results = [benchmark_circuit(cid, out_dir, duration_s=args.duration, wetness=args.wetness,
                                 start_fraction=args.start_fraction, capture=capture, look=args.look, photoreal=args.photoreal,
                                 width=args.resolution[0], height=args.resolution[1], cvars=args.cvars) for cid in args.circuits]
    (out_dir / "results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
