"""Spielberg bespoke venue structures (W2-spielberg, SPB-07).

Generic procedural forms only (no logos, lettering or brand marks):
  * the monumental steel bull sculpture on the infield hill (OSM node 5443064309, tourism=artwork,
    artwork_type=sculpture, 2013): a weathering-steel bull about 15 m tall with gilded horns, standing on a
    low steel arch. Position: the OSM node; heading from the arch on the basemap.at ortho.
  * the wing-roofed steel-and-glass event / media / welcome centre on the start-finish straight (about 92 m long,
    a racing-car rear-wing silhouette): a long, cambered, two-element aerofoil roof on raked steel columns over a
    glazed multi-storey block, at the back of the Start-Ziel grandstand's central bay.

Mesh names (new, Permanent_Spielberg_*):
    Permanent_Spielberg_Bull_Steel  (material WeatheringSteel)
    Permanent_Spielberg_Bull_Gold   (material GoldLeaf)
    Permanent_Spielberg_Wing_Steel  (material Steel)
    Permanent_Spielberg_Wing_Glass  (material GlassDark)
All geometry is deterministic (no randomness).
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np

from ..environment import MeshBuf

BULL_LL = (14.7611031, 47.2232459)   # OSM node 5443064309
# The arch plinth runs NW-SE on the basemap.at ortho (2022, 0.4 m): local +Z (arch span) at 47.8 deg.
BULL_YAW_DEG = 47.8
# The wing-roofed event / media centre: back of the Start-Ziel grandstand's central bay (Overture
# a132ef62-73ab-4512-9255-9a64ff4008b3, 8740 m2), opposite the pit building, centre ~127 m after the control line and
# 45 m beyond the left track edge (ortho). About 92 m long and 20 m deep (published figures). Span along the
# straight (track tangent yaw -74.3 deg); leading edge (local -X) faces the track.
WING_LL = (14.765274, 47.2195694)
WING_YAW_DEG = -74.31
WING = {"width_m": 92.0, "height_m": 25.0, "params": {"chord_m": 20.0, "hall": "tall"}}

# Linear-space PBR factors (glTF baseColorFactor is linear)
_CORTEN = dict(color=(0.20, 0.060, 0.022), rough=0.82, metal=0.35)
_GOLD = dict(color=(1.00, 0.70, 0.28), rough=0.24, metal=1.0)


def _mat(ctx: Any, name: str, kw: dict[str, Any]) -> str:
    if name not in ctx.glb.materials:
        ctx.glb.mat(name, **kw)
    return name


def _ground(ctx: Any, x: float, z: float) -> float:
    f = ctx.terrain_y
    if f is not None:
        y = float(np.asarray(f(np.array([x]), np.array([z]))).reshape(-1)[0])
        if math.isfinite(y):
            return y
    return float(ctx.elev.sample(np.array([x]), np.array([z]))[0])


class _F:
    """Local frame: origin o (x, y, z), yaw: local +Z -> (sin yaw, 0, cos yaw), local +X -> (cos yaw, 0, -sin yaw)."""

    def __init__(self, o: np.ndarray, yaw: float):
        self.o = np.asarray(o, dtype=np.float64)
        self.c, self.s = math.cos(yaw), math.sin(yaw)

    def p(self, lx: float, ly: float, lz: float) -> np.ndarray:
        return np.array([self.o[0] + lx * self.c + lz * self.s, self.o[1] + ly, self.o[2] - lx * self.s + lz * self.c])


def _quad_out(buf: MeshBuf, a, b, c, d, centre, color) -> None:
    """Quad with its normal flipped, if needed, to point away from `centre`."""
    n = np.cross(np.asarray(b) - np.asarray(a), np.asarray(c) - np.asarray(a))
    mid = 0.25 * (np.asarray(a) + np.asarray(b) + np.asarray(c) + np.asarray(d))
    if float(np.dot(n, mid - np.asarray(centre))) < 0:
        a, b, c, d = d, c, b, a
    buf.add_quad(a, b, c, d, color=color)


def _loft(buf: MeshBuf, f: _F, sections: list[tuple[float, float, float, float, float]], segs: int = 14,
          color=(1, 1, 1, 1), cap0: bool = True, cap1: bool = True) -> None:
    """Loft elliptical rings along local Z. sections: (z, half_width_x, half_height_y, centre_y, centre_x)."""
    rings, cents = [], []
    for z, hw, hh, cy, cx in sections:
        ang = np.linspace(0.0, 2 * math.pi, segs, endpoint=False)
        # slightly squared ellipse (superellipse exponent 2.6) reads as plated steel
        ca, sa = np.cos(ang), np.sin(ang)
        e = 2.0 / 2.6
        px = cx + hw * np.sign(ca) * np.abs(ca) ** e
        py = cy + hh * np.sign(sa) * np.abs(sa) ** e
        rings.append([f.p(px[k], py[k], z) for k in range(segs)])
        cents.append(f.p(cx, cy, z))
    for r in range(len(rings) - 1):
        cen = 0.5 * (cents[r] + cents[r + 1])
        for k in range(segs):
            k1 = (k + 1) % segs
            _quad_out(buf, rings[r][k], rings[r][k1], rings[r + 1][k1], rings[r + 1][k], cen, color)
    fwd = np.array([f.s, 0.0, f.c])
    for ri, on, sgn in ((0, cap0, -1.0), (len(rings) - 1, cap1, 1.0)):
        if not on:
            continue
        c = cents[ri]
        for k in range(segs):
            k1 = (k + 1) % segs
            _tri_out(buf, rings[ri][k], rings[ri][k1], c, fwd * sgn, color)


def _tri_out(buf: MeshBuf, a, b, c, out_dir, color) -> None:
    """Triangle whose normal points along out_dir."""
    a, b, c = (np.asarray(v, dtype=np.float64) for v in (a, b, c))
    n = np.cross(b - a, c - a)
    ln = float(np.linalg.norm(n))
    if ln < 1e-9:
        return
    if float(np.dot(n, out_dir)) < 0:
        b, c = c, b
        n = -n
    n = n / ln
    buf.add(np.array([a, b, c]), np.repeat(n[None, :], 3, 0), np.zeros((3, 2)), np.array([0, 1, 2]),
            np.repeat(np.asarray(color, dtype=np.float32)[None, :], 3, 0))


def _bull(ctx: Any, x: float, z: float, yaw: float, scale: float) -> tuple[MeshBuf, MeshBuf]:
    steel, gold = MeshBuf(), MeshBuf()
    k = scale
    rust = (0.92, 0.80, 0.74, 1)
    # Ground: lowest terrain under the arch feet (the sculpture sits on the hill)
    f0 = _F(np.array([x, 0.0, z]), yaw)
    feet = [f0.p(sx * 3.0 * k, 0, sz * 11.5 * k) for sx in (-1, 1) for sz in (-1, 1)]
    gys = [_ground(ctx, float(p[0]), float(p[2])) for p in feet] + [_ground(ctx, x, z)]
    gy = min(gys) - 0.3
    f = _F(np.array([x, gy, z]), yaw)

    # Steel arch plinth: two parabolic ribs (span 23 m, rise 3 m) with cross plates and a deck at the crown.
    span, rise = 23.0 * k, 3.0 * k
    def arch_y(zz: float) -> float:
        return rise * (1.0 - (2.0 * zz / span) ** 2)
    nseg = 12
    for rib_x in (-2.6 * k, 2.6 * k):
        for i in range(nseg):
            z0 = -0.5 * span + span * i / nseg
            z1 = -0.5 * span + span * (i + 1) / nseg
            y0, y1 = arch_y(z0), arch_y(z1)
            # rib = lofted box between two stations (0.7 m wide, 0.9 m deep)
            secs = [(z0, 0.35 * k, 0.45 * k, y0, rib_x), (z1, 0.35 * k, 0.45 * k, y1, rib_x)]
            _loft(steel, f, secs, segs=4, color=rust, cap0=(i == 0), cap1=(i == nseg - 1))
        # feet down to the lowest ground
        for zz in (-0.5 * span, 0.5 * span):
            base = f.p(rib_x, 0.0, zz)
            top = f.p(rib_x, 0.6 * k, zz)
            g = _ground(ctx, float(base[0]), float(base[2])) - 0.4
            steel.add_cylinder(np.array([base[0], g, base[2]]), top, 0.55 * k, 0.55 * k, 6, color=rust)
    for zz in np.linspace(-0.35 * span, 0.35 * span, 7):
        yy = arch_y(float(zz))
        c = f.p(0.0, yy + 0.35 * k, float(zz))
        steel.add_box(c, 5.6 * k, 0.25 * k, 0.6 * k, yaw, color=rust)
    deck_y = arch_y(0.0) + 0.45 * k
    steel.add_box(f.p(0.0, deck_y - 0.15 * k, -0.6 * k), 5.8 * k, 0.3 * k, 12.5 * k, yaw, color=rust)

    y0 = deck_y  # hooves stand on the crown deck
    # Legs (tapered, front pair slightly forward-raked; one fore leg lifted: charging pose)
    legs = [(-1.5, -5.0, 0.0, 0.0), (1.5, -5.2, 0.0, 0.0), (-1.4, 3.6, 0.0, 0.6), (1.4, 3.0, 1.2, 1.8)]
    for lx, lz, lift, fwd in legs:
        foot = f.p(lx * k, y0 + lift * k, (lz + fwd) * k)
        knee = f.p(lx * k, y0 + (2.6 + lift * 0.6) * k, (lz + 0.4 * fwd) * k)
        hip = f.p(lx * 0.9 * k, y0 + 6.2 * k, lz * k)
        steel.add_cylinder(foot, knee, 0.55 * k, 0.62 * k, 8, color=rust)
        steel.add_cylinder(knee, hip, 0.62 * k, 1.05 * k, 8, color=rust)
        steel.add_box(foot + np.array([0, 0.25 * k, 0]), 1.0 * k, 0.5 * k, 1.1 * k, yaw, color=(0.75, 0.66, 0.60, 1))
    # Torso: rump -> hump (shoulders) -> chest
    by = y0 + 6.4 * k
    torso = [(-6.8, 1.0, 1.2, by + 3.0, 0.0), (-6.2, 1.9, 2.2, by + 3.2, 0.0), (-4.6, 2.3, 2.6, by + 3.3, 0.0),
             (-2.0, 2.3, 2.6, by + 3.2, 0.0), (0.6, 2.5, 2.9, by + 3.4, 0.0), (2.6, 2.8, 3.5, by + 3.9, 0.0),
             (4.0, 2.7, 3.5, by + 3.8, 0.0), (5.2, 2.1, 3.0, by + 3.3, 0.0)]
    _loft(steel, f, [(zz * k, a * k, b * k, cy if False else by + (cy - by) * k, cx) for zz, a, b, cy, cx in torso], segs=16, color=rust)
    # Neck and lowered head (charging)
    head = [(5.2, 2.0, 2.8, by + 3.2, 0.0), (6.3, 1.7, 2.2, by + 2.6, 0.0), (7.4, 1.4, 1.7, by + 1.7, 0.0),
            (8.4, 1.1, 1.2, by + 0.9, 0.0), (9.1, 0.8, 0.8, by + 0.5, 0.0), (9.5, 0.5, 0.5, by + 0.4, 0.0)]
    _loft(steel, f, [(zz * k, a * k, b * k, by + (cy - by) * k, cx) for zz, a, b, cy, cx in head], segs=14, color=rust, cap0=False)
    # Tail
    t0 = f.p(0.0, by + 3.6 * k, -6.9 * k)
    t1 = f.p(0.3 * k, by + 1.0 * k, -7.9 * k)
    t2 = f.p(0.5 * k, by - 1.6 * k, -7.7 * k)
    steel.add_cylinder(t0, t1, 0.22 * k, 0.18 * k, 6, color=rust)
    steel.add_cylinder(t1, t2, 0.18 * k, 0.32 * k, 6, color=rust)
    # Gilded horns: out, then forward and up
    for sx in (-1.0, 1.0):
        h0 = f.p(sx * 1.0 * k, by + 2.5 * k, 7.0 * k)
        h1 = f.p(sx * 2.5 * k, by + 3.1 * k, 7.3 * k)
        h2 = f.p(sx * 3.2 * k, by + 4.3 * k, 8.1 * k)
        h3 = f.p(sx * 3.0 * k, by + 5.4 * k, 9.0 * k)
        gold.add_cylinder(h0, h1, 0.55 * k, 0.42 * k, 10, color=(1, 1, 1, 1))
        gold.add_cylinder(h1, h2, 0.42 * k, 0.28 * k, 10, color=(1, 1, 1, 1))
        gold.add_cylinder(h2, h3, 0.28 * k, 0.06 * k, 10, color=(1, 1, 1, 1))
    return steel, gold


def _wing(ctx: Any, x: float, z: float, yaw: float, e: dict[str, Any]) -> tuple[MeshBuf, MeshBuf]:
    """Cambered two-element aerofoil roof on raked columns (a rear-wing silhouette), local +Z along the span."""
    prm = e.get("params") or {}
    length = float(e.get("width_m", 90.0))          # span along local Z
    chord = float(prm.get("chord_m", 26.0))          # main element chord (local X)
    clr = float(e.get("height_m", 16.0))             # underside height at the leading edge
    steel, glass = MeshBuf(), MeshBuf()
    col = (0.90, 0.91, 0.93, 1)
    gy = min(_ground(ctx, float(px), float(pz)) for px, pz in (
        (x + dx * math.cos(yaw) + dz * math.sin(yaw), z - dx * math.sin(yaw) + dz * math.cos(yaw))
        for dx in (-0.5 * chord, 0.5 * chord) for dz in (-0.5 * length, 0.0, 0.5 * length)))
    f = _F(np.array([x, gy, z]), yaw)
    nz = 18

    def foil(xc: float, ch: float, base_y: float, aoa: float, camber: float, thick: float, buf: MeshBuf) -> None:
        # chordwise profile points (upper and lower), rotated by aoa about the leading edge
        u = np.linspace(0.0, 1.0, 9)
        yc = camber * 4.0 * u * (1 - u)
        yt = thick * (1.4845 * np.sqrt(u) - 0.63 * u - 1.758 * u ** 2 + 1.4215 * u ** 3 - 0.5075 * u ** 4)
        ca, sa = math.cos(aoa), math.sin(aoa)
        up = [(xc + (uu * ch) * ca - (c + t) * sa, base_y + (uu * ch) * sa + (c + t) * ca) for uu, c, t in zip(u, yc, yt)]
        lo = [(xc + (uu * ch) * ca - (c - t) * sa, base_y + (uu * ch) * sa + (c - t) * ca) for uu, c, t in zip(u, yc, yt)]
        prof = up + lo[::-1][1:-1]
        cx = float(np.mean([p[0] for p in prof]))
        cy = float(np.mean([p[1] for p in prof]))
        for i in range(nz):
            z0 = -0.5 * length + length * i / nz
            z1 = -0.5 * length + length * (i + 1) / nz
            # gentle spanwise sweep-up toward the tips (end-plate effect)
            lift0 = 1.8 * (2 * z0 / length) ** 2
            lift1 = 1.8 * (2 * z1 / length) ** 2
            for j in range(len(prof)):
                a0, a1 = prof[j], prof[(j + 1) % len(prof)]
                p00 = f.p(a0[0], a0[1] + lift0, z0)
                p01 = f.p(a1[0], a1[1] + lift0, z0)
                p11 = f.p(a1[0], a1[1] + lift1, z1)
                p10 = f.p(a0[0], a0[1] + lift1, z1)
                _quad_out(buf, p00, p01, p11, p10, f.p(cx, cy + 0.5 * (lift0 + lift1), 0.5 * (z0 + z1)), col)

    foil(-0.5 * chord, chord, clr, math.radians(-7.0), 1.6, 1.1, steel)
    foil(0.5 * chord - 2.0, 0.42 * chord, clr + 4.5, math.radians(-24.0), 0.8, 0.5, steel)
    # End plates
    for sz in (-1.0, 1.0):
        zz = sz * (0.5 * length + 0.4)
        a = f.p(-0.5 * chord - 1.0, clr - 2.0, zz)
        b = f.p(0.5 * chord + 3.0, clr - 2.0, zz)
        c = f.p(0.5 * chord + 3.0, clr + 11.0, zz)
        d = f.p(-0.5 * chord - 1.0, clr + 6.0, zz)
        _quad_out(steel, a, b, c, d, f.p(0, clr + 3, 0), col)
        _quad_out(steel, d, c, b, a, f.p(0, clr + 3, zz * 2.0), col)
    # Raked columns
    for zz in np.linspace(-0.4 * length, 0.4 * length, 5):
        for xx in (-0.25 * chord, 0.2 * chord):
            top = f.p(xx, clr - 0.5, float(zz))
            bot = f.p(xx - 2.0, 0.0, float(zz))
            g = _ground(ctx, float(bot[0]), float(bot[2])) - 0.3
            steel.add_cylinder(np.array([bot[0], g, bot[2]]), top, 0.8, 0.55, 10, color=(0.80, 0.82, 0.85, 1))
    # Glazed hall under the main element: single storey, or ("tall") the full multi-storey glass block
    hall_h = (clr - 1.2) if prm.get("hall") == "tall" else max(4.0, min(7.0, clr - 6.0))
    glass.add_box(f.p(-0.05 * chord, 0.5 * hall_h, 0.0), 0.62 * chord, hall_h + 0.6, 0.72 * length, yaw, color=(1, 1, 1, 1))
    return steel, glass


def build(ctx: Any) -> None:
    """Both forms are placed from the constants above (real positions, see the module docstring). They are not
    declared in circuits/spielberg.json landmarks[], because landmarks.py builds every landmarks[] entry itself."""
    x, z = ctx.frame.lonlat_to_xz(*BULL_LL)
    steel, gold = _bull(ctx, float(x), float(z), math.radians(BULL_YAW_DEG), 1.0)
    ctx.emit("Permanent_Spielberg_Bull_Steel", steel, _mat(ctx, "WeatheringSteel", _CORTEN))
    ctx.emit("Permanent_Spielberg_Bull_Gold", gold, _mat(ctx, "GoldLeaf", _GOLD))
    ctx.state["bull_xz"] = (float(x), float(z))

    x, z = ctx.frame.lonlat_to_xz(*WING_LL)
    steel, glass = _wing(ctx, float(x), float(z), math.radians(WING_YAW_DEG), WING)
    ctx.emit("Permanent_Spielberg_Wing_Steel", steel, "Steel")
    ctx.emit("Permanent_Spielberg_Wing_Glass", glass, "GlassDark")
    ctx.state["wing_xz"] = (float(x), float(z))
