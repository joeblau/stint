import { meters, deltaLon } from "./circuitRoute";
import type { PositionSample } from "./trajectory/types";
import type { Channel, Provenance } from "./types";

const bands = [0,70,105,140,175,215,255,300,360];
const unit = (n: number) => Math.max(0, Math.min(1,n));

/** Raw recordings can omit any subset of the car data feed. Never alter the source samples. */
export class TelemetryEstimator {
  private hint = 0;
  constructor(private samples: readonly PositionSample[]) {
    if (samples.length < 2) throw Error("At least two samples required");
  }
  private bracket(t: number) {
    const s = this.samples;
    let i = this.hint, high = s.length - 1;
    if (s[i].time > t) i = 0;
    for (let k = 0; k < 8 && i+1 < high && s[i+1].time <= t; k++) i++;
    if (s[i+1].time <= t) while (high - i > 1) {
      const mid = (i+high) >> 1;
      if (s[mid].time <= t) i = mid;
      else high = mid;
    }
    this.hint = i;
    const a = s[i], b = s[i+1], dt = b.time-a.time;
    return { a, b, dt, f: unit((t-a.time)/dt) };
  }
  private point(time: number) {
    const {a,b,f} = this.bracket(time);
    return { lat: a.latitude + (b.latitude-a.latitude)*f,
      lon: deltaLon(a.longitude + deltaLon(b.longitude-a.longitude)*f) };
  }
  private speed(t: number) {
    const {a,b,f} = this.bracket(t);
    if (a.speedKPH != null && b.speedKPH != null) return a.speedKPH + (b.speedKPH-a.speedKPH)*f;
    const from = Math.max(this.samples[0].time,t-.4), to = Math.min(this.samples.at(-1)!.time,t+.4);
    return to > from ? meters(this.point(from),this.point(to))*3.6/(to-from) : 0;
  }
  at(time: number) {
    const {a,b,dt,f} = this.bracket(time);
    const current = f === 1 ? b : a;
    const provenance = {} as Record<Channel,Provenance>;
    function channel<T>(key: Channel, actual: T | undefined | null, estimate: T): T {
      provenance[key] = actual == null ? "estimated" : "recorded";
      return actual ?? estimate;
    }
    const speedKPH = this.speed(time);
    provenance.speedKPH = a.speedKPH != null && b.speedKPH != null ? "recorded" : "estimated";
    const acceleration = (this.speed(time+.6)-this.speed(time-.6))/3.6/1.2;
    const pedal = (name: "throttle"|"brake") => {
      const x = a[name], y = b[name];
      return f === 0 ? x : f === 1 ? y : x != null && y != null ? x+(y-x)*f : undefined;
    };
    const throttle = channel("throttle",pedal("throttle"),acceleration > .4 ? unit(acceleration/6) : 0);
    const brake = channel("brake",pedal("brake"),acceleration < -.4 ? unit(-acceleration/8) : 0);
    const band = Math.min(7,bands.findLastIndex(v => speedKPH >= v));
    const gear = channel("gear",current.gear,band+1);
    const predicted = speedKPH <= 1 ? 4000 : Math.round(9500+3000*unit((speedKPH-bands[band])/(bands[band+1]-bands[band])));
    const recorded = a.gear === b.gear && dt <= 1 && a.rpm && b.rpm ? Math.round(a.rpm+(b.rpm-a.rpm)*f) : current.rpm;
    const rpm = channel("rpm",recorded,predicted);
    const drs = channel("drs",current.drs,throttle > .98 && speedKPH > 260);
    return { speedKPH, gear, throttle, brake, rpm, drs, acceleration, provenance };
  }
}
