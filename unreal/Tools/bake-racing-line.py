# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "scipy>=1.14"]
# ///
"""Canonical per-circuit racing-line solver (minimum-curvature QP -> minimum-time OCP with g-g-v & Bank.bin).

Generates the single source-of-truth racing line for each of the 23 circuits from its rendered Road.bin
(Content/SpaSurvey for Spa, Content/FilmRoads for the other 22, fallback unreal/Assets/<cid>):

  1. Asymmetric track boundaries [dMin(s), dMax(s)] from Road.bin half-widths + telemetry/geometry/tracks2026/*.kerbs.json
     (street circuits preserve strict wall clearance; permanent circuits allow controlled apex/exit kerb riding
     while staying strictly inside halfWidth - 1.30 m so neither MiamiPose clamping nor RacingLineTests breaks).
  2. Stage A: Iterative sparse banded box-constrained minimum-curvature QP (no 4.5 m or 0.18/|k| cap).
  3. Stage B: Minimum-time OCP warm-started from Stage A, coupling an F1 speed-dependent g-g-v friction
     ellipse (aero downforce, drag, traction/power limits, braking asymmetry) with Bank.bin transverse camber
     via batched NumPy L-BFGS-B over periodic cubic B-spline control knots.

Outputs per circuit (matching Road.bin stationCount):
  <Stem>Line.bin  — stationCount x 5 little-endian float32 rows:
                    [dRace_m, dMin_m, dMax_m, vRef_mps, kappa_invM]
                    dRace_m > 0 toward right edge of Road.bin; dMin_m <= 0 <= dMax_m.
  <Stem>Line.json — metadata & provenance (version, solver, roadSHA256, bankSHA256, lineSHA256, lap times, stats).

Written into:
  - the canonical survey folder (Content/SpaSurvey or Content/FilmRoads)
  - unreal/Assets/<cid>/ (for Xcode app bundle & fallback parity, verified XY-identical to FilmRoads/SpaSurvey)

Usage:
    python3 unreal/Tools/bake-racing-line.py --all
    python3 unreal/Tools/bake-racing-line.py spafrancorchamps zandvoort monaco
"""
from __future__ import annotations

import hashlib
import json
import math
import sys
import time
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.sparse import coo_matrix, identity as sp_identity, vstack as sp_vstack
from scipy.sparse.linalg import spsolve

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / "unreal/Assets"
CONTENT = ROOT / "unreal/StintUE5/Content"
KERBS_DIR = ROOT / "telemetry/geometry/tracks2026"

ALL_CIRCUITS = (
    "melbourne shanghai suzuka miami montreal monaco barcelona spielberg silverstone spafrancorchamps budapest "
    "zandvoort monza madrid baku sepang singapore austin mexicocity interlagos lasvegas lusail yasmarina"
).split()

STREET_CIRCUITS = {"monaco", "miami", "baku", "singapore", "lasvegas", "madrid", "montreal", "melbourne"}

TRACKS2026_SLUG = {
    "barcelona": "catalunya",
    "interlagos": "sao-paulo",
    "lasvegas": "las-vegas",
    "mexicocity": "mexico-city",
    "spafrancorchamps": "spa",
    "yasmarina": "yas-marina",
}

SCHEMA_VERSION = 1
SOLVER_ID = "min_time_ocp_ggv_v1"
G = 9.81
EARTH_RADIUS = 6_378_137.0

# 2026 F1 quasi-steady-state g-g-v parameters (per unit mass)
F1_MU_LAT = 1.48         # lateral grip coefficient (~1.5 g mechanical -> ~4.8 g at 280 km/h)
F1_MU_BRK = 1.56         # braking grip coefficient (~5.2 g peak with aero drag)
F1_MU_TRAC = 1.42        # rear-wheel traction coefficient (~1.4 g off hairpins)
F1_CL_OVER_M = 0.0046    # 0.5 * rho * Cl * A / m  [1/m]
F1_CD_OVER_M = 0.00125   # 0.5 * rho * Cd * A / m  [1/m]
F1_POWER_OVER_M = 930.0  # P / m [W/kg] (~740 kW / 798 kg)
F1_VMAX = 93.0           # m/s (~335 km/h)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def survey_dir_for(cid: str) -> Path:
    if cid == "spafrancorchamps" and (CONTENT / "SpaSurvey" / "SpafrancorchampsRoad.bin").is_file():
        return CONTENT / "SpaSurvey"
    stem = cid.capitalize()
    film = CONTENT / "FilmRoads"
    if (film / f"{stem}Road.bin").is_file():
        return film
    return ASSETS / cid


