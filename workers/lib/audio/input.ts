import type { CarState } from "@stint/replay-core/types";

export const clamp = (value: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, value));
const byte = (value: number | null) => Math.round(clamp(value ?? 0) * 255);
export const unread = 0xffffffffffffffffn;

export { unitFor } from "@stint/replay-core/powerUnit";

type Telemetry = Pick<CarState, "rpm" | "gear" | "throttle" | "brake" | "drs" | "speedKPH" | "inPit">;

export function packInput(car: Telemetry, unit: number, source: number, map = false) {
  const lo = Math.round(clamp(car.rpm ?? 0, 0, 65535)) | clamp(car.gear ?? 0, 0, 8) << 16 |
    Number(!map && car.inPit) << 20 | Number(car.drs) << 21 | clamp(unit, 0, 4) << 24;
  const hi = byte(car.throttle) | byte(car.brake) << 8 | byte((car.speedKPH ?? 0) / 400) << 16 | source << 24;
  return BigInt(hi >>> 0) << 32n | BigInt(lo >>> 0);
}

export class EngineInput {
  rpm = 0;
  gear = 0;
  inPit = false;
  drs = false;
  unitIndex = 0;
  throttle = 0;
  brake = 0;
  roadSpeed = 0;
  source = 0;

  read(word: bigint) {
    this.readParts(Number(word & 0xffffffffn),Number(word >> 32n));
  }

  readParts(lo: number, hi: number) {
    this.rpm = lo & 65535;
    this.gear = lo >>> 16 & 15;
    this.inPit = !!(lo & 0x100000);
    this.drs = !!(lo & 0x200000);
    this.unitIndex = Math.min(4, lo >>> 24);
    this.throttle = (hi & 255) / 255;
    this.brake = (hi >>> 8 & 255) / 255;
    this.roadSpeed = (hi >>> 16 & 255) / 255;
    this.source = hi >>> 24;
  }
}

export type Stereo = [Float32Array, Float32Array];
export type Bank = Partial<Record<"Montreal" | "Monza" | "Pursuit" | "Grandstand", Stereo>>;

/** Engine recordings are always 48 kHz, even on hardware with another output rate. */
export function decodePCM(data: ArrayBuffer): Stereo {
  const view = new DataView(data);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645) throw Error("Invalid WAV");
  let valid = false;
  for (let i = 12; i + 8 <= data.byteLength;) {
    const size = view.getUint32(i + 4, true), tag = view.getUint32(i);
    i += 8;
    if (i + size > data.byteLength) throw Error("Truncated WAV");
    if (tag === 0x666d7420) {
      valid = size >= 16 && view.getUint16(i, true) === 1 && view.getUint16(i + 2, true) === 2 &&
        view.getUint32(i + 4, true) === 48000 && view.getUint16(i + 14, true) === 16;
    } else if (valid && tag === 0x64617461 && !(size % 4) && size >= 4800 * 4 && size <= 240000 * 4) {
      const n = size / 4, l = new Float32Array(n + 1), r = new Float32Array(n + 1);
      for (let j = 0; j < n; j++, i += 4) {
        l[j] = view.getInt16(i, true) / 32768;
        r[j] = view.getInt16(i + 2, true) / 32768;
      }
      l[n] = l[0]; r[n] = r[0];
      return [l, r];
    }
    i += size + (size & 1);
  }
  throw Error("Expected stereo 48 kHz PCM");
}

// Packed scene offsets. Driver hashes use two 16-bit cells to avoid Float32 rounding.
export const S = {
  wind: 0, chassis: 1, crowd: 2, tunnel: 3, city: 4, speed: 5, brake: 6, corner: 7,
  kerb: 8, side: 9, scrape: 10, rush: 11, pan: 12, rain: 13, cockpit: 14, aerial: 15,
  map: 16, mic: 17, meters: 18, active: 19, crowdExposure: 20, rivals: 22, stride: 9, length: 76,
} as const;
export const packetSize = 8 + S.length * 4;
// The triple buffer grants one reader exclusive ownership until the next
// slot exchange. Read its two halves without creating BigInts on the audio thread.
export const lowWord = new Uint8Array(new Uint32Array([1]).buffer)[0] ? 0 : 1;
export const highWord = 1-lowWord;
export class AudioPacket {
  readonly words: Uint32Array;
  readonly word: BigUint64Array;
  readonly scene: Float32Array;
  constructor(readonly buffer: ArrayBufferLike = new ArrayBuffer(packetSize), offset = 0) {
    this.word = new BigUint64Array(buffer, offset, 1);
    this.words = new Uint32Array(buffer, offset, 2);
    this.scene = new Float32Array(buffer, offset + 8, S.length);
  }
}

export class SpatialSceneBox {
  readonly state: Int32Array;
  private readonly slots: AudioPacket[];
  private writer = 1;
  private reader = 2;
  constructor(readonly buffer = new SharedArrayBuffer(8 + 3 * packetSize)) {
    this.state = new Int32Array(buffer, 0, 1);
    this.slots = [0, 1, 2].map(i => new AudioPacket(buffer, 8 + i * packetSize));
  }
  get next() { return this.slots[this.writer]; }
  publish(word: bigint) {
    Atomics.store(this.next.word, 0, word);
    this.writer = Atomics.exchange(this.state, 0, this.writer | 4) & 3;
  }
  read() {
    if (!(Atomics.load(this.state, 0) & 4)) return;
    this.reader = Atomics.exchange(this.state, 0, this.reader) & 3;
    return this.slots[this.reader];
  }
}
