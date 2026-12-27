import { dataUrl } from "@stint/replay-core/assets";
import type { Camera, RaceFrame, Replay } from "@stint/replay-core/types";
import { AudioPacket, type Bank, decodePCM, packInput, SpatialSceneBox } from "./audio/input";
import { type Acoustics, type SceneInfo, SceneWriter } from "./audio/scene";

let recordings: Promise<Bank> | undefined;
async function loadBank() {
  const bank: Bank = {};
  await Promise.all((["Montreal", "Monza", "Pursuit", "Grandstand"] as const).map(async key => {
    try {
      const response = await fetch(dataUrl("audio/"+key+".wav"),{signal: AbortSignal.timeout(8000)});
      if (response.ok) bank[key] = decodePCM(await response.arrayBuffer());
    } catch { /* Keep synthesis running with missing or corrupt recordings. */ }
  }));
  return bank;
}

export function audioContext() {
  try { return new AudioContext({sampleRate: 48000, latencyHint:"interactive"}); }
  catch { return new AudioContext(); }
}

/** One race graph for the engine, ambience and radio. The music clock is independent. */
export class RaceAudio {
  private context?: AudioContext;
  private worklet?: AudioWorkletNode;
  private volume?: GainNode;
  private duck?: GainNode;
  private radio?: GainNode;
  private engineLevel = 1;
  private radioLevel = 1;
  private speaking = false;
  private loading?: Promise<void>;
  private readonly scene = new SceneWriter();
  private readonly pool: AudioPacket[] = [];
  private box?: SpatialSceneBox;
  private lastMap = -Infinity;
  private source = 0;
  private driver = "";
  private seek?: number;
  private replay?: Replay;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private active = false;
  private recovering?: AudioContext;
  private graphRate = 0;

  // The coordinator supplies the policy for these callbacks.
  allowed = () => true;
  ready = () => true;
  interrupted = () => {};
  routeChanged?: () => void;
  failed = (_error: unknown) => {};

  private graph() {
    if (this.context && this.context.state !== "closed") return this.context;
    this.releaseGraph();
    const ctx = this.context = audioContext();
    this.graphRate = ctx.sampleRate;
    const master = ctx.createGain();
    master.connect(ctx.destination);
    this.volume = ctx.createGain();
    this.volume.gain.value = this.engineLevel ** 2;
    this.volume.connect(master);
    this.duck = ctx.createGain();
    this.duck.connect(this.volume);
    this.radio = ctx.createGain();
    this.radio.gain.value = this.radioLevel ** 2;
    this.radio.connect(master);
    ctx.onstatechange = this.recover;
    return ctx;
  }

  setVolumes(engine: number, radio: number) {
    this.engineLevel = engine; this.radioLevel = radio;
    const now = this.context?.currentTime ?? 0;
    this.volume?.gain.setTargetAtTime(engine ** 2,now,.015);
    this.radio?.gain.setTargetAtTime(radio ** 2,now,.015);
  }

  setSpeaking(active: boolean) {
    this.speaking = active;
    this.duck?.gain.setTargetAtTime(active ? .32 : 1,this.context?.currentTime ?? 0,active ? .04 : .11);
    if (active) { this.cancelIdle(); this.recover(); }
    else this.idle();
  }

  /** Invoke synchronously in the gesture, before waiting for any network or decoding. */
  async unlock() {
    const ctx = this.graph();
    this.cancelIdle();
    try {
      if (ctx.state !== "running") await ctx.resume();
      if (ctx !== this.context) return;
      this.loading ??= this.load(ctx);
      await this.loading;
    } catch (error) {
      if (ctx !== this.context) return;
      this.loading = undefined;
      throw error;
    } finally {
      if (ctx === this.context) this.idle();
    }
  }

  /** Auto-play may be the first channel used, with race sound disabled. */
  async primeRadio() {
    await this.radioBus();
    this.idle();
  }

  async radioBus() {
    const ctx = this.graph();
    this.cancelIdle();
    if (ctx.state !== "running") await ctx.resume();
    if (ctx !== this.context) throw Error("Team radio playback did not complete.");
    return { ctx, gain: this.radio! };
  }

