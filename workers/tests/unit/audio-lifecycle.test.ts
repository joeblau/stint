import { expect, test } from "bun:test";
import { selectMusicFile } from "../../components/AudioSettings";
import { AudioCoordinator } from "../../lib/audio/coordinator";
import {
  MAX_MUSIC_BYTES,
  MAX_MUSIC_DURATION_SECONDS,
  MusicLimitError,
  clearMusicStorage,
  currentMusicRevision,
  musicTooLarge,
  musicTooLong,
  store,
  stored,
} from "../../lib/audio/music-store";
import { Soundtrack, invalidMusic } from "../../lib/audio/soundtrack";
import { RadioVoice } from "../../lib/audio/radio";
import { RaceAudio } from "../../lib/engine";
import { withMaintenanceLock } from "../../lib/offline/lock";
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

interface FakeIDB {
  api: { open: (name: string, version?: number) => unknown };
  rows: Map<string, Record<string, unknown>>;
  failOpen?: Error;
  failRead?: Error;
  failPut?: Error;
  failDelete?: Error;
  beforePut?: () => Promise<void> | void;
  close: () => void;
}

function createFakeIndexedDB(): FakeIDB {
  const rows = new Map<string, Record<string, unknown>>();
  let openDb: { onclose: (() => void) | null; onversionchange: (() => void) | null } | undefined;
  const state: FakeIDB = {
    rows,
    close() {
      openDb?.onclose?.();
      openDb = undefined;
    },
    api: {
      open() {
        const request: {
          result?: unknown;
          error?: Error;
          onupgradeneeded?: () => void;
          onsuccess?: () => void;
          onerror?: () => void;
        } = {};
        queueMicrotask(() => {
          if (state.failOpen) {
            request.error = state.failOpen;
            request.onerror?.();
            return;
          }
          const db = {
            onclose: null as (() => void) | null,
            onversionchange: null as (() => void) | null,
            close() { this.onclose?.(); },
            createObjectStore() { return { createIndex() {} }; },
            transaction(_stores: string | string[], _mode?: string) {
              const tx: {
                error?: Error;
                oncomplete?: () => void;
                onabort?: () => void;
                objectStore: (name: string) => unknown;
              } = {
                objectStore() {
                  return {
                    get(key: string) {
                      const getReq: { result?: unknown; error?: Error; onsuccess?: () => void; onerror?: () => void } = {};
                      queueMicrotask(() => {
                        if (state.failRead) {
                          getReq.error = state.failRead;
                          getReq.onerror?.();
                          return;
                        }
                        getReq.result = rows.get(key);
                        getReq.onsuccess?.();
                      });
                      return getReq;
                    },
                    put(value: Record<string, unknown>) {
                      void Promise.resolve()
                        .then(() => state.beforePut?.())
                        .then(() => {
                          if (state.failPut) {
                            tx.error = state.failPut;
                            tx.onabort?.();
                            return;
                          }
                          rows.set(String(value.slot), value);
                          tx.oncomplete?.();
                        });
                    },
                    delete(key: string) {
                      queueMicrotask(() => {
                        if (state.failDelete) {
                          tx.error = state.failDelete;
                          tx.onabort?.();
                          return;
                        }
                        rows.delete(key);
                        tx.oncomplete?.();
                      });
                    },
                  };
                },
              };
              return tx;
            },
          };
          openDb = db;
          request.result = db;
          request.onupgradeneeded?.();
          request.onsuccess?.();
        });
        return request;
      },
    },
  };
  return state;
}

interface FakeOPFS {
  storage: { getDirectory: () => Promise<unknown> };
  file?: Blob;
  failGetDirectory?: Error;
  failGetFileHandle?: Error;
  failGetFile?: Error;
  failClose?: Error;
  failRemove?: Error;
  silentRemove?: boolean;
}

function createFakeOPFS(): FakeOPFS {
  const state: FakeOPFS = {
    storage: {
      async getDirectory() {
        if (state.failGetDirectory) throw state.failGetDirectory;
        return {
          async getFileHandle(_name: string, options?: { create?: boolean }) {
            if (state.failGetFileHandle) throw state.failGetFileHandle;
            if (!state.file && !options?.create) throw new DOMException("No file", "NotFoundError");
            return {
              async getFile() {
                if (state.failGetFile) throw state.failGetFile;
                return state.file!;
              },
              async createWritable() {
                let staged: Blob;
                return {
                  async write(data: Blob) { staged = data; },
                  async close() {
                    if (state.failClose) throw state.failClose;
                    state.file = staged;
                  },
                  async abort() {},
                };
              },
            };
          },
          async removeEntry() {
            if (state.failRemove) throw state.failRemove;
            if (!state.file) throw new DOMException("No file", "NotFoundError");
            if (!state.silentRemove) state.file = undefined;
          },
        };
      },
    },
  };
  return state;
}

function createFakeLocalStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key: string) { return map.has(key) ? map.get(key)! : null; },
    key(index: number) { return Array.from(map.keys())[index] ?? null; },
    removeItem(key: string) { map.delete(key); },
    setItem(key: string, value: string) { map.set(key, String(value)); },
  };
}

