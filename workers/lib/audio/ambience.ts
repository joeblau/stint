import { type Bank, clamp, S, type Stereo } from "./input";
import { alpha, fract, lerp, Resonator, sample, tau } from "./synth";

export function limitScale(peak: number) {
  const above = peak - .77;
  return above > 0 ? (.77 + above / (1 + above / .185)) / peak : 1;
}

export class Reflections {
  private readonly l: Float32Array;
  private readonly r: Float32Array;
  private readonly taps: number[];
  private count = 0;
  private dl = 0; private dr = 0; private il = 0; private ir = 0;
  left = 0; right = 0;

  constructor(private readonly rate: number) {
    const size = Math.ceil(4096 * rate/48000);
    this.l = new Float32Array(size);
    this.r = new Float32Array(size);
    this.taps = [911,1283,627,733,3049,3593].map(t => Math.round(t*rate/48000));
  }
  reset() { this.count = this.dl = this.dr = this.il = this.ir = 0; }
  private tap(ring: Float32Array, tap: number) {
    const i = this.count - this.taps[tap];
    return i < 0 ? 0 : ring[i % ring.length];
  }
  mix(l: number, r: number, city: number, tunnel: number, cockpit: number) {
    const wall = .045 + .13*city + .12*tunnel, roof = .26*tunnel;
    const damp = alpha(.32 + .27*tunnel, this.rate), feedback = .13 + .41*tunnel;
    const wet = .052 + .103*city + .15*tunnel, dry = 1 - .14*tunnel;
    this.dl = lerp(this.dl, this.tap(this.r,4), damp);
    this.dr = lerp(this.dr, this.tap(this.l,5), damp);
    const fieldL = l*dry + this.tap(this.r,0)*wall + this.tap(this.l,2)*roof + this.dl*wet;
    const fieldR = r*dry + this.tap(this.l,1)*wall + this.tap(this.r,3)*roof + this.dr*wet;
    const cursor = this.count++ % this.l.length;
    this.l[cursor] = l + this.dl * feedback; this.r[cursor] = r + this.dr * feedback;
    this.il = lerp(this.il, fieldL, alpha(.43,this.rate));
    this.ir = lerp(this.ir, fieldR, alpha(.43,this.rate));
    this.left = lerp(fieldL, this.il, cockpit*.71);
    this.right = lerp(fieldR, this.ir, cockpit*.71);
  }
}

export class FilmMicrophone {
  private readonly ring: Float32Array;
  private count = 0; private target = 0;
  private panL = 0; private panR = 0; private gainL = 0; private gainR = 0;
  private tl = 0; private tr = 0; private bass = 0; private sub = 0;
  delay = 0; blend = 0; left = 0; right = 0;
  constructor(private readonly rate: number) {
    this.ring = new Float32Array(Math.ceil(65536 * rate/48000));
  }
  reset() {
    this.count = this.target = this.panL = this.panR = this.gainL = this.gainR = this.tl = this.tr =
      this.bass = this.sub = this.delay = this.blend = 0;
  }
  position(meters: number, azimuth: number) {
    const next = Math.min(this.ring.length-3, meters * this.rate / 343);
    if (next > 0) {
      if (!this.target || Math.abs(next - this.delay) > .15*this.rate) this.delay = next;
      const gain = (12 / Math.max(7,meters)) ** .86;
      this.panL = Math.sqrt(1-.79*azimuth) * gain;
      this.panR = Math.sqrt(1+.79*azimuth) * gain;
    }
    this.target = next;
  }
  mix(l: number, r: number, cockpit: number) {
    const mid = (l+r)*.5, rate = this.rate;
    this.bass = lerp(this.bass, mid, alpha(.01623,rate));
    this.sub = lerp(this.sub, this.bass, alpha(.00444,rate));
    this.tl = lerp(this.tl,l,alpha(.274,rate));
    this.tr = lerp(this.tr,r,alpha(.274,rate));
    const side = .28-.66*cockpit, air = .17-.08*cockpit, body = (this.bass - this.sub)*(.47+.17*cockpit);
    this.left = l + (l-mid)*side + (l-this.tl)*air + body;
    this.right = r + (r-mid)*side + (r-this.tr)*air + body;
    const size = this.ring.length;
    this.ring[this.count++ % size] = mid;
    if (!this.target && this.blend < .0001) return;
    const a = alpha(.001,rate);
    if (this.target) this.delay += clamp((this.target - this.delay)*a,-.34,.34);
    this.gainL = lerp(this.gainL,this.panL,a);
    this.gainR = lerp(this.gainR,this.panR,a);
    const n = Math.floor(this.delay), i = this.count - 1 - n;
    this.blend = lerp(this.blend,this.target && i > 0 ? 1 : 0,alpha(.0012,rate));
    if (i <= 0) return;
    const delayed = lerp(this.ring[i % size],this.ring[(i-1) % size],this.delay-n) * this.blend * 1.23;
    this.left = this.left*(1-.8*this.blend) + delayed*this.gainL;
    this.right = this.right*(1-.8*this.blend) + delayed*this.gainR;
  }
}

