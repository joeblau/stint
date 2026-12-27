import { sampleRoad, steeringAngles, toGeo, wrapDistance } from "../road";
import { RaceTiming, type TimingInput } from "../timing";
import type { RaceFrame, Track } from "../types";
import { Flag, Pose, STRIDE, type DecodedChunk } from "./binary";
import { telemetryAt } from "./telemetry";
import { CONTACT_STEPS, DETAIL_BYTES, DETAIL_STEPS, US, type ReplayChunk, type ReplayManifest } from "./wire";

const TAU = 2 * Math.PI;
const DEGREES = 180 / Math.PI;

function delta(a: number, b: number, period: number) {
  const d = b - a;
  return d - period * Math.round(d / period);
}

function mix(a: number, b: number, u: number) {
  return a + (b - a) * u;
}

function gap(a: number, b: number, u: number) {
  // Negative values are lap counts. Don't tween a change in lap status.
  if (a >= 0 && b >= 0) return mix(a, b, u);
  return u === 1 ? b : a;
}

function station(track: Track, index: number, x: number, z: number) {
  const n = track.points.length;
  const wrapped = wrapDistance(index, n);
  const i = Math.floor(wrapped) % n;
  const left = track.points[i], right = track.points[(i + 1) % n];
  const dx = right.x - left.x, dz = right.z - left.z;
  return {
    s: mix(left.s, i === n - 1 ? track.length : right.s, wrapped - Math.floor(wrapped)),
    lateral: ((z - left.z) * dx - (x - left.x) * dz) / Math.max(.01, Math.hypot(dx, dz)),
    halfWidth: mix(left.halfWidth, right.halfWidth, wrapped - Math.floor(wrapped)),
  };
}

/** The venue spline and map spline have distinct tangents. Even with
 * both native keys inside the asphalt strip, Cartesian Hermite can overshoot
 * a kerb at the apex. Reconstruct the same transverse frame used by MiamiRoad.
 * The interpolated station selects the deck. Correct it against the map fix
 * before measuring the venue offset (both can differ longitudinally). */
function transverse(track: Track, s: number, mapX: number, mapZ: number, x: number, z: number) {
  let road = sampleRoad(track, s);
  let yaw = road.heading / DEGREES;
  for (let i = 0; i < 3; i++) {
    const along = (mapX - road.x) * Math.sin(yaw) - (mapZ - road.z) * Math.cos(yaw);
    if (Math.abs(along) < .0005 || Math.abs(along) > 4) break;
    road = sampleRoad(track, road.s + along);
    yaw = road.heading / DEGREES;
  }
  const rx = Math.cos(yaw), rz = Math.sin(yaw);
  const offset = (x - road.x) * rx + (z - road.z) * rz;
  return { offset, rx, rz, clearance: road.halfWidth - Math.abs(offset) };
}

/** Interpolate using the same padded controls on either side of a seek.
 * The clipped final interval and first tick use one-sided derivatives. */
function coordinate(
  p: Float32Array, axis: number, prev: number, i: number, j: number, following: number, u: number,
  bendLimit = Infinity, derivative = false,
) {
  const a = p[i + axis], b = p[j + axis];
  const yaw = axis === Pose.mapYaw;
  const d = yaw ? delta(a, b, TAU) : b - a;
  const prior = prev < 0 ? d : yaw ? delta(p[prev + axis], a, TAU) : a - p[prev + axis];
  const next = following < 0 ? d : yaw ? delta(b, p[following + axis], TAU) : p[following + axis] - b;
  // Native collision separation can turn off the venue correction in one
  // frame. Keep a discontinuous neighbour out of an otherwise smooth arc.
  const va = Math.abs(prior - d) > bendLimit && Math.abs(next - d) <= bendLimit
    ? d + (d - next) * .5 : (prior + d) * .5;
  const vb = Math.abs(next - d) > bendLimit && Math.abs(prior - d) <= bendLimit
    ? d + (d - prior) * .5 : (next + d) * .5;
  const quadratic = 3 * d - 2 * va - vb, cubic = va + vb - 2 * d;
  if (derivative) return va + u * (2 * quadratic + 3 * u * cubic);
  return a + u * (va + u * (quadratic + u * cubic));
}

/** The native collision guard may apply a metre-scale displacement over a
 * single millisecond. Use its own sampled path without spline overshoot. */