function createFakeWebLocks() {
  type Mode = "exclusive" | "shared";
  const states = new Map<string, { readers: number; writer: boolean; waiters: { mode: Mode; grant: () => void }[] }>();
  const events: { name: string; mode: Mode; phase: "acquire" | "release" }[] = [];
  const get = (name: string) => {
    let s = states.get(name);
    if (!s) {
      s = { readers: 0, writer: false, waiters: [] };
      states.set(name, s);
    }
    return s;
  };
  const drain = (name: string, s: { readers: number; writer: boolean; waiters: { mode: Mode; grant: () => void }[] }) => {
    while (s.waiters.length) {
      const next = s.waiters[0];
      if (next.mode === "exclusive") {
        if (s.writer || s.readers > 0) return;
        s.waiters.shift();
        s.writer = true;
        next.grant();
        return;
      }
      if (s.writer) return;
      s.waiters.shift();
      s.readers++;
      next.grant();
    }
    if (!s.writer && s.readers === 0 && !s.waiters.length) states.delete(name);
  };
  const locks = {
    async request<T>(name: string, options: { mode?: Mode } | (() => Promise<T>), fn?: () => Promise<T>): Promise<T> {
      const mode: Mode = typeof options === "function" ? "exclusive" : (options.mode ?? "exclusive");
      const callback = typeof options === "function" ? options : fn!;
      const s = get(name);
      const canGrant = mode === "exclusive"
        ? !s.writer && s.readers === 0 && !s.waiters.length
        : !s.writer && !s.waiters.length;
      if (canGrant) {
        if (mode === "exclusive") s.writer = true;
        else s.readers++;
      } else {
        await new Promise<void>(resolve => { s.waiters.push({ mode, grant: resolve }); });
      }
      events.push({ name, mode, phase: "acquire" });
      try {
        return await callback();
      } finally {
        events.push({ name, mode, phase: "release" });
        if (mode === "exclusive") s.writer = false;
        else s.readers--;
        drain(name, s);
      }
    },
  };
  return { locks, events };
}

test("#81 rejects oversized and empty custom music before arrayBuffer and bounds decoded duration on replace and restore", async () => {
  const idb = createFakeIndexedDB();
  const opfs = createFakeOPFS();
  const local = createFakeLocalStorage();
  let nextDuration = 10;
  let decodeCalls = 0;
  class ConfigurableDecoder extends PlaybackOutput {
    async decodeAudioData(bytes: ArrayBuffer) {
      decodeCalls++;
      if (!bytes.byteLength) throw Error("Bad audio");
      return { duration: nextDuration };
    }
  }
  const undo = [
    inject(globalThis, "AudioContext", ConfigurableDecoder),
    inject(globalThis, "indexedDB", idb.api),
    inject(navigator, "storage", opfs.storage),
    inject(globalThis, "localStorage", local),
  ];
  const music = new Soundtrack();
  try {
    // 1. AudioSettings picker handler rejects oversized and empty files before replace() / arrayBuffer().
    let arrayBufferCalls = 0;
    const oversized = {
      name: "giant.wav",
      size: MAX_MUSIC_BYTES + 1,
      type: "audio/wav",
      arrayBuffer: async () => { arrayBufferCalls++; return new ArrayBuffer(1); },
    } as unknown as File;
    const empty = {
      name: "empty.wav",
      size: 0,
      type: "audio/wav",
      arrayBuffer: async () => { arrayBufferCalls++; return new ArrayBuffer(0); },
    } as unknown as File;
    const failedMessages: string[] = [];
    let replaceCalls = 0;
    const mockAudio = {
      busy: false,
      replace: async () => { replaceCalls++; },
      music: { failed: (message: string) => { failedMessages.push(message); } },
    };
    expect(selectMusicFile(oversized, mockAudio)).toBeFalse();
    expect(selectMusicFile(empty, mockAudio)).toBeFalse();
    expect(replaceCalls).toBe(0);
    expect(arrayBufferCalls).toBe(0);
    expect(failedMessages).toEqual([musicTooLarge("giant.wav"), invalidMusic("empty.wav")]);

    // 2. Soundtrack.replace() rejects oversized and empty files BEFORE calling file.arrayBuffer().
    await expect(music.replace(oversized)).rejects.toThrow(musicTooLarge("giant.wav"));
    await expect(music.replace(empty)).rejects.toThrow(invalidMusic("empty.wav"));
    expect(arrayBufferCalls).toBe(0);
    expect(decodeCalls).toBe(0);
    expect(await stored()).toBeUndefined();

    // 3. music-store.store() directly rejects empty and oversized ArrayBuffers before persisting.
    await expect(
      store({ slot: "music", name: "zero.wav", mimeType: "audio/wav", bytes: new ArrayBuffer(0) }),
    ).rejects.toThrow(MusicLimitError);
    await expect(
      store({ slot: "music", name: "huge.wav", mimeType: "audio/wav", bytes: new ArrayBuffer(MAX_MUSIC_BYTES + 1) }),
    ).rejects.toThrow(MusicLimitError);
    expect(await stored()).toBeUndefined();

    // 4. Soundtrack.replace() rejects excessive, non-finite, zero, and negative decoded durations BEFORE storing.
    for (const badDuration of [MAX_MUSIC_DURATION_SECONDS + 1, Infinity, Number.NaN, 0, -5]) {
      nextDuration = badDuration;
      const expectedMessage = badDuration > MAX_MUSIC_DURATION_SECONDS && Number.isFinite(badDuration)
        ? musicTooLong("long.ogg")
        : invalidMusic("long.ogg");
      await expect(music.replace(new File(["compressed"], "long.ogg", { type: "audio/ogg" }))).rejects.toThrow(expectedMessage);
      expect(music.isCustom).toBeFalse();
      expect(await stored()).toBeUndefined();
    }

    // 5. Restore enforces byte-size limits WITHOUT reading an oversized OPFS payload into memory.
    const header = new TextEncoder().encode(
      JSON.stringify({ name: "bomb.wav", mimeType: "audio/wav", modified: 1, revision: 10, size: MAX_MUSIC_BYTES + 1 }),
    );
    const lengthBytes = new DataView(new ArrayBuffer(4));
    lengthBytes.setUint32(0, header.byteLength);
    let payloadRead = false;
    opfs.file = {
      size: 4 + header.byteLength + MAX_MUSIC_BYTES + 1,
      slice(start?: number, end?: number) {
        if (start === 0 && end === 4) return new Blob([lengthBytes.buffer]);
        if (start === 4 && end === 4 + header.byteLength) return new Blob([header]);
        payloadRead = true;
        throw new Error("Should not read oversized OPFS payload");
      },
    } as unknown as Blob;
    await expect(stored()).rejects.toThrow(MusicLimitError);
    expect(payloadRead).toBeFalse();
    const oversizedRestored = new Soundtrack();
    await oversizedRestored.restore();
    expect(oversizedRestored.isCustom).toBeFalse();
    expect(oversizedRestored.name).toBe("Stint score");
    oversizedRestored.dispose();
    opfs.file = undefined;

    // 5b. Restore also rejects oversized records stored directly in IndexedDB.
    idb.rows.set("music", {
      slot: "music",
      name: "db-giant.wav",
      mimeType: "audio/wav",
      bytes: new ArrayBuffer(MAX_MUSIC_BYTES + 1),
      modified: 1,
      revision: 11,
    });
    await expect(stored()).rejects.toThrow(MusicLimitError);
    const oversizedDbRestored = new Soundtrack();
    await oversizedDbRestored.restore();
    expect(oversizedDbRestored.isCustom).toBeFalse();
    oversizedDbRestored.dispose();
    idb.rows.clear();

    // 6. Restore enforces decoded duration limits on play() (never caches decoded buffer or starts playback).
    nextDuration = 10;
    expect(await music.replace(new File(["ok-audio"], "valid.mp3", { type: "audio/mpeg" }))).toBeTrue();
    nextDuration = MAX_MUSIC_DURATION_SECONDS + 10;
    const restoredLong = new Soundtrack();
    const restoreFailures: string[] = [];
    restoredLong.failed = message => { restoreFailures.push(message); };
    PlaybackOutput.all.length = 0;
    await restoredLong.play();
    expect(restoredLong.playing).toBeFalse();
    expect(restoreFailures).toEqual([musicTooLong("valid.mp3")]);
    expect(PlaybackOutput.all.at(-1)!.offsets).toEqual([]);
    restoredLong.dispose();
  } finally {
    music.dispose();
    PlaybackOutput.all.length = 0;
    await clearMusicStorage().catch(() => {});
    idb.close();
    for (const restore of undo) restore();
  }
});

