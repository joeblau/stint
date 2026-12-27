import { dataUrl } from "@stint/replay-core/assets";
import { audioContext } from "../engine";
import {
  MAX_MUSIC_BYTES,
  MAX_MUSIC_DURATION_SECONDS,
  MusicLimitError,
  type Track,
  currentMusicRevision,
  invalidMusic,
  musicDurationError,
  musicFileError,
  musicTooLarge,
  musicTooLong,
  store,
  stored,
  validMusicDuration,
  validMusicSize,
} from "./music-store";
import { readScore } from "./score";

export {
  MAX_MUSIC_BYTES,
  MAX_MUSIC_DURATION_SECONDS,
  MusicLimitError,
  invalidMusic,
  musicDurationError,
  musicFileError,
  musicTooLarge,
  musicTooLong,
  validMusicDuration,
  validMusicSize,
};

async function asset(name: string, signal: AbortSignal) {
  const response = await fetch(dataUrl("audio/StintGrid."+name),{signal});
  if (response.status === 204) return;
  if (!response.ok) throw Error("Missing "+name+" asset ("+response.status+").");
  return response.arrayBuffer();
}

function hall(ctx: AudioContext, input: AudioNode, output: AudioNode) {
  const dry = ctx.createGain(), wet = ctx.createGain();
  dry.gain.value = .87; wet.gain.value = .13;
  input.connect(dry).connect(output);
  const reverb = ctx.createConvolver();
  const impulse = ctx.createBuffer(2,Math.ceil(ctx.sampleRate*1.65),ctx.sampleRate);
  let seed = 451;
  for (let c = 0; c < 2; c++) {
    const data = impulse.getChannelData(c);
    for (let i = Math.round(ctx.sampleRate*.018); i < data.length; i++) {
      seed = (Math.imul(seed,1664525)+1013904223)|0;
      data[i] = seed/2147483648 * (1-i/data.length)**3;
    }
  }
  reverb.buffer = impulse;
  input.connect(reverb).connect(wet).connect(output);
}

/** A separate clock lets a race run while the calendar holds all notes, envelopes and reverb. */
export class Soundtrack {
  private context?: AudioContext;
  private level?: GainNode;
  private fade?: GainNode;
  private source?: AudioBufferSourceNode | AudioWorkletNode;
  private loading?: Promise<void>;
  private restoring?: Promise<void>;
  private custom?: Track;
  private decoded?: AudioBuffer;
  private pauseTimer?: ReturnType<typeof setTimeout>;
  private epoch = 0;
  private storageVersion = 0;
  private disposedVersion = 0;
  private graphRate = 0;
  private offset = 0;
  private started = 0;
  private request?: AbortController;
  private wanted = false;
  private volume = 1;
  private resuming = false;
  playing = false;
  fading = false;
  changed = () => {};
  failed = (_message: string) => {};
  get name() { return this.custom?.name.replace(/\.[^.]+$/,"") || "Stint score"; }
  get isCustom() { return !!this.custom; }

  restore() {
    const version = this.storageVersion;
    return this.restoring ??= stored().then(track => {
      if (version !== this.storageVersion) return;
      const valid = track && validMusicSize(track.bytes.byteLength) ? track : undefined;
      if (valid !== this.custom) this.decoded = undefined;
      this.custom = valid;
      this.changed();
    }).catch(() => { /* Storage may be disabled or unavailable. The bundled score can still play. */ });
  }
  private graph() {
    if (this.context && this.context.state !== "closed") return this.context;
    this.stopGraph(true);
    const ctx = this.context = audioContext();
    this.graphRate = ctx.sampleRate;
    const fade = this.fade = ctx.createGain(), level = this.level = ctx.createGain();
    fade.gain.value = 0;
    level.gain.value = this.volume ** 2;
    fade.connect(level).connect(ctx.destination);
    ctx.onstatechange = this.recover;
    return ctx;
  }
  setVolume(volume: number) {
    this.volume = volume;
    this.level?.gain.setTargetAtTime(volume ** 2,this.context?.currentTime ?? 0,.015);
  }

