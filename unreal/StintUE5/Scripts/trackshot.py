# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "pillow>=11"]
# ///
"""Capture stills from the staged Unreal game at chosen lap positions.

Only one renderer runs at a time: the script holds an exclusive lock on
build/.ue-render.lock while the game is open, so parallel callers queue.

Like the Mac app (UnrealRenderer.swift), the game is launched in cinema mode by default:
-StintCinema with the Content/FilmRoads road for every circuit except Spa-Francorchamps, which
gets -StintSpa and the Content/SpaSurvey road. --plain restores the old behaviour (base venue,
unreal/Assets road). Cameras are placed on the same road the game uses.

Examples (from the repository root):
    uv run unreal/StintUE5/Scripts/trackshot.py monaco --out build/shots/monaco \\
        --s 0 --s 1200:onboard --s 1250:aerial --s 2100:left
    uv run unreal/StintUE5/Scripts/trackshot.py monaco --out build/shots/monaco \\
        --at 0.30 --at 0.35:onboard
    uv run unreal/StintUE5/Scripts/trackshot.py monaco --out build/shots/monaco \\
        --eye 350,40,-170 --target 316,4,-244 --fov 48
    uv run unreal/StintUE5/Scripts/trackshot.py monza --dry-run --s 500

Positions:
    --s METRES[:MODE]   metres along the lap from the control line, in race direction. When the
                        manifest's startLine says the road is already rolled (station 0 = control
                        line) this is plain arc length; otherwise the startLine (or the override
                        start_line.ll) is projected onto the road and used as the origin. Arc
                        length is scaled to the manifest lapLengthMeters, so numeric anchors in
                        circuits/<cid>.json land on the same spot.
    --at FRACTION[:MODE] legacy lap fraction from station 0.
    Positions interpolate between the 2 m stations.

Modes: chase (default), onboard, aerial (60 m above, looking ahead), left/right
(trackside, 14 m off the centreline at 3 m height, looking at the car), high
(chase at 12 m), behind (looking back from the car).
"""
from __future__ import annotations

import argparse
import fcntl
import importlib.util
import json
import mmap
import os
import shlex
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("benchmark_renderer", HERE / "benchmark_renderer.py")
br = importlib.util.module_from_spec(spec)
spec.loader.exec_module(br)  # type: ignore[union-attr]

ROOT = br.ROOT
W, H = br.W, br.H
LOCK = ROOT / "build/.ue-render.lock"
UP = np.array([0.0, 1.0, 0.0])
MODES = ("chase", "onboard", "aerial", "left", "right", "high", "behind")


def camera(mode: str, p: np.ndarray, f: np.ndarray) -> tuple[tuple, tuple, float, int]:
    right = np.cross(f, UP)
    right /= max(1e-6, float(np.linalg.norm(right)))
    if mode == "onboard":
        # T-cam like the app: forward 0.27 m / chassis-up 1.13 m (chassis up = world up tilted with the grade;
        # Unreal mounts the bank, so no roll here), fov 82
        cu = UP - f * float(np.dot(f, UP))
        cu /= max(1e-6, float(np.linalg.norm(cu)))
        return tuple(p + f * 0.27 + cu * 1.13), tuple(p + f * 12.0 - cu * 0.07), 82.0, 1
    if mode == "aerial":
        return tuple(p - f * 40.0 + UP * 60.0), tuple(p + f * 60.0), 55.0, 3
    if mode in ("left", "right"):
        s = -1.0 if mode == "left" else 1.0
        return tuple(p + right * (14.0 * s) + f * 18.0 + UP * 3.0), tuple(p + UP * 0.6), 50.0, 2
    if mode == "high":
        return tuple(p - f * 14.0 + UP * 12.0), tuple(p + f * 20.0), 60.0, 0
    if mode == "behind":
        return tuple(p + f * 1.0 + UP * 1.6), tuple(p - f * 30.0 + UP * 0.5), 80.0, 1
    return tuple(p - f * 7.4 + UP * 2.45), tuple(p + f * 5.6 - UP * 0.25), 63.0, 0