test("#96 monotonic revisions beat wall-clock rollback, stalled cross-tab writers, and preserve Q4 schema", async () => {
  const idb = createFakeIndexedDB();
  const opfs = createFakeOPFS();
  const local = createFakeLocalStorage();
  const { locks } = createFakeWebLocks();
  let fakeNow = 10_000;
  const origDateNow = Date.now;
  let resolveSlowDecode!: (buffer: AudioBuffer) => void;
  let stallNextDecode = false;
  class RacingDecoder extends PlaybackOutput {
    decodeAudioData(bytes: ArrayBuffer) {
      if (stallNextDecode) {
        stallNextDecode = false;
        return new Promise<AudioBuffer>(resolve => { resolveSlowDecode = resolve; });
      }
      return super.decodeAudioData(bytes);
    }
  }
  const undo = [
    inject(globalThis, "AudioContext", RacingDecoder),
    inject(globalThis, "indexedDB", idb.api),
    inject(navigator, "storage", opfs.storage),
    inject(navigator, "locks", locks),
    inject(globalThis, "localStorage", local),
    inject(Date, "now", () => fakeNow),
  ];
  const tabA = new Soundtrack(), tabB = new Soundtrack();
  try {
    // Track A commits to IndexedDB at wall clock 10_000.
    expect(await tabA.replace(new File(["track-a"], "A.wav", { type: "audio/wav" }))).toBeTrue();
    const revA = await currentMusicRevision();

    // Clock rolls BACKWARD to 5_000; IDB fails so Track B falls back to OPFS, leaving Track A in IDB.
    fakeNow = 5_000;
    idb.failPut = new Error("IDB quota");
    idb.failDelete = new Error("IDB locked");
    expect(await tabB.replace(new File(["track-b"], "B.wav", { type: "audio/wav" }))).toBeTrue();
    const revB = await currentMusicRevision();
    expect(revB).toBeGreaterThan(revA);

    // Restore IDB reads: BOTH backends now hold a track, with older A having a HIGHER wall-clock timestamp!
    idb.failPut = undefined;
    idb.failDelete = undefined;
    const winner = await stored();
    expect(winner?.name).toBe("B.wav");
    expect(winner?.revision).toBe(revB);

    // Equal wall-clock timestamp + stalled older writer A vs newer committed writer B:
    // Tab A starts selecting Track C and stalls in decode; Tab B commits Track D; Tab A resumes.
    stallNextDecode = true;
    const pendingA = tabA.replace(new File(["track-c"], "C.wav", { type: "audio/wav" }));
    await flush();
    expect(await tabB.replace(new File(["track-d"], "D.wav", { type: "audio/wav" }))).toBeTrue();
    resolveSlowDecode({ duration: 10 } as AudioBuffer);
    expect(await pendingA).toBeFalse();
    expect((await stored())?.name).toBe("D.wav");
    expect(tabA.name).toBe("D");

    // Verify Q4 invariant on custom_audio for BOTH active record and tombstone after removal.
    const checkQ4 = () =>
      Array.from(idb.rows.values()).filter(row =>
        row.slot !== "music" ||
        typeof row.name !== "string" ||
        !(row.bytes instanceof ArrayBuffer) ||
        (row.modified !== undefined && !Number.isFinite(row.modified)),
      );
    expect(checkQ4()).toEqual([]);
    await tabB.replace();
    expect(await stored()).toBeUndefined();
    expect(checkQ4()).toEqual([]);
    expect(idb.rows.get("music")?.deleted).toBe(true);
    expect(Number(idb.rows.get("music")?.revision)).toBeGreaterThan(revB);

    // A higher-revision IDB tombstone dominates a leftover older OPFS file (never resurrects old track).
    const staleHeader = new TextEncoder().encode(
      JSON.stringify({ name: "Zombie.wav", mimeType: "audio/wav", modified: 99_999, revision: revB, size: 3 }),
    );
    const staleLen = new DataView(new ArrayBuffer(4));
    staleLen.setUint32(0, staleHeader.byteLength);
    opfs.file = new Blob([staleLen.buffer, staleHeader, new Uint8Array([1, 2, 3])]);
    expect(await stored()).toBeUndefined();
    opfs.file = undefined;
  } finally {
    Date.now = origDateNow;
    tabA.dispose();
    tabB.dispose();
    PlaybackOutput.all.length = 0;
    await clearMusicStorage().catch(() => {});
    idb.close();
    for (const restore of undo) restore();
  }
});