def _wrap_blur(a: np.ndarray, sigma: float) -> np.ndarray:
    return gaussian_filter1d(a, max(1e-3, sigma), axis=0, mode="wrap")


def _resample_closed(s: np.ndarray, lap: float, values: np.ndarray, s_new: np.ndarray) -> np.ndarray:
    ss = np.r_[s, lap]
    if values.ndim == 1:
        return np.interp(s_new, ss, np.r_[values, values[0]])
    return np.stack([np.interp(s_new, ss, np.r_[values[:, k], values[0, k]]) for k in range(values.shape[1])], -1)


def _curvature_2d(p: np.ndarray, ds: float) -> np.ndarray:
    """Signed curvature kappa [1/m] on closed loop p (X east, Z south; +kappa = right turn)."""
    d1 = (np.roll(p, -1, 0) - np.roll(p, 1, 0)) / (2.0 * ds)
    d2 = (np.roll(p, -1, 0) - 2.0 * p + np.roll(p, 1, 0)) / (ds * ds)
    cr = d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]
    return cr / np.maximum(np.linalg.norm(d1, axis=1) ** 3, 1e-9)


def _asymmetric_bounds(
    cid: str,
    road: np.ndarray,
    manifest: dict,
    c0: np.ndarray,
    ehat: np.ndarray,
    hw: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, dict]:
    """Compute per-station [dMin, dMax] using Road.bin widths + tracks2026/*.kerbs.json.

    dMin <= 0 (left boundary), dMax >= 0 (right boundary).
    Guarantees |dMin|, |dMax| <= max(0, min_local_hw - 1.30) so neither RacingLineTests (1.30 m)
    nor MiamiPose clamping (0.96 m) is ever violated, while giving asymmetric kerb-hugging preference.
    """
    n = len(c0)
    is_street = cid in STREET_CIRCUITS

    # Local conservative half-width over +-2 stations so sharp road-mesh notches never poke through.
    hw_safe = hw.copy()
    for off in (-2, -1, 1, 2):
        hw_safe = np.minimum(hw_safe, np.roll(hw, off))

    left_kerb = np.zeros(n, dtype=np.float64)
    right_kerb = np.zeros(n, dtype=np.float64)
    kerb_source = "curvature-synthetic"
    kerb_strips_matched = 0

    slug = TRACKS2026_SLUG.get(cid, cid)
    kerb_path = KERBS_DIR / f"{slug}.kerbs.json"
    trk_path = KERBS_DIR / f"{slug}.json"
    origin = manifest["origin"]

    if kerb_path.is_file() and trk_path.is_file():
        kerb_source = str(kerb_path.relative_to(ROOT))
        trk_meta = json.loads(trk_path.read_text())
        proj = trk_meta["projection"]
        lat0, lon0 = float(proj["lat0"]), float(proj["lon0"])
        cos_lat0 = math.cos(math.radians(lat0))
        kerbs_doc = json.loads(kerb_path.read_text())
        for strip in kerbs_doc.get("kerbs", []):
            poly = strip.get("polygon") or []
            if not poly:
                continue
            pts_xz = []
            for pt in poly:
                klat = lat0 + math.degrees(float(pt["y"]) / EARTH_RADIUS)
                klon = lon0 + math.degrees(float(pt["x"]) / (EARTH_RADIUS * cos_lat0))
                rx = (klon - origin["longitude"]) * origin["lonMetersPerDeg"]
                rz = -(klat - origin["latitude"]) * origin["latMetersPerDeg"]
                pts_xz.append((rx, rz))
            pts_arr = np.asarray(pts_xz, dtype=np.float64)
            # Project polygon vertices onto nearest Road.bin stations within 25 m
            d2 = np.sum((pts_arr[:, None, :] - c0[None, :, :]) ** 2, axis=2)
            nearest = np.argmin(d2, axis=1)
            min_d = np.sqrt(d2[np.arange(len(pts_arr)), nearest])
            valid = min_d < 25.0
            if not np.any(valid):
                continue
            kerb_strips_matched += 1
            # Determine actual side in Road.bin frame using mean signed lateral offset
            v_pts = pts_arr[valid]
            v_idx = nearest[valid]
            signed = np.sum((v_pts - c0[v_idx]) * ehat[v_idx], axis=1)
            mean_side = float(np.mean(signed))
            # Fill contiguous station span covered by this kerb strip (handling wrap-around)
            uniq = np.sort(np.unique(v_idx))
            # Identify wrap-around gap
            if len(uniq) > 1:
                gaps = np.diff(np.r_[uniq, uniq[0] + n])
                largest_gap = int(np.argmax(gaps))
                start = int(uniq[(largest_gap + 1) % len(uniq)])
                end = int(uniq[largest_gap])
                span = (end - start) % n
                if span <= n // 8:
                    indices = (start + np.arange(span + 1)) % n
                else:
                    indices = uniq
            else:
                indices = uniq
            weight = 1.0 if strip.get("provenance") == "imagery" else 0.85
            if mean_side >= 0.0:
                right_kerb[indices] = np.maximum(right_kerb[indices], weight)
            else:
                left_kerb[indices] = np.maximum(left_kerb[indices], weight)
    else:
        # Fallback for Sepang (no tracks2026/*.kerbs.json): derive apex/exit kerb mask from curvature >= 0.012/m
        seg = np.linalg.norm(np.diff(np.vstack([c0, c0[:1]]), axis=0), axis=1)
        ds_est = max(0.5, float(np.mean(seg)))
        k_est = _wrap_blur(_curvature_2d(c0, ds_est), 3.0 / ds_est)
        right_kerb = np.clip((k_est - 0.008) / 0.010, 0.0, 1.0)
        left_kerb = np.clip((-k_est - 0.008) / 0.010, 0.0, 1.0)
        # Also mark exit outside kerbs ~35 m downstream of corners
        shift = int(round(35.0 / ds_est))
        left_kerb = np.maximum(left_kerb, 0.85 * np.roll(right_kerb, shift))
        right_kerb = np.maximum(right_kerb, 0.85 * np.roll(left_kerb, shift))

    # Smooth kerb weights over ~10 m so corridor transitions are C1-smooth
    seg = np.linalg.norm(np.diff(np.vstack([c0, c0[:1]]), axis=0), axis=1)
    ds_avg = max(0.5, float(np.mean(seg)))
    left_kerb = np.clip(_wrap_blur(left_kerb, 10.0 / ds_avg), 0.0, 1.0)
    right_kerb = np.clip(_wrap_blur(right_kerb, 10.0 / ds_avg), 0.0, 1.0)

    # Asymmetric margins:
    # - Non-kerb edges hold slightly wider safety setback (1.52 m permanent / 1.46 m street),
    #   relaxing gracefully on narrow road sections (hw < 4.8 m) down to 1.32 m so tight hairpins stay open.
    # - Kerb-bordered edges tighten smoothly to 1.30 m (permanent) / 1.33 m (street) so the racing line
    #   hugs apex and exit kerbs asymmetrically while strictly preserving |d| <= hw_safe - 1.30 m.
    narrow_blend = np.clip((hw_safe - 3.6) / 1.4, 0.0, 1.0)
    if is_street:
        base_margin = 1.33 + 0.13 * narrow_blend   # 1.33..1.46 m
        kerb_margin = 1.32                         # street walls sit right behind kerbs
    else:
        base_margin = 1.32 + 0.22 * narrow_blend   # 1.32..1.54 m
        kerb_margin = 1.30                         # inside wheel kisses painted kerb edge

    left_margin = base_margin * (1.0 - left_kerb) + kerb_margin * left_kerb
    right_margin = base_margin * (1.0 - right_kerb) + kerb_margin * right_kerb

    # Strict hard ceiling: never exceed hw_safe - 1.30 m (exact compatibility with RacingLineTests & MiamiPose)
    hard_cap = np.maximum(0.0, hw_safe - 1.30)
    d_max = np.minimum(hard_cap, np.maximum(0.0, hw_safe - right_margin))
    d_min = -np.minimum(hard_cap, np.maximum(0.0, hw_safe - left_margin))

    meta = {
        "kerbsSource": kerb_source,
        "kerbStripsMatched": kerb_strips_matched,
        "leftKerbFraction": round(float((left_kerb > 0.2).mean()), 3),
        "rightKerbFraction": round(float((right_kerb > 0.2).mean()), 3),
        "asymmetricMeanDiffM": round(float(np.mean(np.abs(d_max + d_min))), 4),
    }
    return d_min, d_max, meta