const brightness = [1,1.22,1.12,1.05,.84];
class Rival {
  readonly rush = new Resonator();
  id = 0; seed = 0; target = 0; gain = 0; pan = .5; pitch = 600; air = 0; load = 0; pass = 0;
  private cursor = 0; private phase = 0; private filtered = 0;
  private targetPan = .5; private targetPitch = 600; private targetAir = 0;
  private targetLoad = 0; private targetPass = 0; private unit = 0;
  left = 0; right = 0;
  constructor(private readonly rate: number, private readonly bank: Bank) {}
  private get wave(): Stereo | undefined { return this.bank.Pursuit; }
  reset() {
    this.id = this.seed = this.target = this.gain = this.phase = this.filtered = this.pass = this.targetPass = 0;
    this.rush.reset();
  }
  assign(id: number, seed: number, data: Float32Array, i: number) {
    this.target = data[i+2]; this.targetPan = data[i+3]; this.targetPitch = data[i+4];
    this.targetAir = data[i+5]; this.targetLoad = data[i+6]; this.targetPass = data[i+7]; this.unit = data[i+8];
    if (this.id !== id) {
      const phaseSeed = Number.isFinite(seed) && seed > 0 ? Math.trunc(seed) : id;
      this.id = id;
      this.seed = phaseSeed;
      this.cursor = phaseSeed % (this.wave ? this.wave[0].length - 1 : 48000);
      this.phase = (phaseSeed % 48000)/48000;
      this.pitch = this.targetPitch; this.pan = this.targetPan; this.air = this.targetAir;
      this.load = this.targetLoad; this.pass = this.filtered = this.gain = 0;
      this.rush.reset();
    }
  }
  synth(noise: number) {
    const sr = this.rate;
    this.gain = lerp(this.gain,this.target,alpha(this.target > this.gain ? .0022 : .0012,sr));
    this.pan = lerp(this.pan,this.targetPan,alpha(.0025,sr));
    this.pitch = lerp(this.pitch,this.targetPitch,alpha(.0018,sr));
    this.air = lerp(this.air,this.targetAir,alpha(.0015,sr));
    this.load = lerp(this.load,this.targetLoad,alpha(.0018,sr));
    this.pass = lerp(this.pass,this.target ? this.targetPass : 0,alpha(.0035,sr));
    this.phase = fract(this.phase + .5*this.pitch/sr);
    const w = tau*this.phase, b = brightness[this.unit];
    const synth = Math.sin(2*w)*.56 + Math.sin(4*w+.35)*.28*b +
      Math.sin(w)*(this.unit === 4 ? .34 : .18) + Math.sin(6*w+.7)*.12*b*this.load;
    let raw = .115*synth;
    if (this.wave) {
      if (this.cursor >= this.wave[0].length-1) this.cursor %= this.wave[0].length-1;
      raw = .39*(sample(this.wave[0],this.cursor) + sample(this.wave[1],this.cursor)) + .075*synth;
      this.cursor = (this.cursor + clamp(this.pitch/600,.24,2.4)*48000/sr) % (this.wave[0].length-1);
    }
    this.filtered = lerp(this.filtered,raw,alpha(clamp(this.air*this.air*.85+.07,.08,.92),sr));
    let signal = this.filtered * (.58 + .42*this.load) * this.gain * .62;
    if (this.pass > .002) signal += this.rush.filter(noise,320+this.pass*1050,1.5,sr)*this.pass*.095;
    this.left = Math.cos(this.pan*Math.PI/2)*signal;
    this.right = Math.sin(this.pan*Math.PI/2)*signal;
  }
}