  private async load(ctx: AudioContext) {
    if (!ctx.audioWorklet) throw Error("AudioWorklet requires a secure browser connection.");
    void fetch(dataUrl("venues/acoustics.json")).then(async r => {
      if (r.ok) this.scene.data = await r.json() as Acoustics;
    }).catch(() => {});
    // Start the synth immediately. Sample recordings can arrive later, and
    // network failure must never block the pure synthesis path.
    const bank = recordings ??= loadBank();
    await ctx.audioWorklet.addModule(dataUrl("audio/stint-engine.js"));
    if (this.context !== ctx) return;
    this.box = globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== "undefined" ? new SpatialSceneBox() : undefined;
    if (!this.box) for (let i = 0; i < 8; i++) this.pool.push(new AudioPacket());
    const node = this.worklet = new AudioWorkletNode(ctx,"stint-engine",{
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: {buffer:this.box?.buffer,bench:"__stintBench" in window || new URLSearchParams(location.search).has("bench")},
    });
    node.port.onmessage = ({data}) => {
      if (node !== this.worklet) return;
      if (data instanceof ArrayBuffer) this.pool.push(new AudioPacket(data));
      else if (data?.quanta) window.dispatchEvent(new CustomEvent("stint:audio",{detail:data}));
    };
    node.onprocessorerror = () => {
      if (node !== this.worklet) return;
      this.interrupted();
      this.releaseGraph();
      this.failed(Error("The engine audio processor stopped."));
    };
    node.connect(this.duck!);
    void bank.then(recordings => {
      if (node !== this.worklet) return;
      // Keep the decoded master available for audio-route recovery.
      const payload = structuredClone(recordings);
      node.port.postMessage({bank:payload},Object.values(payload).flat().map(samples => samples.buffer as ArrayBuffer));
    });
  }

  private cancelIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private idle() {
    this.cancelIdle();
    if (this.active || this.speaking || !this.context) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (!this.active && !this.speaking && this.context?.state === "running") void this.context.suspend().catch(() => {});
    },60);
  }

  silence() {
    if (!this.active) {
      if (this.idleTimer === undefined && this.context?.state === "running") this.idle();
      return;
    }
    this.active = false; this.source = (this.source+1)&255;
    this.lastMap = -Infinity;
    if (this.box) this.box.publish(0n);
    else this.worklet?.port.postMessage("stop");
    this.idle();
  }

  update(frame: RaceFrame, driver: string, camera: Camera, info: SceneInfo) {
    if (!this.allowed() || !this.ready()) return this.silence();
    if (!this.worklet) return;
    const hero = frame.cars.find(c => c.driver.id === driver);
    if (!hero?.visible || !hero.rpm) return this.silence();
    if (info.replay !== this.replay || driver !== this.driver || this.seek !== info.seekRevision) {
      if (info.replay !== this.replay) this.scene.install(info.replay);
      this.replay = info.replay; this.driver = driver; this.seek = info.seekRevision;
      this.silence();
    }
    if (!this.active) {
      this.active = true;
      this.cancelIdle();
      this.recover();
    }
    const map = camera === "map", now = performance.now();
    if (map && now-this.lastMap < 32) return;
    this.lastMap = map ? now : -Infinity;
    const packet = this.box?.next ?? this.pool.pop();
    if (!packet) return; // Bounded backpressure if the worklet is interrupted.
    this.scene.write(packet.scene,frame,hero,camera,info);
    const word = packInput(hero,this.scene.supplier(hero),this.source,map);
    if (this.box) this.box.publish(word);
    else {
      packet.word[0] = word;
      this.worklet.port.postMessage(packet.buffer,[packet.buffer as ArrayBuffer]);
    }
  }

  recover = () => {
    const ctx = this.context;
    if (!ctx) return;
    // Device switches normally leave the context and its clock intact. A
    // closed graph or an output sample-rate change needs a fresh processor.
    if (ctx.state === "closed" || this.graphRate !== ctx.sampleRate) {
      const restart = this.allowed() && (this.active || !!this.loading);
      const resumeClip = this.routeChanged;
      this.speaking = false;
      this.releaseGraph();
      if (resumeClip) resumeClip();
      else this.interrupted();
      if (restart) void this.unlock().catch(error => {
        if (this.allowed() && error?.name !== "NotAllowedError") this.failed(error);
      });
      return;
    }
    if (this.recovering === ctx || ctx.state === "running" || (!this.active && !this.speaking)) return;
    this.recovering = ctx;
    void ctx.resume().catch(error => {
      if (ctx !== this.context || error?.name === "NotAllowedError") return;
      if (this.speaking) this.interrupted();
      if (this.active && this.allowed()) this.failed(error);
    }).finally(() => {
      if (this.recovering === ctx) this.recovering = undefined;
      if (ctx === this.context && !this.active && !this.speaking) this.idle();
    });
  };

  private releaseGraph() {
    this.cancelIdle();
    this.recovering = undefined;
    this.worklet?.disconnect();
    this.worklet?.port.close();
    this.worklet = this.box = this.loading = undefined;
    this.pool.length = 0;
    if (this.context) {
      this.context.onstatechange = null;
      if (this.context.state !== "closed") void this.context.close().catch(() => {});
    }
    this.context = this.volume = this.duck = this.radio = undefined;
  }

  dispose() {
    this.silence();
    this.routeChanged = undefined;
    this.speaking = false;
    this.replay = undefined; this.driver = "";
    this.releaseGraph();
  }
}
