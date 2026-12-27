import { arc, blend, dot, len, sub, type Point } from "./fixes";
import { clamp } from "./types";

// Row-major 3 × 3 covariance matrices. Using double precision throughout is
// important here, especially near the start of runs with very short intervals.
function trans(a: number[]) {
  return [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
}
function mul(a: number[], b: number[]) {
  const out = new Array<number>(b.length),
    cols = b.length / 3;
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < cols; j++) {
      out[i * cols + j] = a[3 * i] * b[j] + a[3 * i + 1] * b[cols + j] + a[3 * i + 2] * b[2 * cols + j];
    }
  return out;
}
function inverse([a, b, c, d, e, f, g, h, i]: number[]) {
  const adj = [
    e * i - f * h,
    c * h - b * i,
    b * f - c * e,
    f * g - d * i,
    a * i - c * g,
    c * d - a * f,
    d * h - e * g,
    b * g - a * h,
    a * e - b * d,
  ];
  const det = a * adj[0] + b * adj[3] + c * adj[6];
  return Number.isFinite(det) && Math.abs(det) > 1e-18 ? adj.map((v) => v / det) : null;
}
const transition = (t: number) => [1, t, (t * t) / 2, 0, 1, t, 0, 0, 1];

export function rtsSmoothArcLength(times: number[], distance: number[], speed: number[]) {
  const n = times.length,
    total = distance[n - 1] - distance[0];
  let integral = 0,
    valid = 0;
  for (let i = 1; i < n; i++)
    if (Number.isFinite(speed[i] + speed[i - 1])) {
      integral += (speed[i] + speed[i - 1]) * 0.5 * (times[i] - times[i - 1]);
      valid++;
    }
  if (
    n < 3 ||
    total <= 0.1 ||
    valid < Math.floor((3 * (n - 1)) / 4) ||
    integral <= 1 ||
    total / integral < 0.82 ||
    total / integral > 1.18
  )
    return distance;
  const dt = (i: number) => Math.max(0.001, times[i] - times[i - 1]);
  const filtered = [[distance[0], Number.isFinite(speed[0]) ? speed[0] : (distance[1] - distance[0]) / dt(1), 0]];
  const covariance = [[0.25, 0, 0, 0, 1, 0, 0, 0, 25]];
  const prediction: number[][] = [],
    prior: number[][] = [];
  for (let i = 1; i < n; i++) {
    const t = dt(i),
      f = transition(t);
    const q = [
      t ** 5 / 20,
      t ** 4 / 8,
      t ** 3 / 6,
      t ** 4 / 8,
      t ** 3 / 3,
      (t * t) / 2,
      t ** 3 / 6,
      (t * t) / 2,
      t,
    ];
    const xp = (prediction[i] = mul(f, filtered[i - 1]));
    const pp = (prior[i] = mul(mul(f, covariance[i - 1]), trans(f)).map((v, j) => v + 1225 * q[j]));
    const x = xp.slice(),
      p = pp.slice();
    for (let axis = 0; axis <= 1; axis++) {
      const residual = (axis ? speed[i] : distance[i]) - x[axis];
      if (!Number.isFinite(residual)) continue;
      const sigma = (axis ? 0.7 : 3) * Math.max(1, Math.abs(residual) / (axis ? 4 : 5));
      const variance = p[4 * axis] + sigma * sigma;
      const row = p.slice(axis * 3, axis * 3 + 3);
      for (let j = 0; j < 3; j++) {
        const gain = p[j * 3 + axis] / variance;
        x[j] += gain * residual;
        for (let k = 0; k < 3; k++) p[j * 3 + k] -= gain * row[k];
      }
    }
    filtered.push(x);
    covariance.push(trans(p).map((v, j) => 0.5 * (v + p[j])));
  }
  for (let i = n - 2; i >= 0; i--) {
    const inv = inverse(prior[i + 1]);
    if (!inv) continue;
    const gain = mul(mul(covariance[i], trans(transition(dt(i + 1)))), inv);
    const correction = mul(
      gain,
      filtered[i + 1].map((v, j) => v - prediction[i + 1][j]),
    );
    filtered[i] = filtered[i].map((v, j) => v + correction[j]);
  }
  const out = distance.slice();
  for (let i = 1; i < n - 1; i++) out[i] = clamp(filtered[i][0], out[i - 1], out[n - 1]);
  return out;
}

