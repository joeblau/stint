import { CONTACT_BYTES, DETAIL_BYTES, POSE_BYTES, TELEMETRY_BYTES, US } from "./wire";
import type { PositionSample, Recording } from "../trajectory/types";

export const STEP = 100_000;
export const PADDING = 11;
export const CHUNK = 30 * US;
export const micros = (seconds: number) => Math.round(seconds * US);

export function after(samples: PositionSample[], us: number) {
  let low = 0, high = samples.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (micros(samples[mid].time) <= us) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function encodeTelemetry(recordings: Recording[], start: number, end: number) {
  const offsets = [0];
  const ranges = recordings.map(({ samples }) => {
    const a = Math.max(0, Math.min(samples.length - 2, after(samples, start - US) - 1));
    const b = Math.max(a + 2, Math.min(samples.length, after(samples, end + US) + 1));
    offsets.push(offsets.at(-1)! + b - a);
    return samples.slice(a, b);
  });
  const table = 4 * offsets.length;
  const view = new DataView(new ArrayBuffer(table + TELEMETRY_BYTES * offsets.at(-1)!));
  offsets.forEach((offset, i) => view.setUint32(i * 4, offset, true));
  let offset = table;
  for (const recording of ranges) {
    let previous = -1;
    for (const sample of recording) {
      const us = micros(sample.time);
      if (us <= previous) throw new Error("Coincident telemetry timestamps.");
      previous = us;
      view.setFloat64(offset, us, true);
      view.setFloat32(offset + 8, sample.speedKPH ?? NaN, true);
      view.setFloat32(offset + 12, sample.throttle ?? NaN, true);
      view.setFloat32(offset + 16, sample.brake ?? NaN, true);
      view.setInt32(offset + 20, sample.rpm ?? -1, true);
      view.setInt8(offset + 24, sample.gear ?? -1);
      view.setInt8(offset + 25, sample.drs == null ? -1 : Number(sample.drs));
      view.setInt8(offset + 26, sample.racePosition ?? -1);
      offset += TELEMETRY_BYTES;
    }
  }
  return new Uint8Array(view.buffer);
}

type Pose = Float32Array;
function bend(a: Pose, b: Pose, c: Pose) {
  const delta = (i: number) => a[i] - 2 * b[i] + c[i];
  const angle = (i: number) => Math.abs(delta(i) - 2 * Math.PI * Math.round(delta(i) / (2 * Math.PI)));
  return delta(3) ** 2 + delta(5) ** 2 > .65 ** 2 || delta(0) ** 2 + delta(1) ** 2 > 3.4 ** 2 ||
    Math.abs(delta(4)) > .20 || angle(2) > Math.PI / 36 || angle(6) > Math.PI / 36;
}

function changed(a: Pose, b: Pose) {
  const offset = (p: Pose) => (p[3] - p[0]) ** 2 + (p[5] - p[1]) ** 2;
  const x = offset(a), y = offset(b);
  return Math.min(x, y) < .001 ** 2 && Math.max(x, y) > .03 ** 2;
}

function detail(prev: Pose, a: Pose, b: Pose, next: Pose, mid: Pose) {
  if (((a[15] ^ b[15]) & 15) || changed(a, b) || bend(prev, a, b) || bend(a, b, next)) return true;
  const error = (i: number) => (a[i] + b[i]) * .5 + (a[i] + b[i] - prev[i] - next[i]) / 16 - mid[i];
  return error(0) ** 2 + error(1) ** 2 > .065 ** 2 || error(3) ** 2 + error(5) ** 2 > .065 ** 2;
}

/** Row ordering and trailer indexes match WebSampler.poseData. The halo is
 * sampled against session time, even when it spans a different chunk. */
export function encodePoses(start: number, end: number, duration: number, sample: (us: number) => Pose[]) {
  const ticks = Math.ceil((end - start) / STEP);
  const keys = Array.from({ length: ticks + 2 * PADDING + 1 }, (_, i) =>
    sample(Math.min(duration, Math.max(0, start + (i - PADDING) * STEP))));
  const n = keys[0].length;
  const details: { row: number; poses: Pose[] }[] = [];
  const contacts: { substep: number; points: number[] }[] = [];
  for (let tick = 0; tick < ticks; tick++) {
    const first = start + tick * STEP;
    const at = tick + PADDING;
    const frames = new Map<number, Pose[]>();
    function atOffset(delta: number) {
      if (!frames.has(delta)) frames.set(delta, sample(Math.min(end, first + delta)));
      return frames.get(delta)!;
    }
    const middle = atOffset(STEP / 2);
    for (let j = 0; j < n; j++) {
      const a = keys[at][j], b = keys[at + 1][j];
      if (!detail(keys[at - 1][j], a, b, keys[at + 2][j], middle[j])) continue;
      const poses = Array.from({ length: 9 }, (_, i) => atOffset((i + 1) * 10_000)[j]);
      const all = [a, ...poses, b];
      let bits = 0;
      for (let k = 1; k < 10; k++) {
        const diff = (i: number) => all[k - 1][i] - 2 * all[k][i] + all[k + 1][i];
        if (diff(3) ** 2 + diff(5) ** 2 > .12 ** 2) bits |= 3 << (k - 1);
      }
      for (let sub = 0; sub < 10; sub++) {
        const dt = sub * 10_000;
        if (first + dt + 1000 >= end || (!(bits & (1 << sub)) && !changed(all[sub], all[sub + 1]))) continue;
        const points = [];
        for (let i = 1; i <= 9; i++) {
          const p = atOffset(dt + 1000 * i)[j];
          points.push(p[3], p[5]);
        }
        contacts.push({ substep: details.length * 10 + sub, points });
      }
      details.push({ row: at * n + j, poses });
    }
  }
  const view = new DataView(new ArrayBuffer(keys.length * n * POSE_BYTES +
    details.length * DETAIL_BYTES + contacts.length * CONTACT_BYTES));
  let cursor = 0;
  function values(row: ArrayLike<number>) {
    for (let i = 0; i < row.length; i++, cursor += 4) view.setFloat32(cursor, row[i], true);
  }
  for (const frame of keys) for (const row of frame) values(row);
  for (const { row, poses } of details) {
    view.setUint32(cursor, row, true);
    cursor += 4;
    for (const pose of poses) values(pose);
  }
  for (const { substep, points } of contacts) {
    view.setUint32(cursor, substep, true);
    cursor += 4;
    values(points);
  }
  return { bytes: new Uint8Array(view.buffer), detailRows: details.length, contactRows: contacts.length };
}
