import { type Bank, clamp, EngineInput, type Stereo } from "./input";

export const tau = 2 * Math.PI;
export const fract = (x: number) => x - Math.floor(x);
export const alpha = (v: number, sr: number) => sr === 48000 ? v : 1 - (1 - v) ** (48000 / sr);
export const lerp = (x: number, y: number, f: number) => x + (y - x) * f;
export function sample(table: Float32Array, cursor: number) {
  const i = Math.floor(cursor);
  return lerp(table[i], table[i + 1], cursor - i);
}

export class Resonator {
  low = 0;
  band = 0;
  reset() { this.low = this.band = 0; }
  filter(x: number, hz: number, q: number, rate: number) {
    const f = 2 * Math.sin(Math.PI * clamp(hz, 35, rate * .21) / rate);
    this.low += f * this.band;
    this.band += f * (x - this.low - this.band / Math.max(.6, q));
    return this.band;
  }
}

// Native PowerUnit.swift, in the order defined by EngineInput.unitIndex.
function unit(treble: number, air: number, road: number, mguk: number, turbo: number, crackle: number,
  collector: number, q: number, airbox: number, flutter: number, bias: number, low: number[], high: number[]) {
  const tables: Stereo = [new Float32Array(513), new Float32Array(513)];
  for (let c = 0; c < 2; ++c) {
    const t = tables[c];
    for (let k = 1; k <= 48; ++k) {
      const level = (c ? high : low)[k - 1] ?? treble * (49 - k) / 16 * (k % 6 === 0 ? 1.6 : 1) * (c ? 1 : .75);
      for (let i = 0; i < 512; ++i) t[i] += level * Math.sin(tau * k * i / 512 + k * k * .71);
    }
    const rms = Math.sqrt(t.reduce((sum, x) => sum + x * x, 0) / 512);
    for (let i = 0; i < 512; ++i) t[i] /= rms;
    t[512] = t[0];
  }
  return { air, road, mguk, turbo, crackle, collector, q, airbox, flutter, bias, tables };
}

export const units = [
  unit(4,.65,3.3,.056,.044,.18,680,1.55,440,.42,0,
    [7,26,20,17,18,36,30,19,18,14,14,9,9,7,11,7,8,11,10,8,13,13,10,11],
    [9,17,10,45,33,25,37,6,8,10,11,7,6,9,13,17,13,14,11,15,14,8,5,5]),
  unit(7.5,1.15,6,.048,.056,.32,860,1.85,510,.58,.14,
    [14,22,21,30,15,24,15,11,17,10,9,9,8,9,8,10,14,13,9,8,10,10,15,12],
    [17,12,26,37,12,22,13,11,15,12,8,14,21,11,13,14,9,13,13,10,14,14,10,9]),
  unit(5.3,1.05,4.8,.054,.062,.38,780,1.75,470,.72,.07,
    [6,20,32,25,17,25,14,12,14,8,10,14,9,9,11,8,11,14,11,10,14,9,10,9],
    [6,20,21,19,14,20,15,14,25,11,13,15,13,15,34,17,15,12,10,8,10,6,8,6]),
  unit(3.4,.38,2.8,.046,.042,.34,720,1.65,460,.54,.02,
    [10,21,14,11,10,50,13,18,15,5,3,6,2,3,3,2,2,7,4,5,6,3,3,5],
    [7,17,12,11,9,66,7,6,6,3,2,5,2,2,3,2,9,15,6,2,2,3,4,5]),
  unit(1.8,.45,9.5,.064,.050,.24,540,1.5,390,.48,-.15,
    [25,24,32,23,14,25,15,14,24,11,10,14,9,9,10,6,6,7,5,5,6,5,5,6],
    [27,25,35,32,10,18,17,14,45,12,9,9,5,4,9,8,6,7,4,5,12,5,4,8]),
];

/** No allocations on the rendering path. Phase and loop cursors stay in Float64. */
export class EngineSynthesizer {
  private readonly input = new EngineInput();
  private readonly target = new EngineInput();
  private readonly collector = new Resonator();
  private readonly plenum = new Resonator();
  private readonly turbulence = new Resonator();
  private readonly flutter = new Resonator();
  private readonly pop = new Resonator();
  private readonly smooth;
  private pendingLo = 0;
  private pendingHi = 0;
  private seed = 0x58ac42;
  private rumble = 0; private rasp = 0; private chassis = 0;
  private gearPhase = 0; private turboPhase = 0; private flutterPhase = 0;
  private impactPhase = 0; private seatPhase = 0; private mgukPhase = 0;
  private chest = 0; private intake = 0; private popFreq = 360;
  private load = 0; private brake = 0; private spool = 0; private flutterEnv = 0;
  private impact = 0; private crank = 0;
  private gainSamples = 0;
  private readonly attack: number;
  private readonly release: number;
  rpm = 0; cut = 0; blip = 0; popEnv = 0; pitPhase = 0;
  left = 0; right = 0;