test("#97 Clear All dominates in-flight music writes and enforces Maintenance -> Music lock order", async () => {
  const idb = createFakeIndexedDB();
  const opfs = createFakeOPFS();
  const local = createFakeLocalStorage();
  const { locks, events } = createFakeWebLocks();
  let resolveDecode!: (buffer: AudioBuffer) => void;
  class SlowDecoder extends PlaybackOutput {
    decodeAudioData() {
      return new Promise<AudioBuffer>(resolve => { resolveDecode = resolve; });
    }
  }
  const undo = [
    inject(globalThis, "AudioContext", SlowDecoder),
    inject(globalThis, "indexedDB", idb.api),
    inject(navigator, "storage", opfs.storage),
    inject(navigator, "locks", locks),
    inject(globalThis, "localStorage", local),
  ];
  const music = new Soundtrack();
  try {
    // Case A: Clear All runs under exclusive maintenance lock while a music replacement is decoding.
    const pendingReplace = music.replace(new File(["new-song"], "Fresh.wav", { type: "audio/wav" }));
    await flush();
    events.length = 0;
    await withMaintenanceLock("exclusive", () => clearMusicStorage({ hasMaintenanceLock: true }));
    // Lock order must be strict Maintenance (exclusive) -> Music (exclusive) -> Music release -> Maintenance release.
    expect(events).toEqual([
      { name: "stint-maintenance-v1", mode: "exclusive", phase: "acquire" },
      { name: "stint-music-v1", mode: "exclusive", phase: "acquire" },
      { name: "stint-music-v1", mode: "exclusive", phase: "release" },
      { name: "stint-maintenance-v1", mode: "exclusive", phase: "release" },
    ]);
    resolveDecode({ duration: 10 } as AudioBuffer);
    expect(await pendingReplace).toBeFalse();
    expect(music.isCustom).toBeFalse();
    expect(music.name).toBe("Stint score");
    expect(await stored()).toBeUndefined();

    // Case B: An in-flight store() holds the shared maintenance lock first; Clear All waits and then clears it.
    let releasePut!: () => void;
    let putStarted!: () => void;
    const waitPutStarted = new Promise<void>(resolve => { putStarted = resolve; });
    idb.beforePut = () => {
      putStarted();
      return new Promise<void>(resolve => { releasePut = resolve; });
    };
    const revBefore = await currentMusicRevision();
    const inFlightStore = store(
      { slot: "music", name: "Race.wav", mimeType: "audio/wav", bytes: new Uint8Array([1, 2, 3]).buffer },
      { expectedRevision: revBefore },
    );
    await waitPutStarted;
    idb.beforePut = undefined;
    let clearDone = false;
    const clearPromise = withMaintenanceLock("exclusive", async () => {
      await clearMusicStorage({ hasMaintenanceLock: true });
      clearDone = true;
    });
    await flush();
    expect(clearDone).toBeFalse();
    releasePut();
    await Promise.all([inFlightStore, clearPromise]);
    expect(clearDone).toBeTrue();
    expect(await stored()).toBeUndefined();

    // Case C: Clear All holds exclusive maintenance lock first; waiting stale store() aborts without writing.
    const staleRev = await currentMusicRevision();
    let releaseMaintenance!: () => void;
    let maintAcquired!: () => void;
    const waitMaint = new Promise<void>(resolve => { maintAcquired = resolve; });
    const clearingFirst = withMaintenanceLock("exclusive", async () => {
      maintAcquired();
      await new Promise<void>(resolve => { releaseMaintenance = resolve; });
      await clearMusicStorage({ hasMaintenanceLock: true });
    });
    await waitMaint;
    const blockedStore = store(
      { slot: "music", name: "Stale.wav", mimeType: "audio/wav", bytes: new Uint8Array([4, 5, 6]).buffer },
      { expectedRevision: staleRev },
    );
    await flush();
    releaseMaintenance();
    const [, committedWrite] = await Promise.all([clearingFirst, blockedStore]);
    expect(committedWrite).toBeFalse();
    expect(await stored()).toBeUndefined();
  } finally {
    music.dispose();
    PlaybackOutput.all.length = 0;
    idb.beforePut = undefined;
    await clearMusicStorage().catch(() => {});
    idb.close();
    for (const restore of undo) restore();
  }
});

