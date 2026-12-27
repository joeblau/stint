import { expect, test } from "bun:test";
import { AudioCoordinator } from "../../lib/audio/coordinator";
import { store, stored } from "../../lib/audio/music-store";
import { Soundtrack, invalidMusic } from "../../lib/audio/soundtrack";
import { RadioVoice } from "../../lib/audio/radio";
import { RaceAudio } from "../../lib/engine";
import { defaults } from "../../lib/preferences";

const race = { prefs:{ ...defaults, audio:true }, musicScreen:false, suspended:false, hidden:false };
const flush = () => new Promise<void>(resolve => setTimeout(resolve,0));

/** Restore Bun's globals exactly even if an assertion fails. */
function inject(target: object, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target,name);
  Object.defineProperty(target,name,{configurable:true,value});
  return () => {
    if (descriptor) Object.defineProperty(target,name,descriptor);
    else Reflect.deleteProperty(target,name);
  };
}

test("pagehide, freeze and visibility are independent holds and stale unlock failures stay silent", async () => {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(),{hidden:false});
  const devices = new EventTarget();
  const restore = [
    inject(globalThis,"window",win),inject(globalThis,"document",doc),inject(navigator,"mediaDevices",devices),
  ];
  const coordinator = new AudioCoordinator();
  let unlocks = 0, stops = 0, routes = 0, holds = 0, plays = 0;
  let reject!: (error: Error) => void;
  coordinator.music.restore = async () => {};
  coordinator.music.play = async () => { plays++; };
  coordinator.music.pause = () => { holds++; };
  coordinator.stopRadio = () => { stops++; };
  coordinator.race.recover = () => { routes++; };
  coordinator.race.unlock = async () => {
    if (++unlocks === 1) await new Promise<void>((_,fail) => { reject = fail; });
  };
  const unmount = coordinator.mount();
  try {
    coordinator.sync(race);
    expect(unlocks).toBe(0);
    win.dispatchEvent(new Event("pointerdown"));
    win.dispatchEvent(new Event("keydown"));
    expect(unlocks).toBe(1);
    win.dispatchEvent(new Event("pagehide"));
    doc.dispatchEvent(new Event("freeze"));
    coordinator.sync(race);
    expect(stops).toBe(1);
    expect(coordinator.canPlayRadio).toBe(false);
    win.dispatchEvent(new Event("pageshow"));
    expect(coordinator.canPlayRadio).toBe(false);
    doc.dispatchEvent(new Event("resume"));
    expect(coordinator.canPlayRadio).toBe(true);
    expect(unlocks).toBe(2);
    reject(Error("Stale worklet load"));
    await flush();
    expect(coordinator.error).toBeUndefined();
    const before = routes;
    devices.dispatchEvent(new Event("devicechange"));
    expect(routes).toBe(before+1);
    coordinator.sync({...race,musicScreen:true});
    expect(plays).toBe(1);
    expect(stops).toBe(2);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(holds).toBe(1);
    win.dispatchEvent(new Event("pageshow"));
    expect(plays).toBe(1);
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(plays).toBe(2);
  } finally {
    unmount();
    for (const undo of restore) undo();
  }
  const before = routes;
  devices.dispatchEvent(new Event("devicechange"));
  win.dispatchEvent(new Event("pointerdown"));
  expect(routes).toBe(before);
  expect(coordinator.canPlayRadio).toBe(false);
});

class Gain {
  calls: number[][] = [];
  gain = {
    value:1,
    cancelScheduledValues:() => {},
    setValueAtTime:(value:number) => { this.gain.value = value; },
    linearRampToValueAtTime:(...args: number[]) => { this.gain.value = args[0]; this.calls.push(args); },
    setTargetAtTime:(...args: number[]) => this.calls.push(args),
  };
  connect() { return this; }
}

class Output {
  state = "running";
  sampleRate = 48000;
  currentTime = 2;
  resumes = 0;
  gains: Gain[] = [];
  onstatechange: (()=>void) | null = null;
  createGain() { const gain = new Gain(); this.gains.push(gain); return gain; }
  async resume() { this.resumes++; this.state = "running"; }
  async suspend() { this.state = "suspended"; }
  async close() { this.state = "closed"; }
}

test("an uncached score stays optional offline and retries after reconnection", async () => {
  const win = new EventTarget();
  let requests = 0;
  const restore = [
    inject(globalThis,"window",win), inject(globalThis,"document",new EventTarget()),
    inject(globalThis,"AudioContext",Output), inject(navigator,"serviceWorker",{controller:{}}),
    inject(globalThis,"fetch",async () => { requests++; return new Response(null,{status:204}); }),
  ];
  const coordinator = new AudioCoordinator();
  coordinator.music.restore = async () => {};
  const unmount = coordinator.mount();
  try {
    coordinator.sync({...race, musicScreen:true, prefs:{...race.prefs, soundtrack:true}});
    win.dispatchEvent(new Event("online"));
    expect(requests).toBe(0);
    win.dispatchEvent(new Event("pointerdown"));
    await flush();
    expect(requests).toBe(2);
    expect(coordinator.error).toBeUndefined();
    expect(coordinator.music.playing).toBeFalse();
    win.dispatchEvent(new Event("online"));
    await flush();
    expect(requests).toBe(4);
    expect(coordinator.error).toBeUndefined();
  } finally {
    unmount();
    for (const undo of restore) undo();
  }
});

