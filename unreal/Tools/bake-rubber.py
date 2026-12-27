# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy==2.5.5", "scipy==1.18.1", "pillow>=11"]
# ///
"""Racing-line data textures for M_RacingSurface (one per circuit) + the legacy Miami/Monaco wear bake.

New (W3-MAT): per-circuit lap data packed into a 4096 x 16 RGBA8 PNG, 32768 texels per lap (0.10-0.21 m per
texel along the track for 3.3-7.0 km laps), written to unreal/Assets/_shared/textures/rubber/<Stem>Rubber.png.
import_details.py imports it as /Game/Stint/Effects/<Stem>Rubber (the asset StintLook binds to the "Wear"
parameter), uncompressed, linear, nearest filtering, no mips.

    texel j (0..32767) covers lap fraction [j, j+1) / 32768 of the Road.bin centreline polyline, i.e. the same
    t = V * StationScale the material reads from the road UVs (V = 0.14 * s * lapLength / polylineLength).

    The Road.bin is the one whose mesh the app renders (road_for): Content/SpaSurvey for Spa (-StintSpa),
    Content/FilmRoads/<Stem>Road.bin when the film set exists (-StintCinema, the app default), else the venue
    road in unreal/Assets/<cid>. Film and venue roads start at different stations for several circuits
    (Miami 152 m, Montreal 193 m, Monaco 867 m, Silverstone 2854 m apart at the same lap fraction).
    row = j // 4096 (+8 for set B), col = j % 4096

    set A (rows 0-7):  R racing-line position across the road (0 = left edge, 1 = right edge)
                       G rubber build-up on the line (0..1)
                       B braking-zone intensity (0..1)
                       A road width / 32 m
    set B (rows 8-15): R marbles intensity (0..1, off-line, corner outsides)
                       G outside-of-corner side (0 = toward the left edge, 1 = toward the right edge, 0.5 straight)
                       B traction / exit-wheelspin intensity (0..1)
                       A surface age (1 = aged street asphalt, 0 = permanent circuit asphalt)

The racing line is a bounded minimum-curvature solve inside the Road.bin edges (scipy lsq_linear; 1.3 m car
margin), the load model a quasi-steady-state speed profile (lateral 4.2 g cap, 5 g braking, power-limited
acceleration). Everything is deterministic: no random numbers at all (the old per-texel white noise is gone);
the material adds world-space breakup noise.

    uv run unreal/Tools/bake-rubber.py monza miami     # or --all; --preview writes a PNG of the decoded mask
    uv run unreal/Tools/bake-rubber.py monza --road some/MonzaRoad.bin   # explicit road
    uv run unreal/Tools/bake-rubber.py --legacy miami  # old 256x4096 T_<Stem>Wear.png + <Stem>Rubber.jpg bake
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter1d

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / "unreal/Assets"
CONTENT = ROOT / "unreal/StintUE5/Content"
OUT_DIR = ASSETS / "_shared/textures/rubber"
CIRCUITS = ROOT / "unreal/Tools/circuit_builder/circuits"
TEX_W, TEX_ROWS = 4096, 8
TEXELS = TEX_W * TEX_ROWS
ALL = ("melbourne shanghai suzuka miami montreal monaco barcelona spielberg silverstone spafrancorchamps budapest "
       "zandvoort monza madrid baku sepang singapore austin mexicocity interlagos lasvegas lusail yasmarina").split()
G = 9.81


# ---------------------------------------------------------------------------------------------------------
# Legacy bake (build-stint-miami.sh): unchanged behaviour
# ---------------------------------------------------------------------------------------------------------
def bake(stations, height=4096, width=256):
    rng = np.random.default_rng(305)
    edges = stations[:, :4].reshape(-1, 2, 2)
    path = edges.mean(axis=1)
    across = edges[:, 1] - edges[:, 0]
    size = np.linalg.norm(across, axis=1)
    distance = np.r_[0, np.cumsum(np.linalg.norm(np.diff(np.vstack((path, path[0])), axis=0), axis=1))]
    lap = distance[-1]
    s = (np.arange(height) + .5) * lap / height

    def along(values):
        return np.interp(s, distance, np.r_[values, values[0]])[:, None]

    def blur(values, metres):
        return gaussian_filter1d(values, metres * height / lap, axis=0, mode='wrap')

    def variation(metres, amplitude):
        values = blur(rng.normal(size=(height, 1)), metres)
        return values * (amplitude / values.std())

    chord = .5 * (np.roll(path, 10, 0) + np.roll(path, -10, 0)) - path
    bend = blur(along(np.sum(chord * across, axis=1) / size), 14)
    turn = np.tanh((bend - .89 * blur(bend, 58)) * .92)
    span = along(size)
    line = (span * .5 - 1.8) * turn + variation(74, .34)
    x = span * ((np.arange(width) + .5) / width - .5)
    rubber = np.exp(-.19 * (x - line)**2) * (.36 + .16 * np.abs(turn))
    for _ in range(9):
        dx = x - line - variation(27, .58) - variation(6, .055)
        rubber += .094 * np.exp(-13 * (np.abs(dx) - .8)**2)
    skid = np.zeros_like(x)
    for i in rng.choice(height, 58, p=(turn[:, 0]**2 / np.sum(turn**2))):
        d = (s - s[i] + rng.uniform(17, 65) + lap / 2) % lap - lap / 2
        envelope = np.maximum(0, 1 - (d / rng.uniform(4, 23))**2)[:, None]
        offset = x - line + rng.normal(0, .72) + .012 * d[:, None]
        skid += envelope * np.exp(-52 * (np.abs(offset) - .8)**2) * rng.uniform(.22, .88)
    lanes = np.floor((x + variation(90, .08)) / 3.7 + .5)
    stone = .5 + variation(11, .044) + .047 * np.cos(lanes * 3.1 + variation(145, 1.6))
    stone += rng.normal(0, .067, size=x.shape)
    return np.rint(255 * np.clip(np.stack((rubber, skid, stone), -1), 0, 1)).astype('uint8')


def legacy_main(circuit: str) -> None:
    stem = circuit.capitalize()
    road = np.fromfile(ASSETS / f'{circuit}/{stem}Road.bin', '<f4').reshape(-1, 5)
    target = ROOT / f'build/{circuit}/T_{stem}Wear.png'
    target.parent.mkdir(parents=True, exist_ok=True)
    data = bake(road)
    Image.fromarray(data).save(target)
    wear, skid, stone = data.astype(float).transpose(2, 0, 1) / 255.
    scale = (.88 + .86 * (stone - .5)) * (1 - .46 * np.minimum(1, wear + skid))
    mono = (255 * np.clip(scale, 0, 1)**(1/2.2)).astype('uint8')
    Image.fromarray(mono).save(ASSETS / f'{circuit}/{stem}Rubber.jpg', quality=90)


# ---------------------------------------------------------------------------------------------------------
# Racing line + load model
# ---------------------------------------------------------------------------------------------------------
def _wrap_blur(a: np.ndarray, sigma_samples: float) -> np.ndarray:
    return gaussian_filter1d(a, max(1e-3, sigma_samples), axis=0, mode="wrap")


def _resample_closed(s: np.ndarray, L: float, values: np.ndarray, s_new: np.ndarray) -> np.ndarray:
    ss = np.r_[s, L]
    if values.ndim == 1:
        return np.interp(s_new, ss, np.r_[values, values[0]])
    return np.stack([np.interp(s_new, ss, np.r_[values[:, k], values[0, k]]) for k in range(values.shape[1])], -1)


def min_curvature_line(left: np.ndarray, right: np.ndarray, margin: float = 1.3, smooth_w: float = 0.08) -> np.ndarray:
    """alpha_i in [0, 1] (0 = left edge) minimising sum |p''|^2 with p = L + alpha (R - L), closed loop."""
    from scipy.sparse import coo_matrix, vstack as svstack

    n = len(left)
    e = right - left
    w = np.linalg.norm(e, axis=1)
    i = np.arange(n)
    ip, im = (i + 1) % n, (i - 1) % n
    dl = left[ip] - 2 * left + left[im]
    rows, cols, vals = [], [], []
    for k in range(2):
        r = 2 * i + k
        rows += [r, r, r]
        cols += [ip, i, im]
        vals += [e[ip, k], -2 * e[i, k], e[im, k]]
    A = coo_matrix((np.concatenate(vals), (np.concatenate(rows), np.concatenate(cols))), shape=(2 * n, n))
    b = -dl.reshape(-1)
    # light first-difference regulariser (metres) so the line does not chatter on straights
    Rg = coo_matrix((np.r_[w[i] * smooth_w, -w[ip] * smooth_w], (np.r_[i, i], np.r_[i, ip])), shape=(n, n))
    A2 = svstack([A, Rg]).tocsr()
    b2 = np.r_[b, np.zeros(n)]
    lo = np.clip(margin / np.maximum(w, 1e-3), 0.0, 0.49)
    return _box_qp(A2, b2, lo, 1 - lo)


def _box_qp(A, b, lo: np.ndarray, hi: np.ndarray, iters: int = 60) -> np.ndarray:
    """min |A x - b|^2 subject to lo <= x <= hi: primal active-set on the sparse normal equations (banded, fast)."""
    from scipy.sparse.linalg import spsolve

    H = (A.T @ A).tocsc()
    H = H + 1e-9 * __import__("scipy.sparse", fromlist=["identity"]).identity(H.shape[0], format="csc")
    g = A.T @ b
    n = H.shape[0]
    x = np.clip(spsolve(H, g), lo, hi)
    at_lo = x <= lo
    at_hi = x >= hi
    for _ in range(iters):
        free = ~(at_lo | at_hi)
        xa = np.where(at_lo, lo, np.where(at_hi, hi, 0.0))
        rhs = g - H @ xa
        x = xa.copy()
        if free.any():
            fi = np.flatnonzero(free)
            x[fi] = spsolve(H[fi][:, fi].tocsc(), rhs[fi])
        new_lo = at_lo | (free & (x < lo))
        new_hi = at_hi | (free & (x > hi))
        x = np.clip(x, lo, hi)
        grad = H @ x - g
        new_lo &= ~(at_lo & (grad < -1e-9))     # release bound variables whose gradient points inward
        new_hi &= ~(at_hi & (grad > 1e-9))
        if np.array_equal(new_lo, at_lo) and np.array_equal(new_hi, at_hi):
            break
        at_lo, at_hi = new_lo, new_hi
    return np.clip(x, lo, hi)


def _curvature(p: np.ndarray, ds: float) -> np.ndarray:
    d1 = (np.roll(p, -1, 0) - np.roll(p, 1, 0)) / (2 * ds)
    d2 = (np.roll(p, -1, 0) - 2 * p + np.roll(p, 1, 0)) / ds ** 2
    cr = d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]
    return cr / np.maximum(np.linalg.norm(d1, axis=1) ** 3, 1e-9)


def speed_profile(kappa: np.ndarray, ds: float, a_lat: float = 4.2 * G, a_brk: float = 5.0 * G, vmax: float = 94.0):
    vcorner = np.minimum(vmax, np.sqrt(a_lat / np.maximum(np.abs(kappa), 1e-6)))
    n = len(kappa)
    start = int(np.argmin(vcorner))
    order = (np.arange(n) + start) % n
    vf = vcorner[order].copy()
    for _ in range(2):
        for k in range(1, n):
            v = vf[k - 1]
            acc = max(1.5, 13.0 * (1.0 - (v / vmax) ** 2))   # power/drag limited
            vf[k] = min(vf[k], np.sqrt(v * v + 2 * acc * ds))
        vf[0] = min(vf[0], vf[-1])
    vb = vf.copy()
    for _ in range(2):
        for k in range(n - 2, -1, -1):
            vb[k] = min(vb[k], np.sqrt(vb[k + 1] ** 2 + 2 * a_brk * ds))
        vb[-1] = min(vb[-1], np.sqrt(vb[0] ** 2 + 2 * a_brk * ds))
    v = np.empty(n)
    v[order] = vb
    braking = np.zeros(n)
    braking[order] = np.clip((vf - vb) / 25.0, 0, 1)        # how far below the acceleration envelope
    accel = np.zeros(n)
    decel = (v ** 2 - np.roll(v, -1) ** 2) / (2 * ds)
    accel = np.clip(-decel / 13.0, 0, 1) * (v < 55)          # low-speed traction-limited exits
    return v, np.clip(decel / a_brk, 0, 1) * 0.6 + 0.4 * braking, accel


def _is_street(cid: str) -> bool:
    try:
        d = json.loads((CIRCUITS / f"{cid}.json").read_text())
        return bool((d.get("profile") or {}).get("street"))
    except Exception:
        return False


def road_for(cid: str) -> Path | None:
    """The Road.bin of the road mesh the app draws for this circuit (see the module docstring)."""
    stem = cid.capitalize()
    for p in ((CONTENT / "SpaSurvey" / f"{stem}Road.bin") if cid == "spafrancorchamps" else None,
              CONTENT / "FilmRoads" / f"{stem}Road.bin", ASSETS / cid / f"{stem}Road.bin"):
        if p is not None and p.is_file():
            return p
    return None


def load_canonical_line(road_path: Path, cid: str, road_sha: str, n_stations: int) -> tuple[np.ndarray, dict] | None:
    """Load pre-baked <Stem>Line.bin beside road_path when its roadSHA256 matches."""
    stem = cid.capitalize()
    line_bin = road_path.with_name(f"{stem}Line.bin")
    line_json = road_path.with_name(f"{stem}Line.json")
    if not (line_bin.is_file() and line_json.is_file()):
        return None
    try:
        meta = json.loads(line_json.read_text())
        if meta.get("roadSHA256") != road_sha or meta.get("stationCount") != n_stations:
            return None
        raw = line_bin.read_bytes()
        if len(raw) != n_stations * 20:
            return None
        return np.frombuffer(raw, "<f4").reshape(n_stations, 5).astype(np.float64), meta
    except Exception:
        return None


def lap_data(cid: str, road_path: Path | None = None) -> dict:
    stem = cid.capitalize()
    road_path = road_path or road_for(cid) or ASSETS / cid / f"{stem}Road.bin"
    road_bytes = road_path.read_bytes()
    road_sha = hashlib.sha256(road_bytes).hexdigest()
    road = np.frombuffer(road_bytes, "<f4").reshape(-1, 5).astype(np.float64)
    L0, R0 = road[:, 0:2], road[:, 2:4]
    c0 = 0.5 * (L0 + R0)
    seg = np.linalg.norm(np.diff(np.vstack([c0, c0[:1]]), axis=0), axis=1)
    s0 = np.r_[0.0, np.cumsum(seg)[:-1]]
    lap = float(seg.sum())
    # 1. Resample onto 3 m grid
    ds = 3.0
    m = int(round(lap / ds))
    ds = lap / m
    sg = np.arange(m) * ds
    Lg = _resample_closed(s0, lap, L0, sg)
    Rg = _resample_closed(s0, lap, R0, sg)
    L_raw, R_raw = Lg.copy(), Rg.copy()
    e_raw = R_raw - L_raw
    width = np.linalg.norm(e_raw, axis=1)
    canonical = load_canonical_line(road_path, cid, road_sha, len(road))
    line_sha = None
    line_solver = "min_curvature_qp_fallback"
    if canonical is not None:
        table, line_meta = canonical
        line_sha = line_meta.get("lineSHA256")
        line_solver = str(line_meta.get("solver", "canonical_line"))
        d_race0 = table[:, 0]
        v_ref0 = table[:, 3]
        d_g = _resample_closed(s0, lap, d_race0, sg)
        alpha = np.clip(0.5 + d_g / np.maximum(width, 1e-6), 0.04, 0.96)
        Lg, Rg = L_raw, R_raw
        p = Lg + alpha[:, None] * (Rg - Lg)
        kappa = _wrap_blur(_curvature(p, ds), 1.5)
        # Use canonical minimum-time speed profile for braking/traction intensity
        v = _resample_closed(s0, lap, v_ref0, sg)
        v_mc, brake_mc, _ = speed_profile(kappa, ds)
        decel = (v ** 2 - np.roll(v, -1) ** 2) / (2 * ds)
        brake = np.clip(decel / (5.0 * G), 0, 1) * 0.65 + 0.35 * brake_mc
        traction = np.clip(-decel / 13.0, 0, 1) * (v < 58)
    else:
        Lg = _wrap_blur(Lg, 0.7)
        Rg = _wrap_blur(Rg, 0.7)
        alpha = min_curvature_line(Lg, Rg)
        # smooth the line in world space (cars do not weave at < 40 m wavelength), then express it relative to the
        # RAW Road.bin edges the mesh UVs are built from, so it renders straight even where the edges wobble
        p = _wrap_blur(Lg + alpha[:, None] * (Rg - Lg), 6.0 / ds)
        alpha = np.clip(np.sum((p - L_raw) * e_raw, axis=1) / np.maximum(width ** 2, 1e-6), 0.04, 0.96)
        Lg, Rg = L_raw, R_raw
        kappa = _wrap_blur(_curvature(p, ds), 1.5)
        v, brake, traction = speed_profile(kappa, ds)
    lat_g = v * v * np.abs(kappa) / G
    # outside of the corner in road-u terms: the centre of curvature lies toward d2p; outside is the opposite side
    d2p = np.roll(p, -1, 0) - 2 * p + np.roll(p, 1, 0)
    ehat = (Rg - Lg) / np.maximum(width[:, None], 1e-6)
    toward_right = np.sum(d2p * ehat, axis=1) / ds ** 2          # >0: centre toward the right edge
    toward_right = _wrap_blur(toward_right, 20.0 / ds)            # corner-scale only: no chatter on straights
    side = 0.5 - 0.5 * np.tanh(toward_right * 400.0)              # outside: 1 = right edge, 0 = left, 0.5 straight
    load = np.clip(lat_g / 4.0, 0, 1)
    sig = lambda metres: metres / ds  # noqa: E731
    rubber = np.clip(0.32 + 0.38 * _wrap_blur(load, sig(12)) + 0.42 * _wrap_blur(brake, sig(10)) + 0.3 * _wrap_blur(traction, sig(8)), 0, 1)
    marbles = np.clip(_wrap_blur(np.clip((lat_g - 1.2) / 2.5, 0, 1) ** 1.3, sig(25)) * 1.25, 0, 1)
    brake_s = np.clip(_wrap_blur(brake, sig(4)) * 1.2, 0, 1)
    trac_s = np.clip(_wrap_blur(traction, sig(5)) * 1.3, 0, 1)
    # 2. pack 32768 texels (texel centres) along the lap fraction of the ORIGINAL station polyline
    tj = (np.arange(TEXELS) + 0.5) / TEXELS * lap
    def pk(a):  # noqa: E306
        return _resample_closed(sg, lap, a, tj)
    setA = np.stack([pk(alpha), pk(rubber), pk(brake_s), np.clip(pk(width) / 32.0, 0, 1)], -1)
    age = 1.0 if _is_street(cid) else 0.0
    setB = np.stack([pk(marbles), pk(side), pk(trac_s), np.full(TEXELS, age)], -1)
    img = np.concatenate([setA.reshape(TEX_ROWS, TEX_W, 4), setB.reshape(TEX_ROWS, TEX_W, 4)], 0)
    return {"img": img, "lap": lap, "ds": ds, "alpha": alpha, "width": width, "v": v, "lat_g": lat_g, "brake": brake_s,
            "rubber": rubber, "marbles": marbles, "kappa": kappa, "street": bool(age), "stations": len(road),
            "road_sha256": road_sha, "line_sha256": line_sha, "line_solver": line_solver,
            "road_path": str(road_path.relative_to(ROOT)) if road_path.is_relative_to(ROOT) else str(road_path)}


def decode_mask(img: np.ndarray, lap: float, s0: float, s1: float, width_px: int = 256, metres_per_px: float = 0.1) -> np.ndarray:
    """CPU re-implementation of the shader's rubber term on a straightened strip (for previews / QA)."""
    n = int(round((s1 - s0) / metres_per_px))
    A = img[:TEX_ROWS].reshape(-1, 4)
    B = img[TEX_ROWS:].reshape(-1, 4)
    s = s0 + np.arange(n) * metres_per_px
    x = (s % lap) / lap * TEXELS - 0.5
    i0 = np.floor(x).astype(int)
    f = (x - i0)[:, None]
    a = A[i0 % TEXELS] * (1 - f) + A[(i0 + 1) % TEXELS] * f
    b = B[i0 % TEXELS] * (1 - f) + B[(i0 + 1) % TEXELS] * f
    u = (np.arange(width_px) + 0.5) / width_px
    w = a[:, 3:4] * 32.0
    lat = (u[None, :] - a[:, 0:1]) * w
    bands = np.exp(-((np.abs(lat) - 0.8) / 0.33) ** 2) * 0.7 + np.exp(-(lat / 1.5) ** 2) * 0.45
    rub = np.clip(a[:, 1:2] * bands, 0, 1)
    sgn = b[:, 1:2] * 2.0 - 1.0
    out_side = lat * np.sign(sgn)
    marb = b[:, 0:1] * np.clip(np.abs(sgn) * 2.0, 0, 1) * np.clip((out_side - 1.6) / 1.2, 0, 1) * np.clip((w * 0.5 + 0.2 - np.abs((u[None, :] - 0.5) * w)) / 0.8, 0, 1)
    brk = a[:, 2:3] * np.exp(-((np.abs(lat) - 0.8) / 0.18) ** 2)
    return np.clip(np.stack([rub, marb, brk], -1), 0, 1)