export class Ambience {
  readonly reflections: Reflections;
  readonly microphone: FilmMicrophone;
  readonly rivals: Rival[];
  private readonly wind = new Resonator();
  private readonly pads = new Resonator();
  private readonly tyre = new Resonator();
  private readonly sparks = new Resonator();
  private readonly rush = new Resonator();
  private readonly scene = new Float32Array(S.length);
  private readonly smooth = new Float32Array(S.rivals);
  private readonly rates: number[];
  private seed = 0x3457; private rainSeed = 0x392;
  private fans = 0; private crowd = 0; private tick = 0;
  private padA = 0; private padB = 0; private kerb = 0;
  private sprayH = 0; private sprayL = 0;
  private aerialL = 0; private aerialR = 0;
  private active = false;
  constructor(readonly rate: number, readonly bank: Bank = {}) {
    this.reflections = new Reflections(rate);
    this.microphone = new FilmMicrophone(rate);
    this.rivals = Array.from({length: 6}, () => new Rival(rate,bank));
    this.rates = [.0006,.0006,.00020,.001,.00045,.002,.0022,.0024,.0045,.003,.0035,.0035,.003,
      .00024,.0006,.0006,0,0,0,0,.0006].map(x => alpha(x,rate));
  }
  reset() {
    if (!this.active) return;
    this.active = false;
    this.scene.fill(0); this.smooth.fill(0);
    this.fans = this.crowd = this.tick = this.padA = this.padB = this.kerb = this.sprayH = this.sprayL =
      this.sprayRightH = this.sprayRightL = this.aerialL = this.aerialR = 0;
    this.wind.reset(); this.pads.reset(); this.tyre.reset(); this.sparks.reset(); this.rush.reset();
    this.microphone.reset(); this.reflections.reset();
    for (let i = 0; i < 6; ++i) this.rivals[i].reset();
  }
  set(data: Float32Array) {
    if (!data[S.active]) return this.reset();
    this.active = true;
    this.scene.set(data);
    this.microphone.position(data[S.mic] ? data[S.meters] : 0, data[S.pan]);
    for (let i = 0; i < 6; ++i) this.rivals[i].target = 0;
    // Retain driver slots across sorted order changes. Fade absent voices before reusing.
    // data[i] holds the collision-free voice identity; data[i+1] holds the deterministic phase seed.
    let claimed = 0;
    for (let pass = 0; pass < 2; pass++) {
      for (let i = S.rivals as number; i < data.length; i += S.stride) {
        const id = data[i];
        if (!Number.isFinite(id) || id <= 0) break;
        const seed = data[i+1];
        let match = -1, quiet = -1;
        for (let j = 0; j < 6; j++) {
          const voice = this.rivals[j];
          if (id === voice.id) match = j;
          if (!(claimed & (1 << j)) && !voice.target && (quiet < 0 || voice.gain < this.rivals[quiet].gain)) quiet = j;
        }
        if (!pass) {
          if (match >= 0 && !(claimed & (1 << match))) {
            claimed |= 1 << match;
            this.rivals[match].assign(id,seed,data,i);
          }
        } else if (match < 0 && quiet >= 0 && this.rivals[quiet].gain < .0005) {
          claimed |= 1 << quiet;
          this.rivals[quiet].assign(id,seed,data,i);
        }
      }
    }
  }
  render(left: Float32Array, right: Float32Array, end: number) {
    if (!this.active) return;
    const s = this.smooth, sr = this.rate, map = this.scene[S.map];
    const grandstand = this.bank.Grandstand;
    for (let i = 0; i < end; i++) {
      for (let j = 0; j < this.rates.length; ++j) s[j] += (this.scene[j]-s[j])*this.rates[j];
      this.seed = (Math.imul(this.seed,1664525)+1013904223)|0;
      const noise = this.seed/2147483648;
      this.fans = lerp(this.fans,noise,alpha(.21,sr));
      const speed = s[S.speed], tunnel = s[S.tunnel], cockpit = s[S.cockpit];
      const wind = this.wind.filter(noise,230+speed*420,1.15,sr)*speed*speed*.052*s[S.wind]*(1-.72*tunnel);
      const brake = s[S.brake], bite = Math.max(0,brake-.08)*clamp(speed*2.2);
      this.padA = fract(this.padA + (2780+420*brake+310*speed)/sr);
      this.padB = fract(this.padB + (4120+610*brake+440*speed)/sr);
      const squeal = (.65*Math.sin(tau*this.padA)+.35*Math.sin(tau*this.padB))*(.70+.30*this.fans)*.014;
      const brakes = (squeal + this.pads.filter(noise,1750+650*speed,2.6,sr)*.018)*bite;
      const corner = s[S.corner];
      const tyres = this.tyre.filter(noise,520+540*corner,2.3,sr)*.036*Math.max(0,corner-.12)*clamp(speed*1.8);
      this.kerb = fract(this.kerb+(24+88*speed)/sr);
      const w = tau*this.kerb;
      const kerb = (Math.sin(w)+.42*Math.sin(2*w+.3)+.18*Math.sin(3*w+.6))*s[S.kerb]*speed*.092*s[S.chassis];
      if (s[S.scrape] > .05 && noise > .986) this.tick = 1;
      this.tick *= 1-alpha(.035,sr);
      const sparks = this.sparks.filter(noise*this.tick,3950+900*speed,4.2,sr)*s[S.scrape]*.085;
      const rush = this.rush.filter(noise,360+1150*s[S.rush],1.45,sr)*s[S.rush]*.115;
      const pan = (.5+.45*s[S.pan])*Math.PI/2;
      this.rainSeed = (Math.imul(this.rainSeed,22695477)+1)|0;
      this.sprayH = lerp(this.sprayH, noise, alpha(.52,sr));
      this.sprayL = lerp(this.sprayL, noise, alpha(.14,sr));
      const spray = .058*s[S.rain]*speed*(1-tunnel)*(map ? .45 : 1);
      const bed = wind + (brakes+tyres+sparks)*s[S.chassis];
      const l = left[i]+bed+kerb*(1-.35*s[S.side])+Math.cos(pan)*rush + (this.sprayH-this.sprayL)*spray;
      const r = right[i]+bed+kerb*(1+.35*s[S.side])+Math.sin(pan)*rush + this.rightSpray()*spray;
      this.reflections.mix(l,r,s[S.city],tunnel,cockpit);
      this.microphone.mix(this.reflections.left,this.reflections.right,cockpit);
      const crowd = s[S.crowd]*Math.sqrt(s[S.crowd])*.115*s[S.crowdExposure]*(1-.94*tunnel);
      let ml = this.microphone.left + crowd*(grandstand ? sample(grandstand[0],this.crowd) : this.fans*.35);
      let mr = this.microphone.right + crowd*(grandstand ? sample(grandstand[1],this.crowd) : this.fans*.35);
      if (grandstand) this.crowd = (this.crowd+48000/sr)%(grandstand[0].length-1);
      for (let j = 0; j < 6; ++j) {
        const voice = this.rivals[j];
        if (!voice.target && voice.gain < .00001) continue;
        voice.synth(noise);
        ml += voice.left; mr += voice.right;
      }
      this.aerialL = lerp(this.aerialL,ml,alpha(.24,sr));
      this.aerialR = lerp(this.aerialR,mr,alpha(.24,sr));
      ml = lerp(ml,this.aerialL,s[S.aerial]); mr = lerp(mr,this.aerialR,s[S.aerial]);
      const scale = limitScale(Math.max(Math.abs(ml),Math.abs(mr)));
      left[i] = ml*scale; right[i] = mr*scale;
    }
  }
  private sprayRightH = 0; private sprayRightL = 0;
  private rightSpray() {
    const noise = this.rainSeed/2147483648;
    this.sprayRightH = lerp(this.sprayRightH, noise, alpha(.52,this.rate));
    this.sprayRightL = lerp(this.sprayRightL, noise, alpha(.14,this.rate));
    return this.sprayRightH-this.sprayRightL;
  }
}