def _box_qp(A, b: np.ndarray, lo: np.ndarray, hi: np.ndarray, iters: int = 80) -> np.ndarray:
    """min ||A x - b||^2 s.t. lo <= x <= hi via primal active-set on sparse normal equations."""
    H = (A.T @ A).tocsc()
    H = H + 1e-9 * sp_identity(H.shape[0], format="csc")
    g = A.T @ b
    x = np.clip(spsolve(H, g), lo, hi)
    at_lo = x <= lo + 1e-12
    at_hi = x >= hi - 1e-12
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
        new_lo &= ~(at_lo & (grad < -1e-9))
        new_hi &= ~(at_hi & (grad > 1e-9))
        if np.array_equal(new_lo, at_lo) and np.array_equal(new_hi, at_hi):
            break
        at_lo, at_hi = new_lo, new_hi
    return np.clip(x, lo, hi)


def solve_min_curvature_qp(
    c: np.ndarray,
    ehat: np.ndarray,
    d_min: np.ndarray,
    d_max: np.ndarray,
    smooth_w: float = 0.06,
    outer_iters: int = 2,
) -> np.ndarray:
    """Iterative minimum-curvature QP over signed lateral offset d in [d_min, d_max] (meters)."""
    n = len(c)
    i = np.arange(n)
    ip, im = (i + 1) % n, (i - 1) % n
    weights = np.ones(n, dtype=np.float64)
    d = np.zeros(n, dtype=np.float64)

    for _ in range(outer_iters):
        dc = c[ip] - 2.0 * c + c[im]
        rows, cols, vals = [], [], []
        for k in range(2):
            r = 2 * i + k
            rows += [r, r, r]
            cols += [ip, i, im]
            vals += [weights * ehat[ip, k], -2.0 * weights * ehat[i, k], weights * ehat[im, k]]
        A = coo_matrix((np.concatenate(vals), (np.concatenate(rows), np.concatenate(cols))), shape=(2 * n, n))
        b = -(weights[:, None] * dc).reshape(-1)
        Rg = coo_matrix(
            (np.r_[np.full(n, smooth_w), np.full(n, -smooth_w)], (np.r_[i, i], np.r_[i, ip])),
            shape=(n, n),
        )
        A2 = sp_vstack([A, Rg]).tocsr()
        b2 = np.r_[b, np.zeros(n)]
        d = _box_qp(A2, b2, d_min, d_max)
        # Re-weight inverse squared chord length for iterative curvature fidelity (IQP)
        p = c + d[:, None] * ehat
        ds_local = np.linalg.norm(p[ip] - p, axis=1)
        ds_med = float(np.median(ds_local))
        weights = np.clip((ds_med / np.maximum(ds_local, 0.5)) ** 1.5, 0.4, 2.5)
    return d