test("#99 removal propagates deletion and verification failures and retains UI state until both backends are absent", async () => {
  const opfs = createFakeOPFS();
  const undoOpfsOnly = [
    inject(globalThis, "AudioContext", PlaybackOutput),
    inject(globalThis, "indexedDB", undefined),
    inject(navigator, "storage", opfs.storage),
  ];
  const music = new Soundtrack();
  try {
    // Scenario A: OPFS-only track where BOTH removeEntry and confirmation read fail.
    expect(await music.replace(new File(["opfs-song"], "Journée.wav", { type: "audio/wav" }))).toBeTrue();
    expect(music.isCustom).toBeTrue();
    expect(music.name).toBe("Journée");
    opfs.failRemove = new DOMException("Disk busy", "UnknownError");
    opfs.failGetFileHandle = new DOMException("Disk busy", "UnknownError");
    await expect(music.replace()).rejects.toMatchObject({ name: "UnknownError" });
    // UI must retain the custom track because removal failed!
    expect(music.isCustom).toBeTrue();
    expect(music.name).toBe("Journée");
    // Once transient error clears, the track is still present and a retry succeeds.
    opfs.failRemove = undefined;
    opfs.failGetFileHandle = undefined;
    expect((await stored())?.name).toBe("Journée.wav");
    // Silent no-op removeEntry is also caught by post-delete verification.
    opfs.silentRemove = true;
    await expect(music.replace()).rejects.toThrow("could not be removed");
    expect(music.isCustom).toBeTrue();
    opfs.silentRemove = false;
    expect(await music.replace()).toBeTrue();
    expect(music.isCustom).toBeFalse();
    expect(music.name).toBe("Stint score");
    expect(await stored()).toBeUndefined();
  } finally {
    music.dispose();
    PlaybackOutput.all.length = 0;
    opfs.failRemove = opfs.failGetFileHandle = undefined;
    opfs.silentRemove = false;
    await clearMusicStorage().catch(() => {});
    for (const restore of undoOpfsOnly) restore();
  }

  // Scenario B: Dual-backend where OPFS removal fails while IDB works, and vice versa.
  const idb = createFakeIndexedDB();
  const opfs2 = createFakeOPFS();
  const undoDual = [
    inject(globalThis, "AudioContext", PlaybackOutput),
    inject(globalThis, "indexedDB", idb.api),
    inject(navigator, "storage", opfs2.storage),
  ];
  const dual = new Soundtrack();
  try {
    idb.failPut = new Error("Temp IDB full");
    expect(await dual.replace(new File(["dual-song"], "Monza.wav", { type: "audio/wav" }))).toBeTrue();
    idb.failPut = undefined;
    // OPFS remove fails -> must reject even though IDB tombstone succeeded!
    opfs2.failRemove = new DOMException("Locked", "UnknownError");
    await expect(dual.replace()).rejects.toMatchObject({ name: "UnknownError" });
    expect(dual.isCustom).toBeTrue();
    expect(dual.name).toBe("Monza");
    opfs2.failRemove = undefined;
    // IDB put + delete both fail -> must reject even though OPFS succeeded!
    idb.failPut = new Error("IDB offline");
    idb.failDelete = new Error("IDB offline");
    await expect(dual.replace()).rejects.toThrow("IDB offline");
    expect(dual.isCustom).toBeTrue();
    idb.failPut = undefined;
    idb.failDelete = undefined;
    expect(await dual.replace()).toBeTrue();
    expect(dual.isCustom).toBeFalse();
    expect(await stored()).toBeUndefined();
  } finally {
    dual.dispose();
    PlaybackOutput.all.length = 0;
    idb.failPut = idb.failDelete = undefined;
    opfs2.failRemove = undefined;
    await clearMusicStorage().catch(() => {});
    idb.close();
    for (const restore of undoDual) restore();
  }
});

test("#100 temporary OPFS or IndexedDB failure never resurrects an older music backend while WebKit private mode works", async () => {
  const idb = createFakeIndexedDB();
  const opfs = createFakeOPFS();
  const local = createFakeLocalStorage();
  const undo = [
    inject(globalThis, "AudioContext", PlaybackOutput),
    inject(globalThis, "indexedDB", idb.api),
    inject(navigator, "storage", opfs.storage),
    inject(globalThis, "localStorage", local),
  ];
  const music = new Soundtrack();
  try {
    // 1. Save older Track A to IndexedDB.
    expect(await music.replace(new File(["old-track"], "Old.wav", { type: "audio/wav" }))).toBeTrue();
    // 2. Save newer Track B via OPFS fallback while IndexedDB fails both put and delete (leaving Old.wav in IDB).
    idb.failPut = new Error("Quota");
    idb.failDelete = new Error("Locked");
    expect(await music.replace(new File(["new-track"], "New.wav", { type: "audio/wav" }))).toBeTrue();
    idb.failPut = undefined;
    idb.failDelete = undefined;
    expect((await stored())?.name).toBe("New.wav");

    // 3. Transient OPFS read error must NOT resurrect Old.wav!
    opfs.failGetFileHandle = new DOMException("Temporary IO error", "NotReadableError");
    await expect(stored()).rejects.toMatchObject({ name: "NotReadableError" });
    const restoredDuringOutage = new Soundtrack();
    await restoredDuringOutage.restore();
    expect(restoredDuringOutage.isCustom).toBeFalse();
    expect(restoredDuringOutage.name).toBe("Stint score");
    restoredDuringOutage.dispose();
    opfs.failGetFileHandle = undefined;

    // 4. Even a getDirectory() UnknownError after OPFS committed Track B must NOT resurrect Old.wav!
    opfs.failGetDirectory = new DOMException("Unavailable", "UnknownError");
    await expect(stored()).rejects.toMatchObject({ name: "UnknownError" });
    opfs.failGetDirectory = undefined;

    // 5. Transient IndexedDB read error must fail closed too.
    idb.failRead = new Error("IDB unavailable");
    await expect(stored()).rejects.toThrow("IDB unavailable");
    idb.failRead = undefined;

    // 6. Once OPFS recovers, Track B is cleanly authoritative again.
    expect((await stored())?.name).toBe("New.wav");
    await clearMusicStorage();
    expect(await stored()).toBeUndefined();

    // 7. True WebKit private mode (OPFS getDirectory always throws UnknownError, track stored in IDB) still works.
    opfs.failGetDirectory = new DOMException("Unavailable", "UnknownError");
    expect(await music.replace(new File(["private-track"], "Private.wav", { type: "audio/wav" }))).toBeTrue();
    expect((await stored())?.name).toBe("Private.wav");
    expect(await music.replace()).toBeTrue();
    expect(await stored()).toBeUndefined();
  } finally {
    music.dispose();
    PlaybackOutput.all.length = 0;
    idb.failPut = idb.failDelete = idb.failRead = undefined;
    opfs.failGetDirectory = opfs.failGetFileHandle = undefined;
    await clearMusicStorage().catch(() => {});
    idb.close();
    for (const restore of undo) restore();
  }
});