  constructor(readonly rate = 48000, readonly bank: Bank = {}) {
    this.attack = Math.round(.012 * rate);
    this.release = this.attack / Math.round(.008 * rate);
    const a = (x: number) => alpha(x, rate);
    this.smooth = {
      cut: 1-a(.00095), blip: 1-a(.00049), impact: 1-a(.00135), pop: 1-a(.0038), flutter: 1-a(.00026),
      throttle: a(.0012), brake: a(.0014), up: a(.00028), down: a(.0001),
      rumble: a(.016), rasp: a(.28), chassis: a(.011), chest: a(.032), intake: a(.17),
    };
  }

  set(word: bigint) {
    this.setParts(Number(word & 0xffffffffn),Number(word >> 32n));
  }

  setParts(lo: number, hi: number) {
    this.pendingLo = lo;
    this.pendingHi = hi;
    this.target.readParts(lo,hi);
  }

  private install() {
    const t = this.target;
    if (!this.input.rpm) {
      this.crank = this.chest = this.intake = this.seatPhase = this.popEnv = this.flutterEnv = 0;
      this.cut = this.blip = this.impact = this.chassis = this.pitPhase = 0;
      this.rpm = t.rpm; this.load = t.throttle; this.brake = t.brake;
      this.spool = this.load * clamp((t.rpm - 5500) / 5500);
      this.collector.reset(); this.plenum.reset(); this.turbulence.reset(); this.flutter.reset(); this.pop.reset();
    } else if (this.input.gear && t.gear && this.input.gear !== t.gear) {
      const up = t.gear > this.input.gear;
      this.cut = up ? 1 : 0; this.blip = up ? 0 : 1; this.impact = up ? .85 : 1;
      this.impactPhase = this.seatPhase = 0;
      if (!up) {
        this.popEnv = Math.min(1, this.popEnv + .55);
        this.popFreq = 320 + t.gear * 32;
      }
    }
    this.input.readParts(this.pendingLo,this.pendingHi);
  }

  render(left: Float32Array, right: Float32Array, start: number, end: number) {
    const t = this.target;
    if (!t.rpm || t.source !== this.input.source || t.unitIndex !== this.input.unitIndex) {
      while (start < end && this.gainSamples > 0) {
        this.gainSamples = Math.max(0, this.gainSamples - this.release);
        if (this.gainSamples < 1e-8) this.gainSamples = 0;
        this.sample();
        left[start] = this.left * this.gainSamples / this.attack;
        right[start++] = this.right * this.gainSamples / this.attack;
      }
      if (this.gainSamples) return;
      this.input.rpm = 0;
      if (!t.rpm) {
        left.fill(0, start, end);
        right.fill(0, start, end);
        return;
      }
    }
    this.install();
    for (let i = start; i < end; ++i) {
      this.gainSamples = Math.min(this.attack, this.gainSamples + 1);
      this.sample();
      left[i] = this.left * this.gainSamples / this.attack;
      right[i] = this.right * this.gainSamples / this.attack;
    }
  }

  private sample() {
    const sr = this.rate, a = this.smooth, input = this.input, unit = units[input.unitIndex];
    const cut = this.cut *= a.cut, blip = this.blip *= a.blip, impact = this.impact *= a.impact;
    const rpm = this.rpm += (input.rpm * (1 - .045 * cut + .125 * blip) - this.rpm) *
      alpha(.00068 + .0025 * (cut + blip), sr);
    const load = this.load += (input.throttle - this.load) * a.throttle;
    const brake = this.brake += (input.brake - this.brake) * a.brake;
    const boost = load * clamp((rpm - 5200) / 5800);
    const spool = this.spool += (boost - this.spool) * (boost > this.spool ? a.up : a.down);
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) | 0;
    const noise = this.seed / 2147483648;
    const rumble = this.rumble += a.rumble * (noise - this.rumble);
    this.rasp += a.rasp * (noise - this.rasp);
    this.chassis += a.chassis * (noise - this.chassis);

    const step = rpm / (120 * sr);
    this.crank += step * (1 + .016 * rumble);
    const cycle = fract(this.crank), pos = cycle * 512;
    const norm = Math.min(1.25, rpm / 12000);
    const bright = clamp((rpm - 8200) / 3400 + (load - .5) * .26);
    const raw = lerp(sample(unit.tables[0], pos), sample(unit.tables[1], pos), bright);
    const driven = Math.tanh(raw * (1.05 + .72 * load) + .12 * load * (raw * raw - 1)) / (1 + .26 * load);
    const collector = this.collector.filter(driven, unit.collector * (.82 + .36 * norm), unit.q, sr);
    const plenum = this.plenum.filter(raw, unit.airbox * (.78 + .42 * norm), 1.65, sr) * (load * Math.sqrt(load) + .45 * blip);
    const turbulence = this.turbulence.filter(noise, 1150 + 1650 * bright, 1.4, sr) *
      (.40 + .60 * Math.abs(Math.sin(6 * Math.PI * cycle))) * unit.air * (.14 + .16 * load);
    const speed = input.roadSpeed;
    const pitCut = input.inPit && speed > .06 &&
      (this.pitPhase = fract(this.pitPhase + (19 + 4 * speed) / sr)) < .3 ? .55 : 1;
    const effort = (.44 + .56 * load - .14 * brake + .35 * blip) * (1 - .88 * cut) * pitCut;
    const exhaust = (driven * (.82 + .22 * rumble) + collector * .48 + plenum * .52 + turbulence) * effort;

