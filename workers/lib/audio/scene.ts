import type { Camera, CarState, RaceFrame, Replay, Track } from "@stint/replay-core/types";
import type { WeatherSample } from "@stint/replay-core/events";
import { grid } from "@stint/replay-core/catalog";
import { sampleRoad } from "@stint/replay-core/road";
import { skidScrape } from "@stint/replay-core/skid";
import { audioListener } from "@stint/scene/venue/edits";
import { clamp, S, unitFor } from "./input";

export interface SceneInfo {
  track: Track;
  follow: boolean;
  weather: WeatherSample | null;
  seekRevision?: number;
  replay: Replay;
}

export type Acoustics = Record<string, { stations: number; crowd: number[]; covers: [number, number][] }>;

export function acousticSample(data: Acoustics, circuit: string, count: number, station: number,
  fraction: number, inPit: boolean, onCircuit = true) {
  if (!onCircuit) return { crowd: 0, tunnel: 0 };
  const site = data[circuit];
  let crowd = .16, tunnel = 0;
  if (site?.stations === count && site.crowd?.length === Math.ceil(count / 5)) {
    const along = station + fraction;
    const i = Math.floor(station / 5), t = (along - i * 5) / Math.min(5, count - i * 5);
    crowd = (site.crowd[i] * (1-t) + site.crowd[(i + 1) % site.crowd.length] * t) / 255;
    for (const [a, b] of site.covers ?? []) tunnel = Math.max(tunnel, clamp(Math.min(along-a, b-along) / 12));
  }
  return { crowd, tunnel: circuit === "yasmarina" && inPit ? .85 : tunnel };
}

export const perspectives = {
  onboard: [1, 1, .38], chase: [.42, .85, .92], rearQuarter: [.38, .92, .88],
  trackside: [.08, .32, 1.12], aerial: [.1, .22, 1.05], mapFollow: [0,0,0], mapOverview: [0,0,0],
} as const;
const cities = new Set(["monaco","miami","baku","singapore","lasvegas","madrid","montreal","melbourne"]);
export function driverHash(id: string) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash >>> 0) || 1;
}
/** Deterministic 24-bit phase/cursor seed exact in Float32; never used as voice identity. */
export function driverSeed(id: string) {
  const hash = driverHash(id);
  return ((hash ^ (hash >>> 24)) & 0xffffff) || 1;
}

const maxVoiceId = 0xffffff; // Exact integer precision limit in Float32 cells.
const rad = Math.PI / 180;
export function doppler(rpm: number, closing: number, map: boolean) {
  return clamp(rpm * .05 * 343 / clamp(343 - closing, map ? 210 : 205, 520), 70, map ? 1650 : 1750);
}

export class SceneWriter {
  data: Acoustics = {};
  private readonly units = new Map<string, number>();
  private readonly voiceIds = new Map<string, number>();
  private nextVoiceId = 1;

  install(replay: Replay) {
    this.units.clear();
    this.voiceIds.clear();
    if (this.nextVoiceId > maxVoiceId - Math.max(replay.drivers.length, 64)) this.nextVoiceId = 1;
    for (const driver of replay.drivers) {
      this.units.set(driver.id, unitFor(driver.team || grid.find(d => d.id === driver.id)?.team || ""));
      this.voiceId(driver.id);
    }
  }
  voiceId(driverId: string) {
    let id = this.voiceIds.get(driverId);
    if (id === undefined) {
      if (this.nextVoiceId > maxVoiceId) {
        this.voiceIds.clear();
        this.nextVoiceId = 1;
      }
      id = this.nextVoiceId++;
      this.voiceIds.set(driverId, id);
    }
    return id;
  }
  supplier(car: CarState) { return this.units.get(car.driver.id) ?? unitFor(car.driver.team); }