let freshMusicStoreSeq = 0;
function loadFreshMusicStore(): Promise<typeof import("../../lib/audio/music-store")> {
  const specifier = "../../lib/audio/music-store.ts?fresh-tab=" + (++freshMusicStoreSeq);
  return import(specifier) as Promise<typeof import("../../lib/audio/music-store")>;
}

function makeOpfsMusicBlob(
  meta: { name: string; mimeType: string; modified?: number; revision?: number; deleted?: boolean },
  payload: Uint8Array<ArrayBuffer>,
): Blob {
  const header = new TextEncoder().encode(JSON.stringify({ ...meta, size: payload.byteLength }));
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0, header.byteLength);
  return new Blob([length.buffer, header, payload]);
}

test("#96 closure: revision probe errors and secondary OPFS cleanup failures never commit lower revisions or swallow errors", async () => {
  const idb = createFakeIndexedDB();
  const opfs = createFakeOPFS();
  const local = createFakeLocalStorage();
  const undo = [
    inject(globalThis, "indexedDB", idb.api),
    inject(navigator, "storage", opfs.storage),
    inject(globalThis, "localStorage", undefined),
  ];
  const trackB = {
    slot: "music" as const,
    name: "B.wav",
    mimeType: "audio/wav",
    bytes: new Uint8Array([9, 8, 7]).buffer,
  };
  try {
    // 1. Fresh tab: OPFS holds revision 5 while IDB is empty and localStorage is unavailable.
    //    Unexpected OPFS read errors must NOT be converted to revision 0 or commit rev 1 to IDB.
    opfs.file = makeOpfsMusicBlob(
      { name: "OPFS-Rev5.wav", mimeType: "audio/wav", modified: 5000, revision: 5 },
      new Uint8Array([1, 2, 3]),
    );
    const tab1 = await loadFreshMusicStore();
    opfs.failGetFileHandle = new DOMException("Disk busy", "UnknownError");
    await expect(tab1.currentMusicRevision()).rejects.toMatchObject({ name: "UnknownError" });
    await expect(tab1.store(trackB)).rejects.toMatchObject({ name: "UnknownError" });
    expect(idb.rows.size).toBe(0);

    opfs.failGetFileHandle = undefined;
    opfs.failGetDirectory = new DOMException("FS corrupted", "InvalidStateError");
    await expect(tab1.currentMusicRevision()).rejects.toMatchObject({ name: "InvalidStateError" });
    await expect(tab1.store(trackB)).rejects.toMatchObject({ name: "InvalidStateError" });
    expect(idb.rows.size).toBe(0);

    // Once OPFS recovers, original revision-5 OPFS track is intact.
    opfs.failGetDirectory = undefined;
    expect((await tab1.stored())?.name).toBe("OPFS-Rev5.wav");
    expect((await tab1.stored())?.revision).toBe(5);

    // 2. Fresh tab: IDB holds revision 5 while OPFS is empty and localStorage is unavailable.
    //    Unexpected IDB open/read errors must NOT fall back to OPFS with revision 1.
    opfs.file = undefined;
    idb.rows.set("music", {
      slot: "music",
      name: "IDB-Rev5.wav",
      mimeType: "audio/wav",
      bytes: new Uint8Array([4, 5, 6]).buffer,
      modified: 5000,
      revision: 5,
    });
    const tab2 = await loadFreshMusicStore();
    idb.failRead = new Error("IDB read failed");
    await expect(tab2.currentMusicRevision()).rejects.toThrow("IDB read failed");
    await expect(tab2.store(trackB)).rejects.toThrow("IDB read failed");
    expect(opfs.file).toBeUndefined();
    idb.failRead = undefined;

    idb.close();
    idb.failOpen = new Error("IDB open failed");
    await expect(tab2.store(trackB)).rejects.toThrow("IDB open failed");
    expect(opfs.file).toBeUndefined();
    idb.failOpen = undefined;

    // 3. Fresh tab with persisted OPFS authority: getDirectory UnknownError fails closed instead of writing rev 1 to IDB.
    idb.rows.clear();
    opfs.file = makeOpfsMusicBlob(
      { name: "OPFS-Auth5.wav", mimeType: "audio/wav", modified: 5000, revision: 5 },
      new Uint8Array([1, 2, 3]),
    );
    const restoreLocal = inject(globalThis, "localStorage", local);
    try {
      const tab3a = await loadFreshMusicStore();
      expect((await tab3a.stored())?.name).toBe("OPFS-Auth5.wav");
      const tab3b = await loadFreshMusicStore();
      opfs.failGetDirectory = new DOMException("Unavailable", "UnknownError");
      await expect(tab3b.store(trackB)).rejects.toMatchObject({ name: "UnknownError" });
      expect(idb.rows.size).toBe(0);
      opfs.failGetDirectory = undefined;

      // 4. Secondary OPFS cleanup failure after writing to IDB must propagate (not be swallowed or overwrite OPFS).
      const tab4 = await loadFreshMusicStore();
      opfs.failRemove = new DOMException("File locked", "UnknownError");
      await expect(tab4.store(trackB)).rejects.toMatchObject({ name: "UnknownError" });
      // IDB got monotonic rev 6 (> 5), and OPFS was NOT overwritten with B.wav.
      expect(idb.rows.get("music")?.name).toBe("B.wav");
      expect(idb.rows.get("music")?.revision).toBe(6);
      opfs.failRemove = undefined;
      expect((await tab4.stored())?.name).toBe("B.wav");
      await tab4.clearMusicStorage();
      expect(opfs.file).toBeUndefined();
    } finally {
      restoreLocal();
    }
  } finally {
    idb.failOpen = idb.failRead = idb.failPut = idb.failDelete = undefined;
    opfs.failGetDirectory = opfs.failGetFileHandle = opfs.failRemove = undefined;
    idb.close();
    for (const restore of undo) restore();
  }
});

