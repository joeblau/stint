import type { WeatherSample } from "@stint/replay-core/events";
import { lightingIsDay } from "@stint/replay-core/sun";
import type { ViewProps } from "@/lib/viewer";

export const finite = (value: number | undefined, fallback = 0) => Number.isFinite(value) ? value! : fallback;
export const clamp = (v: number, min = 0, max = 1) => Math.min(max, Math.max(min, finite(v)));
export const modulo = (v: number, n: number) => v - n * Math.floor(v / n);

export function bearingLabel(direction: number | undefined) {
  if (!Number.isFinite(direction)) return "No bearing";
  const norm = modulo(direction!, 360);
  const cardinal = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.floor((norm + 22.5) / 45) & 7];
  return cardinal + " · " + Math.round(norm) % 360 + "°";
}

type LightingContext = Pick<ViewProps, "circuit" | "frame" | "lighting" | "replay">;
export function weatherDay({ circuit, frame, lighting, replay }: LightingContext) {
  return lightingIsDay(circuit, frame.time, lighting, replay.startDate);
}

export function skyState(weather: WeatherSample, day: boolean) {
  const rain = clamp(weather.rainfall);
  const humidity = clamp(weather.humidity, 0, 100);
  const wet = rain > .01;
  const hot = !wet && day && finite(weather.trackTemperature) >= 43;
  const cloudy = wet || humidity >= 72;
  const wind = Math.max(0, finite(weather.windSpeed));
  const angle = finite(weather.windDirection) * Math.PI / 180;
  const x = Number.isFinite(weather.windDirection) ? -Math.sin(angle) : .85;
  const y = Number.isFinite(weather.windDirection) ? Math.cos(angle) : .52;
  const slant = clamp(x - .3 * y, -1, 1) * clamp(wind / 15) * .42;
  return { rain, wet, day, hot, cloudy, wind, x, y, slant, humidity, temperature: weather.trackTemperature };
}

// SplitMix64 samples are generated lazily, once, outside the animation loop.
// A power-of-two table keeps sampling stateless and allocation-free when seeking.
let table: Float32Array | undefined;
export function scatter(seed: number) {
  if (!table) {
    table = new Float32Array(8192);
    let state = 0n;
    for (let i = 0; i < table.length; i++) {
      state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n);
      let z = BigInt.asUintN(64, (state ^ (state >> 30n)) * 0xbf58476d1ce4e5b9n);
      z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
      table[i] = Number((z ^ (z >> 31n)) >> 40n) / 0x1000000;
    }
  }
  return table[seed & 8191];
}