class Lap:
    """Arc-length parametrisation of the road the game uses."""

    def __init__(self, center: np.ndarray, fwd: np.ndarray, manifest: dict, cid: str):
        self.center, self.fwd = center, fwd
        self.n = len(center)
        seg = np.linalg.norm(np.roll(center[:, [0, 2]], -1, axis=0) - center[:, [0, 2]], axis=1)
        s = np.concatenate([[0.0], np.cumsum(seg[:-1])])
        lap = float(seg.sum())
        target = manifest.get("lapLengthMeters")
        if target and lap > 0:
            s *= float(target) / lap
            lap = float(target)
        self.s, self.lap = s, lap
        self.origin_m, self.origin_note = self._origin(manifest, cid)

    def at_station(self, st: float) -> tuple[np.ndarray, np.ndarray]:
        st = st % self.n
        i0 = int(np.floor(st))
        i1 = (i0 + 1) % self.n
        fr = st - i0
        p = self.center[i0] * (1 - fr) + self.center[i1] * fr
        f = self.fwd[i0] * (1 - fr) + self.fwd[i1] * fr
        return p, f / max(1e-6, float(np.linalg.norm(f)))

    def station_of_s(self, metres: float) -> float:
        """Fractional station at `metres` from station 0 (wraps)."""
        m = metres % self.lap
        i = int(np.searchsorted(self.s, m, side="right") - 1)
        i = max(0, min(i, self.n - 1))
        s1 = self.s[i + 1] if i + 1 < self.n else self.lap
        return i + (m - self.s[i]) / max(1e-9, s1 - self.s[i])

    def s_of_xz(self, x: float, z: float) -> float:
        """Arc length of the closest point on the closed centreline polyline."""
        a = self.center[:, [0, 2]]
        b = np.roll(a, -1, axis=0)
        ab = b - a
        t = np.clip(((np.array([x, z]) - a) * ab).sum(1) / np.maximum((ab * ab).sum(1), 1e-9), 0, 1)
        d = np.linalg.norm(a + ab * t[:, None] - np.array([x, z]), axis=1)
        i = int(np.argmin(d))
        s1 = self.s[i + 1] if i + 1 < self.n else self.lap
        return float(self.s[i] + t[i] * (s1 - self.s[i]))

    def _origin(self, manifest: dict, cid: str) -> tuple[float, str]:
        sl = manifest.get("startLine") if isinstance(manifest.get("startLine"), dict) else None
        origin = manifest.get("origin") or {}
        lonlat = None
        if sl and sl.get("lon") is not None and sl.get("lat") is not None:
            lonlat = (float(sl["lon"]), float(sl["lat"]))
            if "shiftM" in sl:
                # W1-TRACK rolled every per-station array: station 0 is the control line.
                return 0.0, "manifest.startLine (rolled)"
        if lonlat is None:
            try:
                sys.path.insert(0, str(ROOT / "unreal/Tools"))
                from circuit_builder import overrides  # noqa: PLC0415
                ll = overrides.get(overrides.load(cid), "start_line.ll")
                if ll:
                    lonlat = (float(ll[0]), float(ll[1]))
            except Exception:  # noqa: BLE001 - optional
                lonlat = None
        if lonlat is None or not origin:
            return 0.0, "station 0 (no startLine)"
        x = (lonlat[0] - origin["longitude"]) * origin["lonMetersPerDeg"]
        z = -(lonlat[1] - origin["latitude"]) * origin["latMetersPerDeg"]
        s0 = self.s_of_xz(x, z)
        if min(s0, self.lap - s0) < 1.0:
            return 0.0, "startLine at station 0"
        return s0, f"startLine projected at {s0:.1f} m of the un-rolled road"


