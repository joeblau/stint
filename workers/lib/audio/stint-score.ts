import type { Score, Zone } from "./score";
declare const sampleRate: number;
declare class AudioWorkletProcessor { port: MessagePort }
declare function registerProcessor(name: string, processor: typeof StintScore): void;

class Voice {
  zone!: Zone;
  key = 0; track = 0; age = 0; time = 0; step = 0; volume = 0;
  envelope = 0; release = 0; low = 0; alpha = 1;
}

/** Context suspend/resume freezes both transport and sustained voices. */
export class Sampler {
  private readonly voices = Array.from({length: 160}, () => new Voice());
  private readonly cursors: Uint32Array;
  private readonly expression: Float32Array;
  private readonly ticksPerSample: number;
  private count = 0;
  private tick = 0;
  constructor(private readonly score: Score, private readonly rate: number, offset = 0) {
    this.cursors = new Uint32Array(score.tracks.length);
    this.expression = new Float32Array(score.tracks.length).fill(1);
    this.ticksPerSample = score.ppq * 1e6 / (rate * score.tempo);
    if (offset > 0) this.seek(offset);
  }

  // Only used when the browser destroys an output context. A normal pause
  // suspends the clock and retains the exact sample, filter and reverb state.
  private seek(seconds: number) {
    this.tick = seconds*this.rate*this.ticksPerSample % this.score.end;
    const held = new Int32Array(128);
    for (let j = 0; j < this.score.tracks.length; j++) {
      held.fill(-1);
      const events = this.score.tracks[j];
      let n = 0;
      for (; n < events.length && events[n] < this.tick; n+=3) {
        const key = events[n+1], velocity = events[n+2];
        if (key === 128) this.expression[j] = velocity/127;
        else held[key] = velocity ? n : -1;
      }
      this.cursors[j] = n;
      for (let key = 0; key < held.length; key++) {
        const start = held[key];
        if (start === -1) continue;
        const before = this.count;
        this.event(j,key,events[start+2]);
        for (let i = before; i < this.count; i++) {
          const voice = this.voices[i];
          voice.age = Math.floor((this.tick-events[start])/this.ticksPerSample);
          voice.time += voice.age*voice.step;
        }
      }
    }
  }

  private event(track: number, key: number, velocity: number) {
    if (key === 128) { this.expression[track] = velocity/127; return; }
    if (!velocity) {
      for (let i = 0; i < this.count; ++i) {
        const v = this.voices[i];
        if (v.key === key && v.track === track && !v.release)
          v.release = Math.exp(-8/Math.max(1,v.zone.release*this.rate));
      }
      return;
    }
    const zones = this.score.presets[track];
    for (let i = 0; i < zones.length; ++i) {
      const z = zones[i];
      if (key < z.low || key > z.high || velocity < z.quiet || velocity > z.loud) continue;
      if (this.count === this.voices.length) return;
      const v = this.voices[this.count++];
      v.zone = z; v.key = key; v.track = track; v.time = z.sample;
      v.age = v.envelope = v.release = v.low = 0;
      v.step = z.rate / this.rate * 2**((key-z.root)/12);
      v.volume = (velocity/127)**2 / 32768;
      v.alpha = z.filter ? 1 - Math.exp(-2*Math.PI*z.filter/this.rate) : 1;
    }
  }

  render(left: Float32Array, right: Float32Array) {
    const { tracks, pcm } = this.score;
    for (let i = 0; i < left.length; ++i) {
      for (let j = 0; j < tracks.length; ++j) {
        const events = tracks[j];
        let n = this.cursors[j];
        while (n < events.length && events[n] <= this.tick) {
          this.event(j,events[n+1],events[n+2]);
          n += 3;
        }
        this.cursors[j] = n;
      }
      if (this.tick >= this.score.end) {
        this.tick -= this.score.end;
        this.cursors.fill(0);
      }
      this.tick += this.ticksPerSample;
      let l = 0, r = 0;
      for (let j = 0; j < this.count;) {
        const v = this.voices[j], z = v.zone;
        if (z.endLoop && v.time >= z.endLoop) v.time = z.startLoop + (v.time-z.endLoop) % (z.endLoop-z.startLoop);
        if (v.time >= z.end-1 || (v.release && v.envelope < .0001)) {
          this.voices[j] = this.voices[--this.count];
          this.voices[this.count] = v;
          continue;
        }
        const age = ++v.age/this.rate;
        if (v.release) v.envelope *= v.release;
        else if (age < z.attack) v.envelope = age/z.attack;
        else {
          const decay = age-z.attack-z.hold;
          v.envelope = decay <= 0 ? 1 : decay >= z.decay ? z.sustain : z.sustain**(decay/z.decay);
        }
        const p = Math.floor(v.time);
        v.low += (pcm[p] + (pcm[p+1]-pcm[p])*(v.time-p) - v.low)*v.alpha;
        const sound = v.low * v.volume * v.envelope * this.expression[v.track];
        l += sound*z.left; r += sound*z.right;
        v.time += z.vibrato && age > z.delay ? v.step*2**(z.vibrato*Math.sin((age-z.delay)*z.hz*2*Math.PI)) : v.step;
        j++;
      }
      left[i] = Math.tanh(l);
      right[i] = Math.tanh(r);
    }
  }
}

class StintScore extends (typeof AudioWorkletProcessor !== "undefined" ? AudioWorkletProcessor : class { declare port: MessagePort }) {
  private sampler?: Sampler;
  constructor() {
    super();
    this.port.onmessage = ({data}) => { this.sampler = new Sampler(data,sampleRate,data.offset); };
  }
  process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
    if (this.sampler) this.sampler.render(outputs[0][0],outputs[0][1]);
    return true;
  }
}
if (typeof registerProcessor !== "undefined") registerProcessor("stint-score",StintScore);