test("#99 closure: fresh tab clearMusicStorage fails closed on OPFS errors and persists legacy OPFS authority while WebKit private mode works", async () => {
  const idb = createFakeIndexedDB();
  const opfs = createFakeOPFS();
  const local = createFakeLocalStorage();
  const undo = [
    inject(globalThis, "indexedDB", idb.api),
    inject(navigator, "storage", opfs.storage),
    inject(globalThis, "localStorage", undefined),
  ];
  try {
    // 1. Fresh tab: OPFS holds rev-5 track, IDB is empty, localStorage is unavailable.
    //    getDirectory() rejecting with UnknownError/SecurityError/NotAllowedError MUST fail closed
    //    and NOT write a rev-1 IDB tombstone or report success.
    opfs.file = makeOpfsMusicBlob(
      { name: "Protected.wav", mimeType: "audio/wav", modified: 5000, revision: 5 },
      new Uint8Array([1, 2, 3]),
    );
    for (const errName of ["UnknownError", "SecurityError", "NotAllowedError"] as const) {
      const freshTab = await loadFreshMusicStore();
      opfs.failGetDirectory = new DOMException("Unavailable", errName);
      await expect(freshTab.clearMusicStorage()).rejects.toMatchObject({ name: errName });
      expect(idb.rows.size).toBe(0);
    }

    // Also fail closed on a fresh tab when IDB only has a rev-1 tombstone and localStorage was cleared.
    idb.rows.set("music", {
      slot: "music",
      name: "",
      mimeType: "",
      bytes: new ArrayBuffer(0),
      modified: 0,
      revision: 1,
      deleted: true,
    });
    const freshWithTombstone = await loadFreshMusicStore();
    opfs.failGetDirectory = new DOMException("Unavailable", "UnknownError");
    await expect(freshWithTombstone.clearMusicStorage()).rejects.toMatchObject({ name: "UnknownError" });

    // Once OPFS recovers, Protected.wav (rev 5) is still visible and clearing succeeds with revision > 5.
    opfs.failGetDirectory = undefined;
    const recoveredTab = await loadFreshMusicStore();
    expect((await recoveredTab.stored())?.name).toBe("Protected.wav");
    await recoveredTab.clearMusicStorage();
    expect(opfs.file).toBeUndefined();
    expect(idb.rows.get("music")?.deleted).toBe(true);
    expect(Number(idb.rows.get("music")?.revision)).toBeGreaterThan(5);

    // 2. Legacy winRev === 0 OPFS-only track MUST persist authority on read so a fresh tab fails closed.
    idb.rows.clear();
    local.clear();
    opfs.file = makeOpfsMusicBlob(
      { name: "LegacyOpfs.wav", mimeType: "audio/wav", modified: 2000 },
      new Uint8Array([7, 8, 9]),
    );
    const restoreLocal = inject(globalThis, "localStorage", local);
    try {
      const readerTab = await loadFreshMusicStore();
      expect((await readerTab.stored())?.name).toBe("LegacyOpfs.wav");
      expect(JSON.parse(local.getItem("stint:music-authority-v1")!)).toEqual({ revision: 0, backend: "opfs" });

      // Even if a stale legacy IDB row also exists, a fresh tab sees persisted OPFS authority and fails closed.
      idb.rows.set("music", {
        slot: "music",
        name: "LegacyIdb.wav",
        mimeType: "audio/wav",
        bytes: new Uint8Array([1, 2]).buffer,
        modified: 1000,
      });
      const freshClearTab = await loadFreshMusicStore();
      opfs.failGetDirectory = new DOMException("Unavailable", "UnknownError");
      await expect(freshClearTab.clearMusicStorage()).rejects.toMatchObject({ name: "UnknownError" });

      // 3. Genuine unexpected OPFS errors (e.g. InvalidStateError) always fail closed even with an active IDB track.
      opfs.failGetDirectory = undefined;
      await freshClearTab.clearMusicStorage();
      await freshClearTab.store({
        slot: "music",
        name: "ActiveIdb.wav",
        mimeType: "audio/wav",
        bytes: new Uint8Array([3, 4]).buffer,
      });
      opfs.failGetDirectory = new DOMException("Broken OPFS", "InvalidStateError");
      await expect(freshClearTab.clearMusicStorage()).rejects.toMatchObject({ name: "InvalidStateError" });
      opfs.failGetDirectory = undefined;
      await freshClearTab.clearMusicStorage();

      // 4. Genuine fresh WebKit private mode session (empty IDB, getDirectory always throws UnknownError)
      //    can still save, read, remove, and re-clear custom music via IndexedDB.
      idb.rows.clear();
      local.clear();
      opfs.file = undefined;
      opfs.failGetDirectory = new DOMException("Private mode", "UnknownError");
      const privateTab = await loadFreshMusicStore();
      expect(await privateTab.stored()).toBeUndefined();
      expect(await privateTab.store({
        slot: "music",
        name: "Private.wav",
        mimeType: "audio/wav",
        bytes: new Uint8Array([5, 6, 7]).buffer,
      })).toBeTrue();
      expect((await privateTab.stored())?.name).toBe("Private.wav");
      await privateTab.clearMusicStorage();
      expect(await privateTab.stored()).toBeUndefined();
      expect(idb.rows.get("music")?.deleted).toBe(true);
      // Repeated clear in the same private session also succeeds cleanly.
      await privateTab.clearMusicStorage();
      expect(await privateTab.stored()).toBeUndefined();

      // Tombstone revision is strictly greater than any persisted cross-tab authority revision.
      local.setItem("stint:music-authority-v1", JSON.stringify({ revision: 42, backend: "idb" }));
      await privateTab.clearMusicStorage();
      expect(Number(idb.rows.get("music")?.revision)).toBeGreaterThan(42);
    } finally {
      restoreLocal();
    }
  } finally {
    opfs.failGetDirectory = opfs.failGetFileHandle = opfs.failRemove = undefined;
    idb.close();
    for (const restore of undo) restore();
  }
});