def parse_pos(spec_s: str, kind: str) -> tuple[float, str]:
    val, _, mode = spec_s.partition(":")
    mode = mode or "chase"
    if mode not in MODES:
        raise ValueError(f"unknown mode '{mode}' (one of {', '.join(MODES)})")
    return float(val), mode


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("circuit")
    ap.add_argument("--out", help="Output folder (required unless --dry-run)")
    ap.add_argument("--s", dest="s_pos", action="append", default=[], metavar="METRES[:MODE]",
                    help="Metres from the control line (manifest startLine), e.g. 1200:onboard")
    ap.add_argument("--at", action="append", default=[], metavar="FRACTION[:MODE]",
                    help="Legacy: fraction of the lap from station 0, e.g. 0.35:onboard")
    ap.add_argument("--eye", action="append", default=[], help="Custom camera x,y,z in venue metres (+X east, +Y up, +Z south)")
    ap.add_argument("--target", action="append", default=[], help="Custom look-at x,y,z, one per --eye")
    ap.add_argument("--fov", type=float, default=55.0)
    ap.add_argument("--wetness", type=float, default=0.0)
    ap.add_argument("--no-cars", action="store_true", help="Hide the synthetic cars")
    ap.add_argument("--settle", type=int, default=64, metavar="N",
                    help="Rendered frames to wait after each camera move before capturing (default 64: TSR, exposure, Lumen settle)")
    looks = ap.add_mutually_exclusive_group()
    looks.add_argument("--cinema", dest="look", action="store_const", const="cinema",
                       help="Launch with -StintCinema and the FilmRoads road (default for every circuit except spafrancorchamps)")
    looks.add_argument("--spa", dest="look", action="store_const", const="spa",
                       help="Launch with -StintSpa and the SpaSurvey road (default for spafrancorchamps)")
    looks.add_argument("--plain", dest="look", action="store_const", const="plain",
                       help="Old behaviour: no cinema flag, base venue road from unreal/Assets")
    ap.add_argument("--photoreal", action="store_true", help="Native resolution and hardware Lumen on supported GPUs")
    ap.add_argument("--compare", action="store_true", help="Pair full resolution Lumen and path-traced stills at the same lens and sun angle")
    ap.add_argument("--path-trace", type=int, metavar="SPP",
                    help="Capture a still with the UE path tracer at 1 to 4096 samples per pixel")
    ap.add_argument("--sun-pitch", type=float, help="Directional light pitch in UE degrees")
    ap.add_argument("--sun-yaw", type=float, help="Directional light yaw in UE degrees")
    ap.add_argument("--dry-run", action="store_true", help="Print the launch command and shot plan; render nothing")
    args = ap.parse_args()
    if args.path_trace is not None and not 1 <= args.path_trace <= 4096:
        ap.error("--path-trace needs a sample count between 1 and 4096")
    if len(args.eye) != len(args.target):
        ap.error("Give one --target per --eye")
    if not args.out and not args.dry_run:
        ap.error("--out is required (or use --dry-run)")
    if args.settle < 1:
        ap.error("--settle must be >= 1")
    if not args.at and not args.eye and not args.s_pos:
        args.at = ["0.06", "0.28:onboard", "0.5:aerial"]

    if not 1 <= args.fov < 180:
        ap.error("--fov must be between 1 and 180 degrees")
    if args.compare:
        out = Path(args.out or ".")
        live = argparse.Namespace(**vars(args))
        live.out = str(out / "lumen")
        live.photoreal = True
        live.path_trace = 0
        args.out = str(out / "path")
        args.path_trace = args.path_trace or 64
        render(live, ap)
    args.path_trace = args.path_trace or 0
    if args.path_trace:
        args.photoreal = True
        args.settle = max(args.settle, args.path_trace + 10)
    render(args, ap)
    if args.compare and not args.dry_run:
        write_pairs(out)


def write_pairs(out: Path) -> None:
    from PIL import Image, ImageDraw

    def capture(folder):
        return json.loads((out/folder/"shots_meta.json").read_text())

    live_capture, reference_capture = capture("lumen"), capture("path")
    for key in ("circuit", "look", "renderer", "road", "origin", "photoreal",
                "sunPitch", "sunYaw", "wetness", "resolution"):
        if live_capture.get(key) != reference_capture.get(key):
            raise ValueError(f"{key} changed between captures")
    live_flags = [flag for flag in live_capture["flags"] if not flag.startswith("-StintPathSamples=")]
    reference_flags = [flag for flag in reference_capture["flags"] if not flag.startswith("-StintPathSamples=")]
    if live_flags != reference_flags:
        raise ValueError("Renderer or exposure flags changed between captures")
    if live_capture["pathSamples"] != 0 or reference_capture["pathSamples"] < 1:
        raise ValueError("Comparison requires Lumen and path-traced captures")

    for live, reference in zip(live_capture["shots"], reference_capture["shots"], strict=True):
        if any(live[k] != reference[k] for k in ("eye", "target", "fov", "station", "camera")):
            raise ValueError("Camera changed between captures")
        with Image.open(live["file"]) as a, Image.open(reference["file"]) as b:
            if a.size != b.size:
                raise ValueError(f"Image resolution changed between captures: {a.size} vs {b.size}")
            if list(a.size) != live_capture["resolution"]:
                raise ValueError(f"Image resolution {a.size} does not match capture metadata {live_capture['resolution']}")
            pair = Image.new("RGB", (a.width+b.width, a.height+28), "#111820")
            pair.paste(a, (0, 28))
            pair.paste(b, (a.width, 28))
            draw = ImageDraw.Draw(pair)
            draw.text((8, 6), "Lumen", fill="white", font_size=15)
            draw.text((a.width+8, 6), "Path tracer", fill="white", font_size=15)
            pair.save(out/Path(live["file"]).name, quality=95)