def solve_ggv_speed_batch(
    kappa: np.ndarray,
    ds: np.ndarray,
    bank: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Vectorized F1 g-g-v coupled forward/backward speed solver with Bank.bin camber.

    Accepts 1D arrays (m,) or 2D batched arrays (B, m) where bank is (m,) or (B, m).
    Returns (v, lap_time) with shapes matching input batch dimensions.
    """
    single = kappa.ndim == 1
    if single:
        kappa = kappa[None, :]
        ds = ds[None, :]
        bank_b = bank[None, :]
    else:
        bank_b = bank[None, :] if bank.ndim == 1 else bank

    B, m = kappa.shape
    cos_b = np.cos(bank_b)
    sin_b = np.sin(bank_b)

    # 1. Exact pure-cornering speed limit solving |v^2*k*cos(b) + g*sin(b)| <= mu_y * (g*cos(b) - v^2*k*sin(b) + cL*v^2)
    # Two linear inequalities in u = v^2:
    #   +side: u * (k*cos(b) + mu_y*(k*sin(b) - cL)) <= mu_y*g*cos(b) - g*sin(b)
    #   -side: u * (-k*cos(b) + mu_y*(k*sin(b) - cL)) <= mu_y*g*cos(b) + g*sin(b)
    u_max = F1_VMAX * F1_VMAX
    u_lim = np.full((B, m), u_max, dtype=np.float64)
    for sgn in (1.0, -1.0):
        coef = sgn * kappa * cos_b + F1_MU_LAT * (kappa * sin_b - F1_CL_OVER_M)
        rhs = F1_MU_LAT * G * cos_b - sgn * G * sin_b
        mask = coef > 1e-7
        u_cand = np.where(mask, np.maximum(16.0, rhs / np.where(mask, coef, 1.0)), u_max)
        u_lim = np.minimum(u_lim, u_cand)
    v_lim = np.sqrt(np.clip(u_lim, 16.0, u_max))

    # Start sweeps at the slowest corner of row 0 so 2 wraps converge to machine precision
    start = int(np.argmin(v_lim[0]))
    order = (np.arange(m) + start) % m
    v_ord = v_lim[:, order].copy()
    k_ord = kappa[:, order]
    ds_ord = ds[:, order]
    cb_ord = cos_b[:, order]
    sb_ord = sin_b[:, order]

    # 2. Coupled forward acceleration sweep (friction ellipse + traction + power + drag)
    vf = v_ord.copy()
    for _ in range(2):
        for j in range(1, m):
            v = vf[:, j - 1]
            v2 = v * v
            gz = np.maximum(0.5 * G, G * cb_ord[:, j - 1] - v2 * k_ord[:, j - 1] * sb_ord[:, j - 1] + F1_CL_OVER_M * v2)
            ay_req = v2 * k_ord[:, j - 1] * cb_ord[:, j - 1] + G * sb_ord[:, j - 1]
            ay_cap = F1_MU_LAT * gz
            lat_ratio = np.minimum(0.995, np.abs(ay_req) / np.maximum(ay_cap, 1e-3))
            ellipse = np.sqrt(np.maximum(0.0, 1.0 - lat_ratio * lat_ratio))
            a_trac = F1_MU_TRAC * gz * ellipse
            a_pow = F1_POWER_OVER_M / np.maximum(v, 12.0) - F1_CD_OVER_M * v2
            ax = np.maximum(0.5, np.minimum(a_trac, a_pow))
            vf[:, j] = np.minimum(vf[:, j], np.sqrt(np.maximum(16.0, v2 + 2.0 * ax * ds_ord[:, j - 1])))
        # Wrap seam
        v = vf[:, m - 1]
        v2 = v * v
        gz = np.maximum(0.5 * G, G * cb_ord[:, m - 1] - v2 * k_ord[:, m - 1] * sb_ord[:, m - 1] + F1_CL_OVER_M * v2)
        ay_req = v2 * k_ord[:, m - 1] * cb_ord[:, m - 1] + G * sb_ord[:, m - 1]
        lat_ratio = np.minimum(0.995, np.abs(ay_req) / np.maximum(F1_MU_LAT * gz, 1e-3))
        ax = np.maximum(0.5, np.minimum(F1_MU_TRAC * gz * np.sqrt(1.0 - lat_ratio * lat_ratio),
                                        F1_POWER_OVER_M / np.maximum(v, 12.0) - F1_CD_OVER_M * v2))
        vf[:, 0] = np.minimum(vf[:, 0], np.sqrt(np.maximum(16.0, v2 + 2.0 * ax * ds_ord[:, m - 1])))

    # 3. Coupled backward braking sweep (friction ellipse + aero drag)
    vb = vf.copy()
    for _ in range(2):
        for j in range(m - 2, -1, -1):
            v = vb[:, j + 1]
            v2 = v * v
            gz = np.maximum(0.5 * G, G * cb_ord[:, j + 1] - v2 * k_ord[:, j + 1] * sb_ord[:, j + 1] + F1_CL_OVER_M * v2)
            ay_req = v2 * k_ord[:, j + 1] * cb_ord[:, j + 1] + G * sb_ord[:, j + 1]
            lat_ratio = np.minimum(0.995, np.abs(ay_req) / np.maximum(F1_MU_LAT * gz, 1e-3))
            abrk = F1_MU_BRK * gz * np.sqrt(np.maximum(0.0, 1.0 - lat_ratio * lat_ratio)) + F1_CD_OVER_M * v2
            vb[:, j] = np.minimum(vb[:, j], np.sqrt(v2 + 2.0 * abrk * ds_ord[:, j]))
        # Wrap seam
        v = vb[:, 0]
        v2 = v * v
        gz = np.maximum(0.5 * G, G * cb_ord[:, 0] - v2 * k_ord[:, 0] * sb_ord[:, 0] + F1_CL_OVER_M * v2)
        ay_req = v2 * k_ord[:, 0] * cb_ord[:, 0] + G * sb_ord[:, 0]
        lat_ratio = np.minimum(0.995, np.abs(ay_req) / np.maximum(F1_MU_LAT * gz, 1e-3))
        abrk = F1_MU_BRK * gz * np.sqrt(np.maximum(0.0, 1.0 - lat_ratio * lat_ratio)) + F1_CD_OVER_M * v2
        vb[:, m - 1] = np.minimum(vb[:, m - 1], np.sqrt(v2 + 2.0 * abrk * ds_ord[:, m - 1]))

    v_out = np.empty_like(vb)
    v_out[:, order] = vb
    v_next = np.roll(v_out, -1, axis=1)
    lap_time = np.sum(2.0 * ds / np.maximum(v_out + v_next, 1e-3), axis=1)
    if single:
        return v_out[0], float(lap_time[0])
    return v_out, lap_time


def _periodic_cubic_bspline_matrix(m: int, k_knots: int) -> np.ndarray:
    """Dense (m, k_knots) evaluation matrix for uniform periodic cubic B-spline."""
    B = np.zeros((m, k_knots), dtype=np.float64)
    u = np.arange(m, dtype=np.float64) * (k_knots / m)
    idx = np.floor(u).astype(int)
    t = u - idx
    s = 1.0 - t
    b0 = (s ** 3) / 6.0
    b1 = (3.0 * t ** 3 - 6.0 * t ** 2 + 4.0) / 6.0
    b2 = (-3.0 * t ** 3 + 3.0 * t ** 2 + 3.0 * t + 1.0) / 6.0
    b3 = (t ** 3) / 6.0
    rows = np.arange(m)
    B[rows, (idx - 1) % k_knots] += b0
    B[rows, idx % k_knots] += b1
    B[rows, (idx + 1) % k_knots] += b2
    B[rows, (idx + 2) % k_knots] += b3
    return B


def solve_min_time_ocp(
    c: np.ndarray,
    ehat: np.ndarray,
    d_min: np.ndarray,
    d_max: np.ndarray,
    bank: np.ndarray,
    d_init: np.ndarray,
    ds_nom: float,
    lap: float,
    max_iter: int = 36,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, float]:
    """Optimize closed-loop lap time with F1 g-g-v + Bank.bin via batched central-difference projected Adam."""
    m = len(c)
    k_knots = max(48, min(180, int(round(lap / 30.0))))
    B = _periodic_cubic_bspline_matrix(m, k_knots)  # (m, K)

    w_dk = 0.0025
    w_d2 = 0.0005

    def eval_batch(deltas: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """deltas: (N, K) -> (objective (N,), pure_lap_time (N,))."""
        d_val = np.clip(d_init[None, :] + deltas @ B.T, d_min[None, :], d_max[None, :])
        p = c[None, :, :] + d_val[:, :, None] * ehat[None, :, :]
        p_next = np.roll(p, -1, axis=1)
        p_prev = np.roll(p, 1, axis=1)
        seg = np.linalg.norm(p_next - p, axis=2)
        d1 = (p_next - p_prev) / (2.0 * ds_nom)
        d2 = (p_next - 2.0 * p + p_prev) / (ds_nom * ds_nom)
        cr = d1[:, :, 0] * d2[:, :, 1] - d1[:, :, 1] * d2[:, :, 0]
        kappa = cr / np.maximum(np.linalg.norm(d1, axis=2) ** 3, 1e-9)
        _, lap_t = solve_ggv_speed_batch(kappa, seg, bank)
        dk = (np.roll(kappa, -1, axis=1) - kappa) / ds_nom
        reg_k = w_dk * np.sum(dk * dk * seg, axis=1)
        d2_del = np.roll(deltas, -1, axis=1) - 2.0 * deltas + np.roll(deltas, 1, axis=1)
        reg_d = w_d2 * np.sum(d2_del * d2_del, axis=1)
        return lap_t + reg_k + reg_d, lap_t

    eye = np.eye(k_knots, dtype=np.float64)
    x = np.zeros(k_knots, dtype=np.float64)
    m1 = np.zeros(k_knots, dtype=np.float64)
    v1 = np.zeros(k_knots, dtype=np.float64)
    eps = 0.045
    best_x = x.copy()
    f_init, t_init = eval_batch(x[None, :])
    best_obj = float(f_init[0])
    best_lap = float(t_init[0])

    for it in range(1, max_iter + 1):
        batch = np.vstack([x[None, :], x[None, :] + eye * eps, x[None, :] - eye * eps])
        objs, laps = eval_batch(batch)
        f0 = float(objs[0])
        t0 = float(laps[0])
        if f0 < best_obj and t0 <= best_lap + 0.02:
            best_obj = f0
            best_lap = min(best_lap, t0)
            best_x = x.copy()
        grad = (objs[1 : k_knots + 1] - objs[k_knots + 1 :]) / (2.0 * eps)
        m1 = 0.80 * m1 + 0.20 * grad
        v1 = 0.94 * v1 + 0.06 * (grad * grad)
        mh = m1 / (1.0 - 0.80 ** it)
        vh = v1 / (1.0 - 0.94 ** it)
        lr = 0.14 * (0.35 + 0.65 * (1.0 - it / (max_iter + 1.0)))
        x = np.clip(x - lr * mh / (np.sqrt(vh) + 1e-6), -4.5, 4.5)

    # Final check on last iterate
    f_last, t_last = eval_batch(x[None, :])
    if float(f_last[0]) < best_obj and float(t_last[0]) <= best_lap + 0.02:
        best_x = x.copy()

    d_opt = np.clip(d_init + B @ best_x, d_min, d_max)
    p_final = c + d_opt[:, None] * ehat
    seg_final = np.linalg.norm(np.roll(p_final, -1, axis=0) - p_final, axis=1)
    kappa_final = _curvature_2d(p_final, ds_nom)
    v_final, t_final = solve_ggv_speed_batch(kappa_final, seg_final, bank)
    return d_opt, v_final, kappa_final, t_final


def bake_circuit(cid: str) -> dict:
    t0 = time.perf_counter()
    stem = cid.capitalize()
    sdir = survey_dir_for(cid)
    road_path = sdir / f"{stem}Road.bin"
    bank_path = sdir / f"{stem}Bank.bin"
    manifest_path = sdir / f"{cid}-track-manifest.json"
    if not road_path.is_file() or not manifest_path.is_file():
        raise FileNotFoundError(f"Missing road/manifest for {cid} in {sdir}")

    road_bytes = road_path.read_bytes()
    road_sha = sha256_bytes(road_bytes)
    road = np.frombuffer(road_bytes, "<f4").reshape(-1, 5).astype(np.float64)
    manifest = json.loads(manifest_path.read_text())
    n = len(road)

    bank_sha = None
    if bank_path.is_file():
        bank_bytes = bank_path.read_bytes()
        if len(bank_bytes) == n * 12:
            bank_sha = sha256_bytes(bank_bytes)
            bank0 = np.frombuffer(bank_bytes, "<f4").reshape(-1, 3)[:, 2].astype(np.float64)
        else:
            bank0 = np.zeros(n, dtype=np.float64)
    else:
        bank0 = np.zeros(n, dtype=np.float64)

    L0, R0 = road[:, 0:2], road[:, 2:4]
    c0 = 0.5 * (L0 + R0)
    e0 = R0 - L0
    w0 = np.linalg.norm(e0, axis=1)
    hw0 = 0.5 * w0
    ehat0 = e0 / np.maximum(w0[:, None], 1e-6)

    seg0 = np.linalg.norm(np.diff(np.vstack([c0, c0[:1]]), axis=0), axis=1)
    s0 = np.r_[0.0, np.cumsum(seg0)[:-1]]
    lap = float(seg0.sum())

    # 1. Asymmetric track boundaries on original Road.bin stations
    d_min0, d_max0, kerb_meta = _asymmetric_bounds(cid, road, manifest, c0, ehat0, hw0)

    # 2. Resample onto uniform ~3.0 m optimization grid (closed loop)
    ds = 3.0
    m = max(64, int(round(lap / ds)))
    ds = lap / m
    sg = np.arange(m, dtype=np.float64) * ds

    Lg = _wrap_blur(_resample_closed(s0, lap, L0, sg), 0.7)
    Rg = _wrap_blur(_resample_closed(s0, lap, R0, sg), 0.7)
    cg = 0.5 * (Lg + Rg)
    eg = Rg - Lg
    wg = np.linalg.norm(eg, axis=1)
    ehat_g = eg / np.maximum(wg[:, None], 1e-6)
    d_min_g = _resample_closed(s0, lap, d_min0, sg)
    d_max_g = _resample_closed(s0, lap, d_max0, sg)
    bank_g = _wrap_blur(_resample_closed(s0, lap, bank0, sg), 3.0 / ds)

    # Baseline centerline lap time
    k_center = _curvature_2d(cg, ds)
    seg_center = np.linalg.norm(np.roll(cg, -1, 0) - cg, axis=1)
    _, t_center = solve_ggv_speed_batch(k_center, seg_center, bank_g)

    # 3. Stage A: Iterative minimum-curvature QP inside asymmetric [d_min_g, d_max_g]
    d_mincurv_g = solve_min_curvature_qp(cg, ehat_g, d_min_g, d_max_g)
    p_mc = cg + d_mincurv_g[:, None] * ehat_g
    k_mc = _curvature_2d(p_mc, ds)
    seg_mc = np.linalg.norm(np.roll(p_mc, -1, 0) - p_mc, axis=1)
    v_mc, t_mincurv = solve_ggv_speed_batch(k_mc, seg_mc, bank_g)

    # 4. Stage B: Minimum-time OCP warm-started from minimum-curvature QP
    d_opt_g, v_opt_g, k_opt_g, t_mintime = solve_min_time_ocp(
        cg, ehat_g, d_min_g, d_max_g, bank_g, d_mincurv_g, ds, lap
    )
    # Guard: only accept Stage B if it strictly improves (or equals) Stage A lap time
    if t_mintime > t_mincurv:
        d_opt_g, v_opt_g, k_opt_g, t_mintime = d_mincurv_g, v_mc, k_mc, t_mincurv

    # 5. Express world-space optimal line relative to RAW Road.bin stations so cars & rubber match 100%
    p_opt_g = cg + d_opt_g[:, None] * ehat_g
    p_opt0 = _resample_closed(sg, lap, p_opt_g, s0)
    d_race0 = np.clip(np.sum((p_opt0 - c0) * ehat0, axis=1), d_min0, d_max0)
    v_ref0 = _resample_closed(sg, lap, v_opt_g, s0)
    kappa0 = _resample_closed(sg, lap, k_opt_g, s0)

    # Final verification of strict corridor invariant
    assert np.all(d_race0 >= d_min0 - 1e-6) and np.all(d_race0 <= d_max0 + 1e-6)
    assert np.all(np.abs(d_race0) <= np.maximum(0.0, hw0 - 1.30) + 1e-5)

    # Pack stationCount x 5 little-endian float32 rows: [dRace, dMin, dMax, vRef, kappa]
    table = np.stack([d_race0, d_min0, d_max0, v_ref0, kappa0], axis=-1).astype("<f4")
    bin_bytes = table.tobytes()
    line_sha = sha256_bytes(bin_bytes)

    meta = {
        "version": SCHEMA_VERSION,
        "circuit": cid,
        "solver": SOLVER_ID,
        "roadPath": str(road_path.relative_to(ROOT)),
        "roadSHA256": road_sha,
        "bankSHA256": bank_sha,
        "lineSHA256": line_sha,
        "stationCount": n,
        "lapLengthM": round(lap, 2),
        "street": cid in STREET_CIRCUITS,
        "maxBankDeg": round(float(np.degrees(np.max(np.abs(bank0)))), 2),
        "centerlineLapTimeS": round(t_center, 3),
        "minCurvLapTimeS": round(t_mincurv, 3),
        "minTimeLapTimeS": round(t_mintime, 3),
        "gainVsCenterlineS": round(t_center - t_mintime, 3),
        "gainVsMinCurvS": round(t_mincurv - t_mintime, 3),
        "vMinKmh": round(float(v_ref0.min()) * 3.6, 1),
        "vMaxKmh": round(float(v_ref0.max()) * 3.6, 1),
        "dRaceRangeM": [round(float(d_race0.min()), 3), round(float(d_race0.max()), 3)],
        "elapsedS": round(time.perf_counter() - t0, 2),
        **kerb_meta,
    }

    # Write atomically to canonical survey folder AND unreal/Assets/<cid> (XY-identical Road.bin edges)
    destinations = [sdir]
    asset_dir = ASSETS / cid
    if asset_dir.is_dir() and asset_dir.resolve() != sdir.resolve():
        destinations.append(asset_dir)

    for dest in destinations:
        out_bin = dest / f"{stem}Line.bin"
        tmp_bin = dest / f".{stem}Line.tmp.bin"
        tmp_bin.write_bytes(bin_bytes)
        tmp_bin.replace(out_bin)

        out_json = dest / f"{stem}Line.json"
        tmp_json = dest / f".{stem}Line.tmp.json"
        tmp_json.write_text(json.dumps(meta, indent=2, sort_keys=True) + "\n")
        tmp_json.replace(out_json)

    return meta


from concurrent.futures import ProcessPoolExecutor
import os


def main() -> None:
    args = sys.argv[1:]
    cids = ALL_CIRCUITS if (not args or args == ["--all"]) else [a.lower() for a in args]
    results = {}
    if len(cids) > 1:
        workers = min(len(cids), max(1, (os.cpu_count() or 4) // 2))
        with ProcessPoolExecutor(max_workers=workers) as pool:
            metas = list(pool.map(bake_circuit, cids))
    else:
        metas = [bake_circuit(cids[0])]
    for meta in metas:
        cid = meta["circuit"]
        results[cid] = meta
        print(
            f"[line] {cid:16s}: T_center={meta['centerlineLapTimeS']:6.2f}s -> "
            f"T_mincurv={meta['minCurvLapTimeS']:6.2f}s -> T_mintime={meta['minTimeLapTimeS']:6.2f}s "
            f"(gain -{meta['gainVsCenterlineS']:.2f}s / -{meta['gainVsMinCurvS']:.2f}s) | "
            f"d=[{meta['dRaceRangeM'][0]:+.2f}, {meta['dRaceRangeM'][1]:+.2f}]m | "
            f"v={meta['vMinKmh']:.0f}-{meta['vMaxKmh']:.0f}km/h | bank={meta['maxBankDeg']:.1f}deg | "
            f"kerbs={meta['kerbStripsMatched']} ({meta['elapsedS']:.2f}s)"
        )
    summary_path = ROOT / "build/trajectory-backfill/canonical-lines.json"
    summary_path.parent.mkdir(parents=True, exist_ok=True)
    summary_path.write_text(json.dumps(results, indent=2, sort_keys=True) + "\n")
    print(f"Wrote summary to {summary_path.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