test("ducking and output recovery coalesce interruptions and reject stale routes", async () => {
  const restore = inject(globalThis,"AudioContext",Output);
  const audio = new RaceAudio();
  let interrupted = 0;
  audio.interrupted = () => { interrupted++; audio.setSpeaking(false); };
  try {
    const output = (await audio.radioBus()).ctx as unknown as Output;
    audio.setVolumes(.5,.25);
    expect(output.gains[1].calls[0]).toEqual([.25,2,.015]);
    expect(output.gains[3].calls[0]).toEqual([.0625,2,.015]);
    audio.setSpeaking(true);
    expect(output.gains[2].calls[0]).toEqual([.32,2,.04]);
    output.state = "interrupted";
    output.onstatechange!();
    audio.recover();
    await flush();
    expect(output.resumes).toBe(1);
    audio.setSpeaking(false);
    expect(output.gains[2].calls[1]).toEqual([1,2,.11]);
    output.state = "suspended";
    output.onstatechange!();
    expect(output.resumes).toBe(1);
    audio.setSpeaking(true);
    expect(output.resumes).toBe(2);
    output.sampleRate = 44100;
    audio.recover();
    expect(output.state).toBe("closed");
    expect(interrupted).toBe(1);
    expect(output.onstatechange).toBeNull();
    const next = (await audio.radioBus()).ctx as unknown as Output;
    expect(next).not.toBe(output);
    expect(next.gains[3].gain.value).toBe(.0625);
    next.state = "closed";
    next.onstatechange!();
    expect(interrupted).toBe(2);
  } finally {
    audio.dispose();
    restore();
  }
});

test("a late context resume cannot revive or disable a disposed race", async () => {
  const restore = inject(globalThis,"AudioContext",Output);
  const audio = new RaceAudio();
  let failures = 0;
  audio.failed = () => { failures++; };
  try {
    const ctx = (await audio.radioBus()).ctx as unknown as Output;
    let reject!: (reason: Error) => void;
    ctx.resume = () => new Promise<void>((_,fail) => { reject = fail; });
    audio.setSpeaking(true);
    ctx.state = "interrupted";
    audio.recover();
    audio.dispose();
    reject(Error("Lost the old output"));
    await flush();
    expect(failures).toBe(0);
    expect(ctx.state).toBe("closed");
    expect(ctx.onstatechange).toBeNull();
  } finally {
    audio.dispose();
    restore();
  }
});

test("clearing storage or leaving during music validation cancels stale decodes", async () => {
  let reject!: (reason: Error) => void;
  class Decoder extends Output {
    decodeAudioData() {
      return new Promise<AudioBuffer>((_,fail) => { reject = fail; });
    }
  }
  const restore = inject(globalThis,"AudioContext",Decoder);
  const coordinator = new AudioCoordinator();
  coordinator.music.restore = async () => {};
  let updates = 0;
  coordinator.update = () => { updates++; };
  try {
    for (const cancel of [coordinator.music.clearStored, () => coordinator.music.dispose()]) {
      const pending = coordinator.replace(new File(["bad"],"broken.m4a"));
      await flush();
      cancel();
      reject(Error("Decoder lost the old route"));
      await pending;
      expect(coordinator.error).toBeUndefined();
      expect(coordinator.music.name).toBe("Stint score");
      expect(coordinator.busy).toBe(false);
      expect(updates).toBe(0);
    }
  } finally {
    coordinator.music.dispose();
    restore();
  }
});

class PlaybackOutput extends Output {
  static all: PlaybackOutput[] = [];
  constructor() { super(); PlaybackOutput.all.push(this); }
  offsets: number[] = [];
  stopped = 0;
  createBufferSource() {
    return {
      context:this,
      start:(_when:number,offset:number) => this.offsets.push(offset),
      stop:() => this.stopped++,
      connect:() => {},
      disconnect:() => {},
    };
  }
  async decodeAudioData(bytes: ArrayBuffer) {
    if (!bytes.byteLength) throw Error("Bad audio");
    return {duration:10};
  }
}

test("radio follows a new output clock and a pending rebind cannot restart a stopped clip", async () => {
  const restore = inject(globalThis,"AudioContext",PlaybackOutput);
  const audio = new RaceAudio();
  let done = 0;
  const voice = new RadioVoice(audio,{duration:10} as AudioBuffer,() => { done++; });
  try {
    await voice.play();
    const first = PlaybackOutput.all.at(-1)!;
    expect(first.offsets).toEqual([0]);
    first.currentTime += 1.25;
    first.state = "closed";
    first.onstatechange!();
    await flush();
    const second = PlaybackOutput.all.at(-1)!;
    expect(second).not.toBe(first);
    expect(second.offsets).toEqual([1.25]);
    expect(second.gains[2].calls[0]).toEqual([.32,2,.04]);
    second.currentTime += 2;
    expect(voice.elapsed).toBe(3.25);
    second.sampleRate = 44100;
    audio.recover();
    voice.stop();
    await flush();
    expect(PlaybackOutput.all.at(-1)!.offsets).toEqual([]);
    expect(done).toBe(0);
    expect(audio.routeChanged).toBeUndefined();
  } finally {
    voice.stop();
    audio.dispose();
    PlaybackOutput.all.length = 0;
    restore();
  }
});