    const gear = this.gearPhase = fract(this.gearPhase + step * (16.5 + input.gear * 2.15));
    const w = tau * gear;
    const whine = input.gear ? (Math.sin(w) + .3 * Math.sin(2*w + .35) + .1 * Math.sin(3*w + .8)) *
      (.026 + speed * .044) * (.52 + .48 * Math.max(load, brake * .85)) : 0;
    const tw = tau * (this.turboPhase = fract(this.turboPhase + (3100 + 5100 * spool) / sr));
    const turbo = (Math.sin(tw) + .24 * Math.sin(2*tw)) * spool * spool * unit.turbo * .72;
    this.flutterEnv = Math.max(this.flutterEnv * a.flutter, clamp((spool - load - .26) * 1.9));
    this.flutterPhase = fract(this.flutterPhase + (17.5 + 4.5 * spool) / sr);
    const flutter = this.flutter.filter(noise, 1550 + 1050 * spool, 3.4, sr) *
      Math.max(0, Math.sin(tau * this.flutterPhase)) * this.flutterEnv * (1 - clamp(load * 4.5)) * unit.flutter * .16;
    const mw = tau * (this.mgukPhase = fract(this.mgukPhase + (780 + 2750 * speed + 380 * load + 520 * brake) / sr));
    const deploy = load * clamp(speed * 2.2), regen = brake * clamp(speed * 2.6);
    const mguk = (Math.sin(mw) * (.72 + .28 * deploy) + Math.sin(2*mw + .4) * (.28 + .34 * regen) +
      Math.sin(3*mw) * (.08 + .14 * regen)) * Math.max(deploy * .85, regen * 1.05) * unit.mguk;
    const overrun = Math.max(0, 1 - load * 4.2) * clamp((rpm - 6200) / 4000) * (.5 + .5 * brake);
    if (overrun > .1 && noise > .9958) {
      this.popEnv = Math.min(1, this.popEnv + .65);
      this.popFreq = 260 + Math.abs(rumble) * 900 + input.gear * 28;
    }
    this.popEnv *= a.pop;
    const pop = this.pop.filter(noise * this.popEnv, this.popFreq, 2.2, sr);
    const crackle = (pop * 1.45 + this.popEnv * rumble * .45) * Math.max(overrun, blip * .55) * unit.crackle;
    const road = speed * this.chassis * Math.min(3.4, unit.road * .42);
    this.impactPhase = fract(this.impactPhase + (92 + 175 * impact) / sr);
    const shift = impact * (Math.sin(tau * this.impactPhase) * 1.35 + (this.rasp - rumble) * impact * impact * .85);
    const pulse = Math.sin(cycle*tau) + .32 * Math.sin(2*cycle*tau + .44);
    this.chest += (pulse * effort * (.26 + .74 * load) - this.chest) * a.chest;
    this.intake += (exhaust - this.intake) * a.intake;
    this.seatPhase = fract(this.seatPhase + (58 + 46 * impact) / sr);
    const foundation = this.chest * .152 * (1 - unit.bias * .75) + Math.sin(tau * this.seatPhase) * impact * .17;
    const mechL = whine * .88 + mguk * 1.12 + (turbo + flutter) * .92 + crackle * 1.06 + road + shift;
    const mechR = whine * 1.12 + mguk * .88 + (turbo + flutter) * 1.08 + crackle * .94 + road + shift;
    const low = this.bank.Montreal, high = this.bank.Monza;
    let dl = 0, dr = 0, direct = foundation + .165 * exhaust;
    if (low && high) {
      const clock = this.crank * 480, m = clock % (low[0].length - 1), n = clock % (high[0].length - 1);
      const blend = clamp(.1 + bright * .4 + load * .36 + unit.bias + (input.drs ? .06 : 0));
      const gain = (1.32 + .16 * load) * effort;
      dl = lerp(sample(low[0], m), sample(high[0], n), blend) * gain;
      dr = lerp(sample(low[1], m), sample(high[1], n), blend) * gain;
      direct += (exhaust - this.intake) * (.024 + .020 * load + Math.max(0, unit.bias) * .08) - .0825 * exhaust;
    }
    this.left = .82 * Math.tanh(dl + direct + .165 * mechL);
    this.right = .82 * Math.tanh(dr + direct + .165 * mechR);
  }
}