def write(cid: str, preview: bool = False, road_path: Path | None = None) -> dict:
    d = lap_data(cid, road_path)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    stem = cid.capitalize()
    out = OUT_DIR / f"{stem}Rubber.png"
    arr = np.clip(np.rint(d["img"] * 255.0), 0, 255).astype(np.uint8)
    tmp = out.with_name(f".{out.stem}.tmp.png")
    Image.fromarray(arr, "RGBA").save(tmp, optimize=True)
    tmp.replace(out)
    meta = {"circuit": cid, "file": out.name, "lapPolylineM": round(d["lap"], 2), "texels": TEXELS,
            "metresPerTexel": round(d["lap"] / TEXELS, 4), "lineSolveSpacingM": round(d["ds"], 3),
            "roadSHA256": d["road_sha256"], "lineSHA256": d["line_sha256"], "lineSolver": d["line_solver"],
            "road": d["road_path"], "stations": d["stations"], "street": d["street"],
            "vMinKmh": round(float(d["v"].min()) * 3.6, 1), "vMaxKmh": round(float(d["v"].max()) * 3.6, 1),
            "latGMax": round(float(d["lat_g"].max()), 2), "lineAlphaRange": [round(float(d["alpha"].min()), 3), round(float(d["alpha"].max()), 3)],
            "brakeZoneFraction": round(float((d["brake"] > 0.3).mean()), 3)}
    out.with_suffix(".json").write_text(json.dumps(meta, indent=1))
    if preview:
        lap = d["lap"]
        strips = []
        for s0 in np.linspace(0, lap, 7)[:-1]:
            mk = decode_mask(d["img"], lap, s0, s0 + 160.0, 160, 0.25)
            rgb = np.clip(0.55 - 0.45 * mk[..., 0:1] - 0.25 * mk[..., 2:3] + 0.2 * mk[..., 1:2] * np.array([1.0, 0.8, 0.5]), 0, 1)
            strips.append((rgb * 255).astype(np.uint8))
            strips.append(np.full((rgb.shape[0], 6, 3), 255, np.uint8))
        prev = np.concatenate(strips, 1)
        pv = ROOT / f"build/track-audit/_look/materials/after/rubber/{stem}Rubber_preview.png"
        pv.parent.mkdir(parents=True, exist_ok=True)
        Image.fromarray(prev).save(pv)
        meta["preview"] = str(pv.relative_to(ROOT))
    return meta


if __name__ == "__main__":
    args = sys.argv[1:]
    if "--legacy" in args:
        args.remove("--legacy")
        legacy_main((args[0] if args else "miami").lower())
        sys.exit(0)
    if "--circuit" in args:  # legacy form: --circuit miami (old bake)
        legacy_main(args[args.index("--circuit") + 1].lower())
        sys.exit(0)
    preview = "--preview" in args
    args = [a for a in args if a != "--preview"]
    road_override = None
    if "--road" in args:  # --road path/to/Road.bin (single circuit)
        i = args.index("--road")
        road_override = Path(args[i + 1]).resolve()
        del args[i:i + 2]
    cids = ALL if (not args or args == ["--all"]) else [a.lower() for a in args]
    report = {}
    for cid in cids:
        road = road_override or road_for(cid)
        if road is None:
            print(f"[rubber] {cid}: no Road.bin, skipped")
            continue
        meta = write(cid, preview, road)
        report[cid] = meta
        print(f"[rubber] {cid}: {meta['road']}: {meta['metresPerTexel']} m/texel, v {meta['vMinKmh']}-{meta['vMaxKmh']} km/h, "
              f"lat {meta['latGMax']} g, brake zones {meta['brakeZoneFraction']:.1%}, street={meta['street']}")