  private async load(ctx: AudioContext) {
    await this.restore();
    if (this.context !== ctx || !this.wanted) return;
    if (this.custom) {
      if (!validMusicSize(this.custom.bytes.byteLength)) {
        throw new MusicLimitError(
          this.custom.bytes.byteLength > MAX_MUSIC_BYTES
            ? musicTooLarge(this.custom.name)
            : invalidMusic(this.custom.name),
        );
      }
      const buffer = this.decoded ?? await ctx.decodeAudioData(this.custom.bytes.slice(0));
      if (ctx !== this.context) return;
      const durationProblem = musicDurationError(buffer.duration, this.custom.name);
      if (durationProblem) throw new MusicLimitError(durationProblem);
      this.decoded = buffer;
      const source = ctx.createBufferSource();
      source.buffer = buffer; source.loop = true;
      source.connect(this.fade!);
      this.source = source;
      this.started = ctx.currentTime;
      source.start(0,this.offset%buffer.duration);
    } else {
      if (navigator.onLine === false && !navigator.serviceWorker?.controller) return;
      const request = this.request = new AbortController();
      const [midi,sf] = await Promise.all([
        asset("mid",request.signal),asset("sf2",request.signal),
      ]);
      // Offline before the first score download. Leave the user's music
      // preference enabled and retry after connectivity returns.
      if (ctx !== this.context || !midi || !sf) return;
      await ctx.audioWorklet.addModule(dataUrl("audio/stint-score.js"));
      if (ctx !== this.context) return;
      const score = readScore(midi,sf);
      const node = new AudioWorkletNode(ctx,"stint-score",{numberOfInputs:0,outputChannelCount:[2]});
      node.onprocessorerror = () => {
        if (ctx === this.context) this.failed("The Stint score couldn’t start. The player stopped.");
      };
      hall(ctx,node,this.fade!);
      this.started = ctx.currentTime;
      node.port.postMessage({...score,offset:this.offset},[sf,...score.tracks.map(t => t.buffer as ArrayBuffer)]);
      this.source = node;
    }
  }

  async play() {
    this.wanted = true;
    clearTimeout(this.pauseTimer);
    if (this.resuming || (!this.fading && this.playing && this.context?.state === "running")) return;
    this.fading = false;
    const version = this.epoch;
    this.resuming = true;
    try {
      const ctx = this.graph();
      if (ctx.state !== "running") await ctx.resume();
      if (ctx !== this.context || !this.wanted) return;
      if (!this.source) {
        this.loading ??= this.load(ctx);
        await this.loading;
        if (this.context !== ctx) return;
        this.loading = undefined;
      }
      if (!this.wanted || !this.source) return this.pause(false);
      const ramp = this.fade!.gain;
      const from = ramp.value;
      ramp.cancelScheduledValues(ctx.currentTime);
      ramp.setValueAtTime(from,ctx.currentTime);
      ramp.linearRampToValueAtTime(this.custom ? 1 : .65,ctx.currentTime+.55);
      this.playing = true;
      this.changed();
    } catch (error) {
      if (version !== this.epoch) return;
      this.loading = undefined;
      if ((error as Error).name !== "NotAllowedError" && this.wanted) {
        const message = this.custom
          ? (error instanceof MusicLimitError ? error.message : invalidMusic(this.custom.name))
          : "The Stint score couldn’t start. "+(error as Error).message;
        this.failed(message);
      }
    } finally { if (this.epoch === version) this.resuming = false; }
  }