test("atomic OPFS fallback preserves the last valid file and looping position through output loss", async () => {
  let file: Blob | undefined, fail = false, aborts = 0;
  const directory = {
    async getFileHandle(_name:string,options?:{create:boolean}) {
      if (!file && !options?.create) throw new DOMException("No file","NotFoundError");
      return {
        getFile:async () => file,
        createWritable:async () => {
          let staged: Blob;
          return {
            write:async (data:Blob) => { staged = data; },
            close:async () => {
              if (fail) throw Error("Quota exceeded");
              file = staged;
            },
            abort:async () => { aborts++; },
          };
        },
      };
    },
    removeEntry:async () => { file = undefined; },
  };
  const undo = [
    inject(globalThis,"AudioContext",PlaybackOutput),inject(globalThis,"indexedDB",undefined),
    inject(navigator,"storage",{getDirectory:async () => directory}),
  ];
  const music = new Soundtrack(), restored = new Soundtrack();
  try {
    const original = new File(["original"],"Journée.wav",{type:"audio/wav"});
    expect(await music.replace(original)).toBeTrue();
    expect(music.name).toBe("Journée");
    await expect(music.replace(new File([],"bad.wav"))).rejects.toThrow(invalidMusic("bad.wav"));
    fail = true;
    await expect(music.replace(new File(["new"],"new.wav"))).rejects.toThrow("Quota exceeded");
    expect(aborts).toBe(1);
    expect(music.name).toBe("Journée");
    expect((await stored())!.bytes).toEqual(await original.arrayBuffer());
    await restored.play();
    expect(restored.name).toBe("Journée");
    const first = PlaybackOutput.all.at(-1)!;
    expect(first.gains[0].calls[0]).toEqual([1,2.55]);
    first.currentTime += 12.75;
    first.state = "closed";
    first.onstatechange!();
    await flush();
    const second = PlaybackOutput.all.at(-1)!;
    expect(second.offsets).toEqual([2.75]);
    restored.pause(true);
    expect(second.gains[0].calls.at(-1)).toEqual([0,2.30]);
    expect(restored.fading).toBeTrue();
    await new Promise(resolve => setTimeout(resolve,315));
    expect(second.state).toBe("suspended");
    expect(restored.playing).toBeFalse();
    await restored.play();
    expect(second.state).toBe("running");
    expect(second.offsets).toEqual([2.75]);
    restored.pause(false);
    await restored.replace();
    expect(restored.name).toBe("Stint score");
    expect(file).toBeUndefined();
    expect(await stored()).toBeUndefined();
  } finally {
    music.dispose();
    restored.dispose();
    PlaybackOutput.all.length = 0;
    await store().catch(() => {});
    for (const restore of undo) restore();
  }
});

test("autoplay denial waits for another gesture and only a fatal failure disables the affected channel", async () => {
  const win = new EventTarget();
  class Restricted extends PlaybackOutput {
    state = "suspended";
    async resume() {
      if (!this.resumes++) throw new DOMException("Waiting for a gesture","NotAllowedError");
      this.state = "running";
    }
  }
  const restore = [
    inject(globalThis,"AudioContext",Restricted),inject(globalThis,"window",win),
    inject(globalThis,"document",new EventTarget()),
  ];
  const coordinator = new AudioCoordinator();
  const updates: object[] = [];
  coordinator.update = update => { updates.push(update); };
  let attempts = 0;
  coordinator.race.unlock = async () => {
    if (!attempts++) throw new DOMException("Waiting for a gesture","NotAllowedError");
    throw Error("Worklet crashed");
  };
  const unmount = coordinator.mount();
  try {
    coordinator.sync({...race,musicScreen:true,prefs:{...race.prefs,soundtrack:true}});
    win.dispatchEvent(new Event("keydown"));
    await flush();
    expect(coordinator.error).toBeUndefined();
    expect(updates).toEqual([]);
    expect(coordinator.music.playing).toBeFalse();
    coordinator.sync(race);
    await flush();
    expect(attempts).toBe(1);
    expect(coordinator.error).toBeUndefined();
    win.dispatchEvent(new Event("pointerdown"));
    await flush();
    expect(coordinator.error).toEqual({title:"Engine audio unavailable",message:"Worklet crashed"});
    expect(updates).toEqual([{audio:false}]);
    coordinator.dismiss();
    coordinator.music.failed("No output");
    expect(coordinator.error).toEqual({title:"Music unavailable",message:"No output"});
    expect(updates).toEqual([{audio:false},{soundtrack:false}]);
  } finally {
    unmount();
    PlaybackOutput.all.length = 0;
    for (const undo of restore) undo();
  }
});