function contactPosition(
  p: Float32Array, first: number, i: number, j: number, elapsed: number, width: number, step: number,
) {
  const last = Math.ceil(width / step);
  const k = Math.min(last - 1, Math.floor(elapsed / step));
  const u = (elapsed - k * step) / Math.min(step, width - k * step);
  const key = (n: number, axis: typeof Pose.x | typeof Pose.z) => n === 0 ? p[i + axis] : n === last
    ? p[j + axis] : p[first + 2 * (n - 1) + (axis === Pose.x ? 0 : 1)];
  return {
    x: mix(key(k, Pose.x), key(k + 1, Pose.x), u),
    z: mix(key(k, Pose.z), key(k + 1, Pose.z), u),
  };
}

/** Direct map positions for the estimator's ±0.4s speed window. The chunk's
 * extra second on both ends also supports the ±0.6s acceleration window. */
function groundSpeed(
  timeUs: number, lastUs: number, p: Float32Array, offset: number,
  stride: number, firstUs: number, stepUs: number, durationUs: number,
) {
  const a = Math.max(0, timeUs - 400_000);
  const b = Math.min(lastUs, timeUs + 400_000);
  if (a >= b) return null;
  const location = (t: number, axis: number) => {
    const tick = Math.floor((t - firstUs) / stepUs);
    const i = offset + tick * stride + axis;
    if (i < 0 || i >= p.length) return NaN;
    const keyUs = firstUs + tick * stepUs;
    if (keyUs === t) return p[i];
    return mix(p[i], p[i + stride], (t - keyUs) / Math.min(stepUs, durationUs - keyUs));
  };
  const distance = Math.hypot(
    location(b, Pose.mapX) - location(a, Pose.mapX),
    location(b, Pose.mapZ) - location(a, Pose.mapZ),
  );
  const speed = distance * 3.6 * US / (b - a);
  return speed <= 500 ? speed : null;
}

