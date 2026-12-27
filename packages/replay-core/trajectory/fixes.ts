import { angle, clamp, ease, lerp, rad, same, wrap, type GeoPoint, type PositionSample } from "./types";

export interface Point {
  x: number;
  y: number;
}
export const sub = (a: Point, b: Point) => ({ x: a.x - b.x, y: a.y - b.y });
export const len = (v: Point) => Math.hypot(v.x, v.y);
export const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y;
export const blend = (a: Point, b: Point, t: number) => ({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) });
export function plane(origin: GeoPoint, ellipsoid = false) {
  const lat = origin.latitude * rad,
    f = 1 - 0.0066943799901413165 * Math.sin(lat) ** 2;
  const north = ellipsoid ? (6335439.32729282 * rad) / f ** 1.5 : 111320;
  const east = (ellipsoid ? (6378137 * rad) / Math.sqrt(f) : 111320) * Math.cos(lat);
  return {
    east,
    north,
    xy: (p: GeoPoint) => ({
      x: angle(p.longitude - origin.longitude) * east,
      y: (p.latitude - origin.latitude) * north,
    }),
  };
}

export function arc(a: Point, b: Point, incoming: Point, outgoing: Point, t: number) {
  const v = sub(b, a),
    l = len(v),
    p = blend(a, b, t);
  if (l <= 0.01 || t <= 0 || t >= 1) return p;
  const normal = { x: -v.y, y: v.x };
  const turn = (w: Point) =>
    dot(v, w) <= 0 ? 0 : clamp((Math.atan2(dot(normal, w), dot(v, w)) * l) / (l + len(w)), -0.95, 0.95);
  const left = turn(incoming),
    right = turn(outgoing);
  if (left * right >= 0) return p;
  const bend = Math.sign(left) * Math.min(Math.abs(left), Math.abs(right)) * t * (1 - t);
  return { x: p.x + normal.x * bend, y: p.y + normal.y * bend };
}

/** Recover only long, consistently quantized series. Integrate the whole series
 * before interpolation so buffered timestamps can't introduce stop-start motion. */
export function recoverSparseFixes(samples: PositionSample[], circuit: GeoPoint[]) {
  if (samples.length < 30 || circuit.length < 4) return samples;
  const origin = circuit[0],
    { xy, east, north } = plane(origin);
  const points = [xy(origin)],
    stations = [0];
  let length = 0,
    output = samples;
  const anchors: number[] = [];
  function recover() {
    const first = anchors[0],
      last = anchors[anchors.length - 1];
    if (
      anchors.length < 6 ||
      last - first < 3 * (anchors.length - 1) ||
      samples[last].time - samples[first].time < 12
    )
      return;
    if (!length)
      for (let i = 1; i <= circuit.length; i++) {
        const p = xy(circuit[i % circuit.length]),
          step = len(sub(p, points[points.length - 1]));
        if (step < 0.01) continue;
        if (step > 500) {
          length = -1;
          return;
        }
        points.push(p);
        stations.push((length += step));
      }
    if (length <= 500) return;
    const distances = [0],
      offsets: number[] = [];
    let previous = 0,
      originS = 0,
      direction = 0,
      total = 0;
    for (const i of anchors) {
      const fix = xy(samples[i]);
      let best = 484,
        station = NaN,
        d = 0;
      for (let j = 1; j < points.length; j++) {
        const a = points[j - 1],
          v = sub(points[j], a),
          delta = sub(fix, a);
        const t = clamp(dot(delta, v) / dot(v, v), 0, 1),
          error = sub(fix, blend(a, points[j], t));
        if (dot(error, error) >= best) continue;
        best = dot(error, error);
        station = lerp(stations[j - 1], stations[j], t);
        d = (v.y * error.x - v.x * error.y) / len(v);
      }
      if (!Number.isFinite(station)) return;
      if (i === first) originS = station;
      else {
        let delta = station - previous;
        delta -= Math.round(delta / length) * length;
        direction ||= Math.sign(delta);
        if (direction * delta < 1 || direction * delta > 500) return;
        distances.push((total += Math.abs(delta)));
      }
      offsets.push(d);
      previous = station;
    }
    const speedS = [0];
    let integrated = 0;
    for (let i = first; i < last; i++) {
      const a = samples[i],
        b = samples[i + 1];
      speedS.push((integrated += (((a.speedKPH ?? 0) + (b.speedKPH ?? 0)) * (b.time - a.time)) / 7.2));
    }
    const scale = total / integrated;
    if (integrated <= 10 || scale < 0.86 || scale > 1.14) return;
    function at(s: number, offset = 0) {
      const u = (((originS + direction * s) % length) + length) % length;
      let lo = 0,
        hi = stations.length - 1;
      while (hi - lo > 1) {
        const mid = (hi + lo) >>> 1;
        if (stations[mid] <= u) lo = mid;
        else hi = mid;
      }
      const v = sub(points[hi], points[lo]),
        span = stations[hi] - stations[lo];
      const p = blend(points[lo], points[hi], (u - stations[lo]) / span);
      return { x: p.x + (offset * v.y) / span, y: p.y - (offset * v.x) / span };
    }
    if (output === samples) output = samples.slice();
    for (let i = first + 1, k = 0; i < last; i++) {
      const s = speedS[i - first] * scale;
      while (k < distances.length - 2 && distances[k + 1] < s) k++;
      const d = lerp(offsets[k], offsets[k + 1], ease((s - distances[k]) / (distances[k + 1] - distances[k])));
      const p = at(s, d),
        v = sub(at(s + 3), at(s - 3));
      output[i] = {
        ...samples[i],
        latitude: origin.latitude + p.y / north,
        longitude: angle(origin.longitude + p.x / east),
        heading: wrap(Math.atan2(v.x, v.y) / rad),
      };
    }
  }
  function flush() {
    recover();
    anchors.length = 0;
  }
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1],
      b = samples[i],
      dt = b.time - a.time;
    if (
      dt < 0.001 ||
      dt > 2 ||
      (a.speedKPH ?? 0) < 36 ||
      (b.speedKPH ?? 0) < 36 ||
      a.speedKPH! > 360 ||
      b.speedKPH! > 360
    )
      flush();
    else if (same(a, b)) {
      if (!anchors.length) anchors.push(i - 1);
    } else if (anchors.length) {
      if (b.time - samples[anchors[anchors.length - 1]].time > 10) {
        flush();
        continue;
      }
      anchors.push(i);
      if (b.time - samples[anchors[0]].time > 100 || i - anchors[anchors.length - 5] === 4) flush();
    }
  }
  flush();
  return output;
}

