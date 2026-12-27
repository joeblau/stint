import { roadStation, wrapDistance } from './road';
import type { CarState, Track } from './types';

type Car = Pick<CarState, 'onCircuit' | 'inPit' | 'speedKPH' | 'brake' | 'distance' | 's'>
  & { driver: { id: string }; straight?: boolean };

export function sustainedStraight(track: Track, station: number) {
  const p = track.points, n = p.length;
  const span = Math.min(12, Math.floor(n / 3));
  const a = p[(station + n - span) % n], b = p[station], c = p[(station + span) % n];
  const x = b.x - a.x, y = b.y - a.y, z = b.z - a.z;
  const u = c.x - b.x, v = c.y - b.y, w = c.z - b.z;
  return x * u + y * v + z * w > .9975 * Math.hypot(x, y, z) * Math.hypot(u, v, w);
}

const encoder = new TextEncoder();

/** Fold UTF-8 bytes, matching the native UInt32 overflow semantics. */
export function driver32(id: string) {
  // Only the last four bytes survive. Typical driver codes are three ASCII
  // letters, so we can fold them without encoding or retaining any strings.
  let value = 0;
  for (let i = Math.max(0, id.length - 4); i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code > 127) {
      const bytes = encoder.encode(id);
      value = 0;
      for (let j = Math.max(0, bytes.length - 4); j < bytes.length; j++) value = (value << 8) | bytes[j];
      break;
    }
    value = (value << 8) | code;
  }
  return value >>> 0;
}

export class SkidRandom {
  constructor(public state = 0) {}
  draw() {
    this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
    return (this.state >>> 8) / 16777216;
  }
}

export function skidEligible(car: Car, wetness: number, track?: Track) {
  return car.onCircuit !== false && !car.inPit && (car.speedKPH ?? 0) / 3.6 > 67
    && (car.brake ?? 0) < .1 && wetness <= .05 && Number.isFinite(car.distance) && car.distance >= 0
    && (car.straight ?? (track !== undefined && track.points.length >= 3 && track.length > 0
      && sustainedStraight(track, roadStation(track.points, wrapDistance(car.s, track.length)))));
}

/** Reusable scratch for the audio tick and CPU fallback, after skidEligible. */
export class SkidContact {
  readonly rng = new SkidRandom();
  speed = 0;
  distance = 0;
  length = 0;
  pressure = 0;

  sample(car: Car) {
    const { rng } = this;
    rng.state = Math.imul(driver32(car.driver.id), 2654435761)
      + Math.imul(Math.floor(car.distance / 104), 2246822519);
    this.distance = car.distance % 104 - (5 + 35 * rng.draw());
    this.length = 11 + 20 * rng.draw();
    if (this.distance < 0 || this.distance >= this.length + 30) return;
    this.speed = (car.speedKPH ?? 0) / 3.6;
    this.pressure = Math.min(1, (this.speed - 67) / 14) * (.55 + .45 * rng.draw());
    return this;
  }
}

export function skidContact(car: Car, wetness = 0, track?: Track, scratch?: SkidContact) {
  if (skidEligible(car, wetness, track)) return (scratch ?? new SkidContact()).sample(car);
}

const audioContact = new SkidContact();

/** The audio contact ends at the back of the skid block, before the last sparks fade. */
export function skidScrape(car: Car, wetness = 0, track?: Track) {
  const contact = skidContact(car, wetness, track, audioContact);
  if (!contact) return 0;
  const { distance, length, pressure } = contact;
  return pressure * Math.max(0, Math.min(1, distance / 2, (length - distance) / 3));
}