export function sampleChunk(
  track: Track, manifest: ReplayManifest, timing: RaceTiming,
  chunk: ReplayChunk, data: DecodedChunk, timeUs: number,
): RaceFrame {
  const { stepUs, padding = 1, drivers, durationUs } = manifest;
  const { poses: p, telemetry } = data;
  const count = drivers.length;
  const stride = STRIDE * count;
  const firstUs = chunk.startUs - padding * stepUs;
  const tick = Math.min(
    Math.floor((timeUs - firstUs) / stepUs),
    Math.ceil((chunk.endUs - firstUs) / stepUs) - 1,
  );
  const start = firstUs + tick * stepUs;
  const tickWidth = Math.min(stepUs, durationUs - start);
  const time = timeUs / US;
  const ordered = drivers.map((driver, index): TimingInput => {
    const offset = index * STRIDE;
    let i = tick * stride + offset;
    let j = i + stride;
    let prev = start > 0 && tickWidth === stepUs ? i - stride : -1;
    let following = start + 2 * stepUs <= durationUs ? j + stride : -1;
    let width = tickWidth;
    let fraction = (timeUs - start) / width;
    const detail = data.detailIndex?.[tick * count + index];
    let contact: { x: number; z: number } | undefined;
    if (detail && data.detailIndex) {
      // Refine only the cars selected by the native exporter. The first
      // and last keys are shared with the ordinary time-major pose stream.
      const firstDetail = data.detailIndex.length * STRIDE + (detail - 1) * (DETAIL_BYTES / 4) + 1;
      const base = i, substep = stepUs / DETAIL_STEPS;
      const last = Math.ceil(width / substep);
      const k = Math.min(last - 1, Math.floor((timeUs - start) / substep));
      const key = (n: number) => n === 0 ? base : n === last
        ? base + stride : firstDetail + (n - 1) * STRIDE;
      i = key(k);
      j = key(k + 1);
      width = Math.min(substep, width - k * substep);
      const elapsed = timeUs - start - k * substep;
      fraction = elapsed / width;
      prev = k > 0 && width === substep ? key(k - 1) : -1;
      following = (k + 2) * substep <= tickWidth ? key(k + 2) : -1;
      const firstContact = data.contactIndex?.[(detail - 1) * DETAIL_STEPS + k];
      if (firstContact) contact = contactPosition(p, firstContact, i, j, elapsed, width, substep / CONTACT_STEPS);
    }
    const flagsA = p[i + Pose.flags], flagsB = p[j + Pose.flags];
    const flags = fraction === 1 ? flagsB : flagsA;
    const available = timing.hasStarted(driver.id, time) ?? !(flags & Flag.delayed);
    const continuous = (flagsA & flagsB & Flag.continuous) !== 0;
    if (!continuous || prev < 0 || !(p[prev + Pose.flags] & Flag.continuous)) prev = -1;
    if (!continuous || following < 0 || !(p[following + Pose.flags] & Flag.continuous)) following = -1;
    const maxTravel = 150 * width / US + 2;
    const discontinuity = Math.hypot(p[i + Pose.mapX] - p[j + Pose.mapX], p[i + Pose.mapZ] - p[j + Pose.mapZ]) > maxTravel;
    const u = discontinuity && fraction < 1 ? 0 : fraction;
    const at = (axis: number, bendLimit?: number) => coordinate(p, axis, prev, i, j, following, u, bendLimit);
    const mapX = at(Pose.mapX), mapZ = at(Pose.mapZ);
    const noCorrection = (row: number) =>
      Math.abs(p[row + Pose.mapX] - p[row + Pose.x]) < .001 &&
      Math.abs(p[row + Pose.mapZ] - p[row + Pose.z]) < .001;
    const uncorrected = noCorrection(i) && noCorrection(j);
    const bendLimit = 65 * (width / US) ** 2;
    let x = contact?.x ?? (uncorrected ? mapX : at(Pose.x, bendLimit));
    let z = contact?.z ?? (uncorrected ? mapZ : at(Pose.z, bendLimit));
    const y = at(Pose.y);
    const [lon, lat] = toGeo(track, mapX, mapZ);
    const turn = delta(p[i + Pose.yaw], p[j + Pose.yaw], TAU);
    const yaw = p[i + Pose.yaw] + turn * u;
    const mapYaw = at(Pose.mapYaw);
    const steering = mix(p[i + Pose.steering], p[j + Pose.steering], u);
    const { frontLeft, frontRight } = steeringAngles(-Math.tan(steering) / 3.405);
    const stationIndex = p[i + Pose.station] +
      delta(p[i + Pose.station], p[j + Pose.station], track.points.length) * u;

    const location = station(track, stationIndex, x, z);
    // Preserve measured keys, contact trailers and genuine excursions. Only
    // constrain interior interpolation between two legal on-track samples.
    if (u > 0 && u < 1 && continuous && !contact && !detail &&
        (flagsA & flagsB & Flag.onCircuit) && !((flagsA | flagsB) & Flag.inPit) &&
        Math.abs(location.lateral) > location.halfWidth - 1.5) {
      const frame = transverse(track, location.s, mapX, mapZ, x, z);
      // Taper the 2 cm projection allowance to zero at the two native keys.
      const margin = .96 + .02 * 4 * u * (1 - u);
      if (frame.clearance < margin) {
        const legal = (row: number) => {
          const sx = p[row + Pose.x], sz = p[row + Pose.z];
          const s = station(track, p[row + Pose.station], sx, sz).s;
          return transverse(track, s, p[row + Pose.mapX], p[row + Pose.mapZ], sx, sz).clearance >= .959;
        };
        if (legal(i) && legal(j)) {
          const excess = Math.sign(frame.offset) * Math.min(.1, margin - frame.clearance);
          x -= frame.rx * excess;
          z -= frame.rz * excess;
          location.lateral = station(track, stationIndex, x, z).lateral;
        }
      }
    }

    return {
      driver, x, y, z, mapX, mapZ, lat, lon,
      heading: wrapDistance(yaw * DEGREES, 360),
      mapHeading: wrapDistance(mapYaw * DEGREES, 360),
      // The exported chassis yaw already includes tyre slip. Derive the
      // input rate for placement from the map spline to avoid applying it twice.
      yawRate: discontinuity ? 0 : coordinate(p, Pose.mapYaw, prev, i, j, following, u, Infinity, true) * US / width,
      steering, frontLeft, frontRight,
      pitch: mix(p[i + Pose.pitch], p[j + Pose.pitch], u),
      roll: mix(p[i + Pose.bank], p[j + Pose.bank], u),
      distance: mix(p[i + Pose.odometer], p[j + Pose.odometer], u),
      s: location.s, lateral: location.lateral,
      inPit: !!(flags & Flag.inPit), onCircuit: !!(flags & Flag.onCircuit),
      visible: available, opacity: available ? 1 : 0,
      gap: gap(p[i + Pose.gap], p[j + Pose.gap], u),
      interval: gap(p[i + Pose.interval], p[j + Pose.interval], u),
      ...telemetryAt(telemetry, count, index, timeUs, (t, lastUs) =>
        groundSpeed(t, lastUs, p, offset, stride, firstUs, stepUs, durationUs)),
    };
  });
  // Preserve the source ordering for ties and unknown positions, as RaceSession does.
  ordered.sort((a, b) => (a.position || Infinity) - (b.position || Infinity));
  const cars = timing.rows(time, ordered);
  if (manifest.totalLaps) {
    for (const car of cars) car.lap = Math.min(car.lap, manifest.totalLaps);
  }
  return { time, cars, lap: cars[0].lap };
}