/** Mutate the working coordinates only. The source telemetry is immutable. */
export function playbackPoints(p: Point[], s: PositionSample[]) {
  const delta = (i: number) => sub(p[i + 1], p[i]);
  const dt = (i: number, j = i + 1) => s[j].time - s[i].time;
  const moving = (i: number) =>
    dt(i) <= 1 && Math.min(s[i].speedKPH ?? 0, s[i + 1].speedKPH ?? 0) > 10 && len(delta(i)) > 0.001;
  for (let i = 1; i + 3 < p.length; i++) {
    if (!moving(i - 1) || (s[i].speedKPH ?? 0) <= 36) continue;
    const speed = s[i].speedKPH! / 3.6,
      v = delta(i),
      inc = delta(i - 1),
      l = len(v);
    if (
      l >= 0.12 * speed * dt(i) &&
      l <= 1.65 * speed * dt(i) + 1 &&
      !(len(inc) > 0.5 && l > 1.5 && dot(inc, v) < 0.55 * len(inc) * l)
    )
      continue;
    for (let j = i + 2; j < Math.min(i + 10, p.length - 1); j++) {
      const elapsed = dt(i, j);
      if (elapsed > 2 || (s[j - 1].speedKPH ?? 0) <= 10) break;
      if (!moving(j)) continue;
      const chord = sub(p[j], p[i]),
        exit = delta(j),
        d = len(chord);
      const ratio = d / (0.5 * (speed + s[j].speedKPH! / 3.6) * elapsed);
      if (
        ratio < 0.76 ||
        ratio > 1.24 ||
        d > 110 * elapsed ||
        dot(inc, chord) <= 0.72 * len(inc) * d ||
        dot(exit, chord) <= 0.72 * len(exit) * d
      )
        continue;
      for (let k = i + 1; k < j; k++) p[k] = arc(p[i], p[j], inc, exit, dt(i, k) / elapsed);
      i = j - 1;
      break;
    }
  }
  for (let i = 1; i + 2 < p.length; i++) {
    const speed = (s[i].speedKPH ?? 0) / 3.6;
    if (!moving(i - 1) || dt(i) > 1 || speed <= 3 || (s[i + 1].speedKPH ?? 0) <= 10) continue;
    const before = delta(i - 1),
      step = delta(i),
      forward = (v: Point) => dot(v, before) / len(before);
    if (len(step) < Math.min(1, 0.15 * speed * dt(i)) && moving(i + 1) && forward(delta(i + 1)) > 0) {
      p[i + 1] = blend(p[i], p[i + 2], dt(i) / dt(i, i + 2));
      continue;
    }
    if (forward(step) >= -0.5 * len(step)) continue;
    let start = 0,
      end = 0,
      duration = 6;
    for (let a = i - 1; i - a <= 32 && dt(a, i + 2) <= duration; a--) {
      for (let b = i + 2; b < Math.min(i + 33, p.length); b++) {
        if (dt(a, b) > duration || !moving(b - 1)) break;
        const exit = delta(b - 1),
          v = sub(p[b], p[a]);
        if (
          forward(exit) <= 0.5 * len(exit) ||
          forward(v) < 0.3 * speed * dt(a, b) ||
          forward(v) <= 0.75 * len(v) ||
          len(v) > 110 * dt(a, b) ||
          (b + 1 < p.length && moving(b) && len(delta(b)) > 180 * dt(b))
        )
          continue;
        duration = dt(a, b);
        start = a;
        end = b;
        break;
      }
      if (!a || !moving(a - 1) || forward(delta(a - 1)) <= 0) break;
    }
    for (let j = start + 1; j < end; j++) p[j] = blend(p[start], p[end], dt(start, j) / duration);
  }
}