  pause(race: boolean) {
    this.wanted = false;
    const ctx = this.context, gain = this.fade?.gain;
    if (!ctx || !gain || (race && this.fading)) return;
    clearTimeout(this.pauseTimer);
    const hold = () => {
      this.fading = this.playing = false;
      gain.cancelScheduledValues(ctx.currentTime);
      gain.setValueAtTime(0,ctx.currentTime);
      if (ctx.state !== "closed") void ctx.suspend().catch(() => {});
      this.changed();
    };
    if (race && this.playing) {
      this.fading = true;
      const from = gain.value;
      gain.cancelScheduledValues(ctx.currentTime);
      gain.setValueAtTime(from,ctx.currentTime);
      gain.linearRampToValueAtTime(0,ctx.currentTime+.30);
      this.pauseTimer = setTimeout(hold,300);
    } else hold();
  }

  recover = () => {
    const ctx = this.context;
    if (!ctx) return;
    if (ctx.state === "closed" || this.graphRate !== ctx.sampleRate) {
      // Invalidate outstanding file loads and resume promises from the old
      // output, even if the interruption happened during the first decode.
      ++this.epoch;
      this.resuming = false;
      this.stopGraph(true);
      if (this.wanted) void this.play();
      else this.changed();
    } else if (this.wanted && ctx.state !== "running") void this.play();
  };

  async replace(file?: File) {
    if (file) {
      const sizeProblem = musicFileError(file);
      if (sizeProblem) throw new MusicLimitError(sizeProblem);
    }
    const version = this.storageVersion;
    const disposed = this.disposedVersion;
    const ctx = file ? this.graph() : undefined;
    const current = () =>
      (!ctx || this.context === ctx) &&
      version === this.storageVersion &&
      disposed === this.disposedVersion;
    try {
      const expectedRevision = file ? await currentMusicRevision() : undefined;
      if (!current()) return false;
      await this.restore();
      if (!current()) return false;
      if (!file) {
        await store(undefined);
        if (!current()) return false;
        this.switchTrack();
        return true;
      }
      const bytes = await file.arrayBuffer();
      if (!current()) return false;
      if (!bytes.byteLength) throw new MusicLimitError(invalidMusic(file.name));
      if (bytes.byteLength > MAX_MUSIC_BYTES) throw new MusicLimitError(musicTooLarge(file.name));
      const track: Track = { name: file.name, slot: "music", mimeType: file.type, bytes };
      const decoded = await ctx!.decodeAudioData(track.bytes.slice(0)).catch(() => {
        throw Error(invalidMusic(track.name));
      });
      if (!current()) return false;
      const durationProblem = musicDurationError(decoded.duration, track.name);
      if (durationProblem) throw new MusicLimitError(durationProblem);
      const committed = await store(track, { expectedRevision });
      if (!current()) return false;
      if (!committed) {
        this.restoring = undefined;
        await this.restore();
        return false;
      }
      this.switchTrack(track, decoded);
      return true;
    } catch (error) {
      if (!current()) return false;
      throw error;
    }
  }

  clearStored = () => {
    this.storageVersion++;
    if (this.custom) this.switchTrack();
  };

  private switchTrack(track?: Track, decoded?: AudioBuffer) {
    ++this.epoch;
    this.resuming = false;
    this.stopGraph();
    this.custom = track;
    this.decoded = decoded;
    this.changed();
    if (this.wanted) void this.play();
  }

  private stopGraph(preservePosition = false) {
    if (!preservePosition) this.offset = 0;
    else if (this.context && this.source) this.offset += Math.max(0,this.context.currentTime-this.started);
    this.request?.abort();
    this.request = undefined;
    clearTimeout(this.pauseTimer);
    this.source?.disconnect();
    if (this.source && "port" in this.source) this.source.port.close();
    if (this.context) {
      this.context.onstatechange = null;
      if (this.context.state !== "closed") void this.context.close().catch(() => {});
    }
    this.context = this.source = this.level = this.fade = this.loading = undefined;
    this.playing = this.fading = false;
  }
  dispose() {
    this.epoch++;
    this.disposedVersion++;
    this.resuming = this.wanted = false;
    this.stopGraph();
  }
}