  write(s: Float32Array, frame: RaceFrame, hero: CarState, camera: Camera, { track, follow, weather }: SceneInfo) {
    s.fill(0);
    const map = camera === "map", eye = map ? undefined : audioListener;
    const mode = eye?.fixed ? "trackside" : camera === "film" ? eye?.mode : camera;
    const perspective = map ? follow ? "mapFollow" : "mapOverview" :
      mode === "aerial" || mode === "onboard" || mode === "trackside" || mode === "rearQuarter" ? mode : "chase";
    const exposure = perspectives[perspective];
    const speed = (hero.speedKPH ?? 0) / 3.6, head = (map ? hero.mapHeading : hero.heading) * rad;
    const fixed = perspective === "trackside", aerial = perspective === "aerial";
    const detached = eye && (fixed || aerial);
    const x = detached ? eye.x : hero.x, y = detached ? eye.y : hero.y, z = detached ? eye.z : hero.z;
    const rightX = eye?.rightX ?? Math.cos(map && !follow ? 0 : head);
    const rightZ = eye?.rightZ ?? Math.sin(map && !follow ? 0 : head);
    const velocity = speed * (fixed ? 0 : aerial ? .85 : 1);
    const vx = Math.sin(head) * velocity, vz = -Math.cos(head) * velocity;
    const meterX = 111320 * Math.cos(hero.lat * rad);
    s[S.active] = 1;
    s[S.map] = +map;
    s[S.speed] = clamp(speed / 96); s[S.brake] = clamp(hero.brake ?? 0);
    s[S.rain] = clamp(weather?.rainfall ?? 0);
    s[S.wind] = exposure[0]; s[S.chassis] = exposure[1];
    s[S.cockpit] = +(mode === "onboard");
    s[S.aerial] = aerial ? .55 : map && !follow ? .35 : 0;
    if (!map) {
      const road = sampleRoad(track, hero.s);
      const acoustics = acousticSample(this.data, track.id, track.points.length, road.index, road.fraction, hero.inPit, hero.onCircuit);
      s[S.crowd] = acoustics.crowd;
      s[S.crowdExposure] = exposure[2];
      s[S.tunnel] = acoustics.tunnel; s[S.city] = +cities.has(track.id);
      s[S.corner] = clamp(Math.abs(hero.yawRate ?? road.curvature * speed) * speed / 40);
      const side = clamp((hero.lateral ?? road.line) / road.halfWidth, -1, 1);
      if (!hero.inPit && Math.abs(side) > .70 && track.kerbs?.some(k => hero.s >= k.from && hero.s <= k.to &&
        (k.side === "left") === (side < 0))) {
        s[S.kerb] = 1;
        s[S.side] = side;
      }
      s[S.scrape] = skidScrape(hero, s[S.rain], track);
      if (fixed && eye && hero.onCircuit !== false) {
        const d = Math.max(2, Math.hypot(hero.x - x, hero.y - y, hero.z - z));
        s[S.mic] = 1; s[S.meters] = d;
        s[S.pan] = clamp(((hero.x-x)*rightX + (hero.z-z)*rightZ) / d, -1, 1);
        if (d < 24 && speed > 36) s[S.rush] = Math.exp(-d*d / (11.5*11.5)) * clamp((speed - 34) / 52);
      }
    }
    const range = map ? follow ? 125 : 160 : aerial ? 190 : 150;
    const scale = map ? follow ? .78 : .56 : 1;
    for (const car of frame.cars) {
      if (car === hero || !car.visible) continue;
      const dx = map ? (car.lon - hero.lon) * meterX : car.x-x;
      const dz = map ? (hero.lat - car.lat) * 111132 : car.z-z;
      const d = Math.hypot(dx, map ? 0 : car.y-y, dz);
      if (d < .25 || d >= range) continue;
      const gain = scale * (1 - d/range) / (1 + d*(map ? .06 : .052));
      let i = S.rivals as number;
      while (i < s.length && s[i+2] >= gain) i += S.stride;
      if (i >= s.length) continue;
      s.copyWithin(i + S.stride, i, s.length - S.stride);
      const id = this.voiceId(car.driver.id), seed = driverSeed(car.driver.id);
      const speed = (car.speedKPH ?? 0) / 3.6;
      const angle = (map ? car.mapHeading : car.heading) * rad;
      const relX = vx - Math.sin(angle)*speed, relZ = vz + Math.cos(angle)*speed;
      const rel = Math.hypot(relX, relZ);
      const rpm = car.rpm && car.rpm > 2000 ? car.rpm : Math.min(12200, 4200 + speed * 116);
      s[i] = id; s[i+1] = seed; s[i+2] = gain;
      s[i+3] = clamp(.5 + (map ? .46 : .48) * (dx*rightX + dz*rightZ) / d);
      s[i+4] = doppler(rpm, (dx*relX + dz*relZ)/d, map);
      s[i+5] = clamp(1 / (1 + d*.024), .16, 1);
      s[i+6] = clamp(car.throttle ?? 0);
      s[i+7] = !map && d < 20 && rel > 32 ? Math.exp(-d*d/(10.5*10.5)) * clamp((rel-30)/52) : 0;
      s[i+8] = this.supplier(car);
    }
  }
}
