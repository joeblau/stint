import { AudioPacket, type Bank, SpatialSceneBox, highWord, lowWord } from "./input";
import { EngineSynthesizer } from "./synth";
import { Ambience } from "./ambience";

declare const sampleRate: number;
declare class AudioWorkletProcessor { port: MessagePort }
declare function registerProcessor(name: string, processor: typeof StintEngine): void;

export class EngineProcessor {
  private readonly synth: EngineSynthesizer;
  private readonly ambience: Ambience;
  private remaining = 0;
  private source = -1;
  constructor(readonly rate: number, bank: Bank) {
    this.synth = new EngineSynthesizer(rate,bank);
    this.ambience = new Ambience(rate,bank);
  }
  submit(word: bigint, scene: Float32Array) {
    this.submitParts(Number(word & 0xffffffffn),Number(word >> 32n),scene);
  }
  submitParts(lo: number, hi: number, scene: Float32Array) {
    if (lo === 0xffffffff && hi === 0xffffffff) return;
    const source = hi >>> 24;
    if (source !== this.source || !(lo & 65535)) this.ambience.reset();
    this.source = source;
    this.synth.setParts(lo,hi);
    this.remaining = (lo & 65535) ? Math.round(this.rate*.5) : 0;
    if (this.remaining) this.ambience.set(scene);
  }
  render(left: Float32Array, right: Float32Array) {
    const count = Math.min(this.remaining, left.length);
    if (count) {
      this.synth.render(left,right,0,count);
      this.ambience.render(left,right,count);
      this.remaining -= count;
      if (!this.remaining) {
        this.synth.setParts(0,0);
        this.ambience.reset();
      }
    }
    if (count < left.length) this.synth.render(left,right,count,left.length);
  }
}

class StintEngine extends (typeof AudioWorkletProcessor !== "undefined" ? AudioWorkletProcessor : class { declare port: MessagePort }) {
  private readonly engine: EngineProcessor;
  private readonly box?: SpatialSceneBox;
  private readonly benchmark: boolean;
  private elapsed = 0;
  private readonly histogram = new Uint32Array(512);
  private readonly stats = { quanta: 0, maxUs: null as number | null, p95Us: null as number | null, underruns: 0 };
  constructor({processorOptions}: {processorOptions: {buffer?: SharedArrayBuffer; bench?: boolean}}) {
    super();
    const bank: Bank = {};
    this.engine = new EngineProcessor(sampleRate,bank);
    this.benchmark = !!processorOptions.bench;
    if (processorOptions.buffer) this.box = new SpatialSceneBox(processorOptions.buffer);
    this.port.onmessage = ({data}) => {
      if (data?.bank) Object.assign(bank,data.bank);
      else if (data instanceof ArrayBuffer) {
        const packet = new AudioPacket(data);
        this.engine.submitParts(packet.words[lowWord],packet.words[highWord],packet.scene);
        this.port.postMessage(data,[data]);
      } else if (data === "stop") {
        this.engine.submitParts(0,0,this.empty);
      }
    };
  }
  private readonly empty = new Float32Array(0);
  process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
    const start = this.benchmark && typeof performance !== "undefined" ? performance.now() : -1;
    const packet = this.box?.read();
    if (packet) this.engine.submitParts(Atomics.exchange(packet.words,lowWord,0xffffffff),
      Atomics.exchange(packet.words,highWord,0xffffffff),packet.scene);
    this.engine.render(outputs[0][0],outputs[0][1]);
    if (this.benchmark) this.measure(start,outputs[0][0].length);
    return true;
  }
  private measure(start: number, frames: number) {
    const stats = this.stats;
    ++stats.quanta;
    if (start >= 0) {
      const us = (performance.now()-start)*1000;
      stats.maxUs = Math.max(stats.maxUs ?? 0,us);
      ++this.histogram[Math.min(511,Math.floor(us/10))];
      if (us > 1e6*frames/sampleRate) stats.underruns++;
    }
    this.elapsed += frames;
    if (this.elapsed < sampleRate) return;
    this.elapsed -= sampleRate;
    if (start >= 0) {
      let n = 0;
      for (let i = 0; i < this.histogram.length; ++i) {
        n += this.histogram[i];
        if (n >= stats.quanta*.95) { stats.p95Us = 10*(i+1); break; }
      }
    }
    this.port.postMessage(stats);
    stats.quanta = stats.underruns = 0;
    stats.maxUs = stats.p95Us = null;
    this.histogram.fill(0);
  }
}

if (typeof registerProcessor !== "undefined") registerProcessor("stint-engine",StintEngine);