/** Factor A = U' U, then solve both axes in place. A[i,i+d] is at i*6+d. */
export function solveBandedSPD(a: Float64Array, x: Float64Array, y: Float64Array) {
  const n = x.length;
  for (let i = 0; i < n; i++) {
    const row = i * 6,
      end = Math.min(5, n - i - 1);
    if (!Number.isFinite(a[row]) || a[row] <= 1e-15) return false;
    a[row] = Math.sqrt(a[row]);
    x[i] /= a[row];
    y[i] /= a[row];
    for (let j = 1; j <= end; j++) {
      const u = (a[row + j] /= a[row]);
      x[i + j] -= x[i] * u;
      y[i + j] -= y[i] * u;
    }
    for (let j = 1; j <= end; j++)
      for (let k = j; k <= end; k++) {
        a[(i + j) * 6 + k - j] -= a[row + j] * a[row + k];
      }
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = 1; j <= Math.min(5, n - i - 1); j++) {
      x[i] -= a[i * 6 + j] * x[i + j];
      y[i] -= a[i * 6 + j] * y[i + j];
    }
    x[i] /= a[i * 6];
    y[i] /= a[i * 6];
  }
  return true;
}

export function basis(t: number) {
  const a = (x: number) => x ** 5 / 120;
  const b = (x: number) => (-5 * x ** 5 + 5 * x ** 4 + 10 * x ** 3 + 10 * x * x + 5 * x + 1) / 120;
  const c = (x: number) => (10 * x ** 5 - 20 * x ** 4 - 20 * x ** 3 + 20 * x * x + 50 * x + 26) / 120;
  return [a(1 - t), b(1 - t), c(1 - t), c(t), b(t), a(t)];
}
export function derivative(t: number) {
  const a = (x: number) => x ** 4 / 24;
  const b = (x: number) => (-5 * x ** 4 + 4 * x ** 3 + 6 * x * x + 4 * x + 1) / 24;
  const c = (x: number) => (10 * x ** 4 - 16 * x ** 3 - 12 * x * x + 8 * x + 10) / 24;
  return [-a(1 - t), -b(1 - t), -c(1 - t), c(t), b(t), a(t)];
}
export function reflected(p: Float64Array, i: number, axis: number) {
  const n = p.length / 4 - 1;
  if (i < 0) return 2 * p[axis] - p[axis - 4 * i];
  if (i > n) return 2 * p[4 * n + axis] - p[4 * (2 * n - i) + axis];
  return p[4 * i + axis];
}

export function fit(
  times: number[],
  xy: Point[],
  distances: number[],
  speed: number[],
  start: number,
  optimized: boolean,
) {
  const last = times.length - 1,
    n = Math.max(4, Math.ceil(times[last] / 0.2)),
    h = times[last] / n;
  let seg = 0;
  const points = optimized
    ? xy
    : rtsSmoothArcLength(times, distances, speed).map((s) => {
        while (seg < last - 1 && distances[seg + 1] < s) seg++;
        return arc(
          xy[seg],
          xy[seg + 1],
          sub(xy[seg], xy[Math.max(0, seg - 1)]),
          sub(xy[Math.min(last, seg + 2)], xy[seg + 1]),
          (s - distances[seg]) / (distances[seg + 1] - distances[seg]),
        );
      });
  const upper = new Float64Array(6 * (n + 1)),
    x = new Float64Array(n + 1),
    y = new Float64Array(n + 1);
  function add(i: number, coefficients: number[], weight: number, vx = 0, vy = 0) {
    for (let j = 0; j < coefficients.length; j++) {
      const row = i + j,
        w = coefficients[j] * weight;
      x[row] += w * vx;
      y[row] += w * vy;
      for (let k = j; k < coefficients.length; k++) upper[row * 6 + k - j] += w * coefficients[k];
    }
  }
  for (let k = 0; k <= last; k++) {
    const p = points[k],
      a = sub(p, points[Math.max(0, k - 1)]),
      b = sub(points[Math.min(last, k + 1)], p);
    const curv =
      Math.min(len(a), len(b)) <= 0.2
        ? 0
        : Math.abs(Math.atan2(a.x * b.y - a.y * b.x, dot(a, b))) / Math.max(0.5, 0.5 * (len(a) + len(b)));
    const weight =
      k === 0 || k === last ? 1e4 : optimized ? 60 + Math.min(220, curv * 1000) : 1 + Math.min(4, curv * 55);
    const u = Math.min(n - 1e-9, times[k] / h),
      i = Math.floor(u),
      w = basis(u - i);
    if (i >= 2 && i + 3 <= n) add(i - 2, w, weight, p.x, p.y);
    else {
      // Substitute the point-reflected control indices before forming A'A.
      const first = Math.max(0, i - 2),
        row = Array(Math.min(n, i + 3) - first + 1).fill(0);
      w.forEach((v, j) => {
        const index = i + j - 2,
          edge = clamp(index, 0, n);
        row[edge - first] += 2 * v;
        row[2 * edge - index - first] -= v;
      });
      add(first, row, weight, p.x, p.y);
    }
  }
  for (const i of [0, last - 1]) {
    const dt = times[i + 1] - times[i],
      d = sub(points[i + 1], points[i]);
    if (dt <= 0.0001 || len(d) > 110 * dt) continue;
    add(
      i ? n - 2 : 0,
      (i ? [-1, -10, 11] : [-11, 10, 1]).map((v) => v / (12 * h)),
      200 * h * h,
      d.x / dt,
      d.y / dt,
    );
  }
  const jerk = (optimized ? 8e-6 : 0.0025) / h ** 5,
    snap = (optimized ? 2.5e-7 : 0.00006) / h ** 7;
  for (let i = 0; i <= n - 3; i++) add(i, [-1, 3, -3, 1], jerk);
  for (let i = 0; i <= n - 4; i++) add(i, [1, -4, 6, -4, 1], snap);
  for (let i = 0; i <= n; i++) upper[6 * i] += 1e-8;
  const solved = solveBandedSPD(upper, x, y),
    p = new Float64Array(4 * (n + 1));
  seg = 0;
  for (let i = 0; i <= n; i++) {
    if (solved && i && i < n) {
      p[i * 4] = x[i];
      p[i * 4 + 1] = y[i];
      continue;
    }
    const t = i === n ? times[last] : i * h;
    while (seg < last - 1 && times[seg + 1] < t) seg++;
    const v = blend(points[seg], points[seg + 1], (t - times[seg]) / (times[seg + 1] - times[seg]));
    p[i * 4] = v.x;
    p[i * 4 + 1] = v.y;
  }
  constrain(p, h, start, distances[last], optimized);
  return p;
}