test("#100 closure: memoryAuthority blocks stale IDB fallback without localStorage and legacy rev-0 OPFS wins never revert to stale IDB", async () => {
  const idb = createFakeIndexedDB();
  const opfs = createFakeOPFS();
  const local = createFakeLocalStorage();
  const undo = [
    inject(globalThis, "indexedDB", idb.api),
    inject(navigator, "storage", opfs.storage),
    inject(globalThis, "localStorage", undefined),
  ];
  try {
    // 1. Without localStorage, memoryAuthority must still prevent stale IDB resurrection after OPFS eviction.
    const tab = await loadFreshMusicStore();
    expect(await tab.store({
      slot: "music",
      name: "OldA.wav",
      mimeType: "audio/wav",
      bytes: new Uint8Array([1, 2]).buffer,
    })).toBeTrue();
    idb.failPut = new Error("IDB quota");
    idb.failDelete = new Error("IDB locked");
    expect(await tab.store({
      slot: "music",
      name: "NewB.wav",
      mimeType: "audio/wav",
      bytes: new Uint8Array([3, 4]).buffer,
    })).toBeTrue();
    idb.failPut = undefined;
    idb.failDelete = undefined;
    expect((await tab.stored())?.name).toBe("NewB.wav");

    // Simulate OPFS eviction (file disappears while stale OldA.wav remains in IDB):
    // memoryAuthority (revision 2 > 1) must return undefined instead of OldA.wav!
    opfs.file = undefined;
    expect(await tab.stored()).toBeUndefined();

    // 2. Legacy dual-backend records (revision === undefined, winRev === 0, dbRev === 0):
    //    OPFS wins by modified timestamp, persists { backend: "opfs", revision: 0 },
    //    and a transient OPFS failure NEVER falls back to stale IndexedDB A (same tab OR fresh tab).
    idb.rows.clear();
    local.clear();
    idb.rows.set("music", {
      slot: "music",
      name: "LegacyA.wav",
      mimeType: "audio/wav",
      bytes: new Uint8Array([1, 1]).buffer,
      modified: 1000,
    });
    opfs.file = makeOpfsMusicBlob(
      { name: "LegacyB.wav", mimeType: "audio/wav", modified: 2000 },
      new Uint8Array([2, 2]),
    );

    const restoreLocal = inject(globalThis, "localStorage", local);
    try {
      const tab1 = await loadFreshMusicStore();
      expect((await tab1.stored())?.name).toBe("LegacyB.wav");
      expect(JSON.parse(local.getItem("stint:music-authority-v1")!)).toEqual({ revision: 0, backend: "opfs" });

      // Fresh tab (opfsKnownActive = false) with persisted { backend: "opfs", revision: 0 }
      // MUST fail closed on getDirectory() UnknownError instead of falling back to LegacyA.wav!
      const tab2 = await loadFreshMusicStore();
      opfs.failGetDirectory = new DOMException("Unavailable", "UnknownError");
      await expect(tab2.stored()).rejects.toMatchObject({ name: "UnknownError" });
      opfs.failGetDirectory = undefined;
      expect((await tab2.stored())?.name).toBe("LegacyB.wav");
    } finally {
      restoreLocal();
    }

    // 3. Legacy dual-backend with localStorage unavailable: memoryAuthority alone blocks stale IDB fallback
    //    both on OPFS getDirectory() UnknownError AND on OPFS eviction!
    const noStorageTab = await loadFreshMusicStore();
    expect((await noStorageTab.stored())?.name).toBe("LegacyB.wav");
    opfs.failGetDirectory = new DOMException("Unavailable", "UnknownError");
    await expect(noStorageTab.stored()).rejects.toMatchObject({ name: "UnknownError" });
    opfs.failGetDirectory = undefined;
    opfs.file = undefined;
    expect(await noStorageTab.stored()).toBeUndefined();
  } finally {
    idb.failPut = idb.failDelete = undefined;
    opfs.failGetDirectory = undefined;
    idb.close();
    for (const restore of undo) restore();
  }
});