def path_trace_confirmed(log: bytes, samples: int) -> bool:
    confirmation = f"STINT_PATH enabled spp={samples}".encode()
    return any(line.strip() == confirmation for line in log.splitlines())


def render(args, ap):
    cid = args.circuit
    look, folder, warning = br.resolve_look(cid, args.look)
    if warning:
        print(f"[trackshot] {warning}", flush=True)
    road_path, manifest_path = br.road_paths(cid, look)
    center, fwd = br.load_road(cid, look)
    manifest = json.loads(manifest_path.read_text())
    lap = Lap(center, fwd, manifest, cid)
    n = lap.n
    night = bool((manifest.get("lighting") or {}).get("night", False))
    stem = cid[0].upper() + cid[1:]
    map_path = f"/Game/Maps/L_{stem}GP"
    command = br.launch_command(cid, look)
    command.extend(br.quality_flags(args.photoreal))
    command.append("-StintLookLog")
    if args.path_trace:
        command.append(f"-StintPathSamples={args.path_trace}")
    if args.sun_pitch is not None:
        command.append(f"-StintSunPitch={args.sun_pitch}")
    if args.sun_yaw is not None:
        command.append(f"-StintSunYaw={args.sun_yaw}")
    if sys.platform == "darwin":
        # Long sequences render offscreen with no window or audio. Keep macOS
        # from throttling the capture process partway through a lap.
        command.extend(["-NSAppSleepDisabled", "YES"])

    def cars_at(station: float):
        if args.no_cars:
            return []
        rows = []
        for k, code in enumerate(br.DRIVERS):
            p, f = lap.at_station(station - k * 4.5)
            hdg = float(np.arctan2(f[0], -f[2]))
            grade = float(np.arcsin(np.clip(f[1], -0.5, 0.5)))
            rows.append((code, (float(p[0]), float(p[1]) + 0.02, float(p[2])), hdg, grade, station * 5.57, 0.0, 55.0))
        return rows

    plan = []
    try:
        for spec_s in args.s_pos:
            metres, mode = parse_pos(spec_s, "s")
            st = lap.station_of_s(lap.origin_m + metres)
            p, f = lap.at_station(st)
            eye, tgt, fov, cam = camera(mode, p, f)
            plan.append((f"{cid}_s{metres % lap.lap:06.0f}_{mode}", st, eye, tgt, fov, cam, {"s_m": metres}))
        for spec_s in args.at:
            frac, mode = parse_pos(spec_s, "at")
            frac %= 1.0
            st = frac * n
            p, f = lap.at_station(st)
            eye, tgt, fov, cam = camera(mode, p, f)
            plan.append((f"{cid}_{frac:.3f}_{mode}", st, eye, tgt, fov, cam, {"fraction": frac}))
    except ValueError as exc:
        ap.error(str(exc))
    for k, (e, t) in enumerate(zip(args.eye, args.target)):
        eye = tuple(float(v) for v in e.split(","))
        tgt = tuple(float(v) for v in t.split(","))
        d = np.linalg.norm(center[:, [0, 2]] - np.array([tgt[0], tgt[2]]), axis=1)
        plan.append((f"{cid}_custom{k}", float(np.argmin(d)), eye, tgt, args.fov, 2, {}))

    print(f"[trackshot] look={look} road={road_path} origin={lap.origin_note} lap={lap.lap:.1f} m stations={n}", flush=True)
    print("[trackshot] command: " + shlex.join(command), flush=True)
    if args.dry_run:
        for name, st, eye, tgt, fov, cam, meta in plan:
            print(f"[trackshot] plan {name}: station {st:.2f} eye {tuple(round(float(v), 2) for v in eye)} "
                  f"target {tuple(round(float(v), 2) for v in tgt)} fov {fov} cam {cam}", flush=True)
        return
    if not br.STAGE_APP.is_file():
        sys.exit(f"[trackshot] staged game not found: {br.STAGE_APP}")

    from PIL import Image  # noqa: PLC0415 - not needed for --dry-run

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    LOCK.parent.mkdir(parents=True, exist_ok=True)
    lock_fd = os.open(LOCK, os.O_RDWR | os.O_CREAT, 0o644)
    print(f"[trackshot] waiting for renderer lock {LOCK}", flush=True)
    fcntl.flock(lock_fd, fcntl.LOCK_EX)
    print(f"[trackshot] rendering {len(plan)} shots of {cid}", flush=True)
    ios = br.IOSurfaceHelper()
    refs, ids = ios.create_ring(3)
    saved = []
    meta_out = []
    try:
        with tempfile.TemporaryDirectory(prefix=f"stint-shot-{cid}-") as td:
            s_path, v_path = Path(td) / "state", Path(td) / "video"
            s_fd = os.open(s_path, os.O_RDWR | os.O_CREAT, 0o600)
            v_fd = os.open(v_path, os.O_RDWR | os.O_CREAT, 0o600)
            os.ftruncate(s_fd, 4096); os.ftruncate(v_fd, br.VIDEO_BYTES)
            s_mm = mmap.mmap(s_fd, 4096); v_mm = mmap.mmap(v_fd, br.VIDEO_BYTES)
            env = os.environ.copy(); env["STINT_UE5_MAP"] = map_path
            with (open(s_path, "r+b") as f_in, open(v_path, "r+b") as f_out,
                  open(out/"renderer.log", "wb") as log):
                proc = subprocess.Popen(command, stdin=f_in, stdout=f_out, stderr=log, env=env)
                seq = 1
                last = 0

                def present() -> tuple[int, int, int]:
                    fcntl.flock(v_fd, fcntl.LOCK_SH)
                    magic, pres, slot, _ = struct.unpack_from("<IIII", v_mm, 0)
                    fcntl.flock(v_fd, fcntl.LOCK_UN)
                    return magic, pres, slot

                try:
                    for name, st, eye, tgt, fov, cam, meta in plan:
                        cars = cars_at(st)
                        shot = (cam << 24) | br.driver_code("VER")
                        need = args.settle
                        # First shot: map load + settle; later shots: settle at >= ~10 fps.
                        deadline = time.perf_counter() + (120 + need / 10 if last == 0 else max(20.0, need / 10))
                        if args.path_trace:
                            deadline += 3.0 * need
                        start = last
                        while True:
                            if proc.poll() is not None:
                                raise RuntimeError(f"Renderer exited ({proc.returncode}) during {name}. See {out / 'renderer.log'}")
                            if time.perf_counter() > deadline:
                                raise RuntimeError(f"Frame delivery stalled during {name}")
                            br.pack_state(s_mm, s_fd, seq, eye, tgt, fov, shot, cars, not night, 60, tuple(ids),
                                          wetness=args.wetness, seconds=2.0)
                            seq += 1
                            magic, pres, _ = present()
                            if magic in (0x53545631, 0x53545632) and pres != last:
                                if start == 0 and last == 0:
                                    start = pres
                                last = pres
                            if last and last - start >= need:
                                break
                            time.sleep(0.01)
                        magic, pres, slot = present()
                        fcntl.flock(v_fd, fcntl.LOCK_SH)
                        if magic == 0x53545632:
                            rgb = ios.read_rgb(refs[slot % 3])
                        else:
                            raw = np.frombuffer(v_mm[16:16 + W * H * 4], dtype=np.uint8).reshape(H, W, 4)
                            rgb = raw[:, :, [2, 1, 0]].copy()
                        fcntl.flock(v_fd, fcntl.LOCK_UN)
                        if args.path_trace and not path_trace_confirmed((out/"renderer.log").read_bytes(), args.path_trace):
                            raise RuntimeError(f"Path tracing at {args.path_trace} samples/pixel was not confirmed by the renderer")
                        path = out / f"{name}.jpg"
                        Image.fromarray(rgb, mode="RGB").save(path, quality=90)
                        saved.append(str(path))
                        meta_out.append({"file": str(path), "station": round(float(st), 3),
                                         "eye": [float(v) for v in eye], "target": [float(v) for v in tgt],
                                         "fov": fov, "camera": cam, **meta})
                        print(f"[trackshot] {path}", flush=True)
                finally:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
            s_mm.close(); v_mm.close(); os.close(s_fd); os.close(v_fd)
    finally:
        ios.release(refs)
        fcntl.flock(lock_fd, fcntl.LOCK_UN)
        os.close(lock_fd)
    (out / "shots.json").write_text(json.dumps(saved, indent=2))
    (out / "shots_meta.json").write_text(json.dumps({"circuit": cid, "look": look, "renderer": command[0],
                                                      "flags": command[1:], "road": str(road_path), "origin": lap.origin_note,
                                                      "resolution": [W, H], "settle": args.settle, "photoreal": args.photoreal,
                                                      "pathSamples": args.path_trace, "sunPitch": args.sun_pitch,
                                                      "sunYaw": args.sun_yaw, "wetness": args.wetness,
                                                      "shots": meta_out}, indent=2, default=float))


if __name__ == "__main__":
    main()
