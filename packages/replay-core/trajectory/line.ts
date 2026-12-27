import { sampleRoad } from "../road";
import type { Track } from "../types";
import { clamp, lerp } from "./types";

export function readRacingLine(bytes: Uint8Array, count: number) {
  if (bytes.byteLength !== count * 20) throw new Error("Invalid racing line station count");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Array.from({ length: count }, (_, i) => {
    const [offset, min, max, speed, curvature] = Array.from({ length: 5 }, (_, j) =>
      view.getFloat32(i * 20 + j * 4, true),
    );
    if (![offset, min, max, speed, curvature].every(Number.isFinite) || min > max)
      throw new Error("Invalid racing line station");
    return { offset, min, max, speed, curvature };
  });
}

/** Periodic minimum-curvature box QP. Hold saturated knots fixed in each CG
 * solve, then release any bound with a dual residual pointing inward. */
export function solveLine(curvature: number[], min: number[], max: number[], spacing: number) {
  const n = curvature.length,
    vec = () => new Float64Array(n),
    x = vec();
  if (
    n < 3 ||
    min.length !== n ||
    max.length !== n ||
    !(spacing > 0) ||
    !curvature.every(Number.isFinite) ||
    !min.every(Number.isFinite) ||
    !max.every(Number.isFinite)
  )
    return x;
  const bend = curvature.map((v) => clamp(v * spacing, -0.65, 0.65));
  const diag = bend.map((v) => 0.5 * v * v - 2),
    c = bend.map((v) => spacing * v);
  const lo = min.map((v, i) => Math.min(v, max[i])),
    hi = max.map((v, i) => Math.max(v, min[i]));
  const rhs = c.map((v, i) => -(c[(i + n - 1) % n] + diag[i] * v + c[(i + 1) % n] - 0.025 * v));
  const inv = diag.map((v) => 1 / (2 + v * v + 0.16 + 0.0005)),
    mx = vec();
  function apply(v: Float64Array, out: Float64Array) {
    for (let i = 0; i < n; i++) mx[i] = v[(i + n - 1) % n] + diag[i] * v[i] + v[(i + 1) % n];
    for (let i = 0; i < n; i++) {
      const a = (i + n - 1) % n,
        b = (i + 1) % n;
      out[i] = mx[a] + diag[i] * mx[i] + mx[b] + 0.08 * (2 * v[i] - v[a] - v[b]) + 0.0005 * v[i];
    }
  }
  const fixed = new Int8Array(n),
    hx = vec(),
    p = vec(),
    r = vec(),
    hp = vec();
  for (let i = 0; i < n; i++) x[i] = clamp(0, lo[i], hi[i]);
  for (let pass = 0; pass < 32; pass++) {
    apply(x, hx);
    let rz = 0;
    for (let i = 0; i < n; i++) {
      r[i] = fixed[i] ? 0 : rhs[i] - hx[i];
      p[i] = r[i] * inv[i];
      rz += p[i] * r[i];
    }
    for (let step = 0; step < Math.min(800, Math.max(240, 5 * n)); step++) {
      apply(p, hp);
      let php = 0;
      for (let i = 0; i < n; i++) php += p[i] * hp[i];
      if (php <= 1e-24) break;
      const alpha = rz / php;
      let next = 0,
        residual = 0;
      for (let i = 0; i < n; i++)
        if (!fixed[i]) {
          x[i] += alpha * p[i];
          r[i] -= alpha * hp[i];
          next += r[i] * r[i] * inv[i];
          residual = Math.max(residual, Math.abs(r[i]));
        }
      if (residual < 1e-11) break;
      for (let i = 0; i < n; i++) p[i] = r[i] * inv[i] + (p[i] * next) / Math.max(1e-30, rz);
      rz = next;
    }
    let changed = false;
    for (let i = 0; i < n; i++)
      if (!fixed[i] && (x[i] < lo[i] || x[i] > hi[i])) {
        fixed[i] = x[i] < lo[i] ? -1 : 1;
        x[i] = clamp(x[i], lo[i], hi[i]);
        changed = true;
      }
    if (changed) continue;
    apply(x, hx);
    for (let i = 0; i < n; i++)
      if (fixed[i] * (hx[i] - rhs[i]) > 1e-9) {
        fixed[i] = 0;
        changed = true;
      }
    if (!changed) break;
  }
  return x;
}

export function withRacingLine(track: Track): Track {
  if (track.lineSHA256 || track.points.some((p) => p.line)) return track;
  const n = track.points.length,
    knots = Math.max(3, Math.floor(n / 3)),
    stride = n / knots;
  const radius = Math.ceil(2 * stride) + 1,
    k = [],
    limits = [];
  for (let i = 0; i < knots; i++) {
    const j = Math.round(i * stride) % n;
    k.push(sampleRoad(track, track.points[j].s).curvature);
    let width = Infinity;
    for (let d = -radius; d <= radius; d++) width = Math.min(width, track.points[(j + d + n * 2) % n].halfWidth);
    limits.push(Math.max(0, width - 1.3));
  }
  const offsets = solveLine(
    k,
    limits.map((v) => -v),
    limits,
    track.length / knots,
  );
  return {
    ...track,
    points: track.points.map((p, i) => {
      const u = i / stride,
        j = Math.floor(u);
      return { ...p, line: lerp(offsets[j], offsets[(j + 1) % knots], u - j) };
    }),
  };
}