function constrain(p: Float64Array, h: number, start: number, distance: number, optimized: boolean) {
  const n = p.length / 4 - 1;
  if (!optimized)
    for (let pass = 0; pass < 256; pass++) {
      let changed = false;
      for (let k = 1; k < n; k++) {
        const i = 4 * (pass % 2 ? n - k : k);
        let tx = p[i + 4] - p[i - 4],
          ty = p[i + 5] - p[i - 3];
        const length = Math.max(1e-6, Math.sqrt(tx * tx + ty * ty));
        tx /= length;
        ty /= length;
        const ax = (p[i + 4] + p[i - 4] - 2 * p[i]) / (h * h),
          ay = (p[i + 5] + p[i - 3] - 2 * p[i + 1]) / (h * h);
        const along = tx * ax + ty * ay;
        const usage =
          (along / (along < 0 ? 50 : 18)) ** 2 + ((ax - tx * along) ** 2 + (ay - ty * along) ** 2) / 3025;
        if (usage > 1.0001) {
          const factor = 0.5 * h * h * (1 - 1 / Math.sqrt(usage));
          p[i] += factor * ax;
          p[i + 1] += factor * ay;
          changed = true;
        }
        const j = pass % 2 ? i + 4 : i - 4,
          dx = p[i] - p[j],
          dy = p[i + 1] - p[j + 1];
        if (dx * dx + dy * dy > (110 * h) ** 2) {
          const scale = (110 * h) / Math.sqrt(dx * dx + dy * dy);
          p[i] = p[j] + dx * scale;
          p[i + 1] = p[j + 1] + dy * scale;
          changed = true;
        }
      }
      if (!changed) break;
    }
  const step = (i: number) => Math.hypot(p[4 * i] - p[4 * i - 4], p[4 * i + 1] - p[4 * i - 3]);
  for (let i = 1; i <= n; i++) p[4 * i + 2] = p[4 * i - 2] + step(i);
  const scale = Math.min(1, distance / Math.max(1e-6, p[4 * n + 2]));
  const velocity = (i: number, axis: number) =>
    (-reflected(p, i - 2, axis) -
      10 * reflected(p, i - 1, axis) +
      10 * reflected(p, i + 1, axis) +
      reflected(p, i + 2, axis)) /
    24;
  const raw = new Float64Array(n + 1);
  let heading = 0,
    moving = false;
  for (let i = 0; i <= n; i++) {
    p[4 * i + 2] = start + p[4 * i + 2] * scale;
    const vx = velocity(i, 0),
      vy = velocity(i, 1);
    if (vx * vx + vy * vy > 1e-6) {
      const a = Math.atan2(vx, vy);
      if (!moving) {
        raw.fill(a, 0, i);
        for (let k = 0; k < i; k++) p[4 * k + 3] = a;
        heading = a;
        moving = true;
      }
      heading += Math.atan2(Math.sin(a - heading), Math.cos(a - heading));
    }
    raw[i] = p[4 * i + 3] = heading;
  }
  for (let pass = 0; pass < (optimized ? 1 : 2); pass++) {
    let left = p[3];
    for (let i = 1; i < n; i++) {
      const current = p[4 * i + 3];
      p[4 * i + 3] = (left + 2 * current + p[4 * i + 7]) * 0.25;
      left = current;
    }
  }
  for (let i = 1; i <= n; i++) {
    const old = p[4 * i - 1],
      limit = h * Math.min(2.4, 62 / Math.max(1, step(i) / h)),
      slip = optimized ? 0.12 : 0.24;
    const a = optimized ? p[4 * i + 3] : clamp(p[4 * i + 3], old - limit, old + limit);
    p[4 * i + 3] = clamp(a, raw[i] - slip, raw[i] + slip);
  }
}
