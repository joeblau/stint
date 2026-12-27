import type { TeamRadioClip } from "@stint/replay-core/events";
import { verify } from "../history/decode";
import { download, retryCorrupt } from "../history/download";
import { audioLimit, audioURL, bounded } from "../sync/limits";
import type { RaceAudio } from "../engine";

export const RADIO_CACHE_MAX_ENTRIES = 24;
export const RADIO_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const MAX_RADIO_DECODE_SECONDS = 180;
export const MAX_RADIO_PCM_BYTES = 96 * 1024 * 1024;

export const messages = {
  missing: "No audio source is available for this team radio clip.",
  http: (status: number) => "Unable to stream team radio audio (HTTP "+status+").",
  empty: "Team radio stream returned empty audio data.",
  start: "Unable to start team radio audio playback.",
  interrupted: "Team radio playback did not complete.",
  decode: "Unable to decode team radio audio.",
  tooLong: "Team radio recording exceeds the maximum playable duration.",
};
export function hasPack(clip: TeamRadioClip) {
  return !!(clip.audioUrl && clip.audioFile && Number.isSafeInteger(clip.audioFile.bytes) &&
    clip.audioFile.bytes > 0 && clip.audioFile.bytes <= audioLimit &&
    /^audio\/[a-z0-9_-][a-z0-9_.-]*\.(mp3|m4a|aac|wav|ogg|opus)$/i.test(clip.audioFile.path));
}
export function duration(value?: number) { return value && value > 0 && Number.isFinite(value) ? value : 0; }

/** Bound decoded PCM duration and memory footprint before attaching a buffer to playback. */
export function validateDecodedRadio(
  buffer: Pick<AudioBuffer, "duration"> & Partial<Pick<AudioBuffer, "length" | "numberOfChannels" | "sampleRate">>,
) {
  const seconds = buffer.duration;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    throw Error(messages.decode);
  }
  if (seconds > MAX_RADIO_DECODE_SECONDS) {
    throw Error(messages.tooLong);
  }
  if (buffer.length !== undefined || buffer.numberOfChannels !== undefined) {
    const frames = buffer.length ?? 0;
    const channels = buffer.numberOfChannels ?? 0;
    if (!Number.isFinite(frames) || frames <= 0 || !Number.isFinite(channels) || channels <= 0) {
      throw Error(messages.decode);
    }
    if (buffer.sampleRate !== undefined) {
      if (!Number.isFinite(buffer.sampleRate) || buffer.sampleRate <= 0) {
        throw Error(messages.decode);
      }
      if (frames / buffer.sampleRate > MAX_RADIO_DECODE_SECONDS) {
        throw Error(messages.tooLong);
      }
    }
    if (frames * channels * 4 > MAX_RADIO_PCM_BYTES) {
      throw Error(messages.tooLong);
    }
  }
  return seconds;
}

export async function decodeRadio(ctx: Pick<BaseAudioContext, "decodeAudioData">, data: ArrayBuffer) {
  const buffer = await ctx.decodeAudioData(data).catch(() => { throw Error(messages.decode); });
  validateDecodedRadio(buffer);
  return buffer;
}

/** Canonical collision-free autoplay claim identity for a radio clip. */
export function radioClaimKey(clip: TeamRadioClip) {
  return JSON.stringify([
    clip.id,
    clip.driverID,
    Number.isFinite(clip.time) ? clip.time : null,
    clip.audioFile?.sha256 ?? "",
    clip.audioFile?.path ?? clip.localAudioFilename ?? "",
    clip.remoteURL ?? "",
  ]);
}

/** A decoded clip can move to a new output without a second download or a
 * second auto-play claim. The old audio clock freezes when its route closes. */
export class RadioVoice {
  private source?: AudioBufferSourceNode;
  private buffer?: AudioBuffer;
  private readonly total: number;
  private offset = 0;
  private started = 0;
  private attempt = 0;
  constructor(private race: RaceAudio, buffer: AudioBuffer, private ended: (error?: string) => void) {
    this.total = validateDecodedRadio(buffer);
    this.buffer = buffer;
  }

  get elapsed() {
    const played = this.source ? Math.max(0,this.source.context.currentTime-this.started) : 0;
    return Math.min(this.total,this.offset+played);
  }
  get released() { return this.buffer === undefined; }
  private detach() {
    if (!this.source) return;
    this.offset = this.elapsed;
    this.source.onended = null;
    try { this.source.stop(); } catch { /* Already closed or never started. */ }
    this.source.disconnect();
    this.source = undefined;
  }
  stop() {
    ++this.attempt;
    this.detach();
    this.buffer = undefined;
    if (this.race.routeChanged === this.play) {
      this.race.routeChanged = undefined;
      this.race.setSpeaking(false);
    }
  }
  private finish(error?: string) {
    this.stop();
    this.ended(error);
  }
  play = async () => {
    const attempt = ++this.attempt;
    if (!this.buffer) return;
    this.race.routeChanged = this.play;
    this.detach();
    if (this.offset >= this.total) return this.finish();
    try {
      const {ctx,gain} = await this.race.radioBus();
      if (attempt !== this.attempt || !this.buffer) return;
      const source = this.source = ctx.createBufferSource();
      source.buffer = this.buffer;
      source.connect(gain);
      this.started = ctx.currentTime;
      source.onended = () => {
        if (attempt !== this.attempt) return;
        if (ctx.state === "closed") return this.race.recover();
        this.finish(this.elapsed+.1 < this.total ? messages.interrupted : undefined);
      };
      source.start(0,this.offset);
      this.race.setSpeaking(true);
    } catch {
      if (attempt === this.attempt) this.finish(this.offset ? messages.interrupted : messages.start);
    }
  };
}

export interface RadioLibraryOptions {
  maxBytes?: number;
  maxEntries?: number;
}

export class RadioLibrary {
  readonly played = new Set<string>();
  readonly maxBytes: number;
  readonly maxEntries: number;
  private readonly cache = new Map<string,ArrayBuffer>();
  private _cachedBytes = 0;
  private _inFlightBytes = 0;
  private generation = 0;
  private request?: AbortController;
  private token = 0;

  constructor(options?: RadioLibraryOptions) {
    this.maxBytes = options?.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes >= 0
      ? Math.floor(options.maxBytes) : RADIO_CACHE_MAX_BYTES;
    this.maxEntries = options?.maxEntries !== undefined && Number.isFinite(options.maxEntries) && options.maxEntries >= 0
      ? Math.floor(options.maxEntries) : RADIO_CACHE_MAX_ENTRIES;
  }

  get cachedBytes() { return this._cachedBytes; }
  get cacheSize() { return this.cache.size; }
  get inFlightBytes() { return this._inFlightBytes; }

  private evictFor(additionalBytes: number, reserveSlot = false, keepKey?: string) {
    const maxCount = reserveSlot ? Math.max(0, this.maxEntries - 1) : this.maxEntries;
    for (const [key, entry] of this.cache) {
      const overBytes = this._cachedBytes + this._inFlightBytes + additionalBytes > this.maxBytes;
      const overCount = this.cache.size > maxCount;
      if (!overBytes && !overCount) break;
      if (key === keepKey) continue;
      this.cache.delete(key);
      this._cachedBytes -= entry.byteLength;
    }
  }

  stop() {
    this.token++;
    this.request?.abort();
    this.request = undefined;
  }
  reset() {
    this.generation++;
    this.stop();
    this.played.clear();
    this.cache.clear();
    this._cachedBytes = 0;
  }
  get busy() { return !!this.request; }
  claim(clip?: TeamRadioClip) {
    if (!clip || this.busy) return false;
    const key = radioClaimKey(clip);
    if (this.played.has(key)) return false;
    this.played.add(key);
    return hasPack(clip) || !!clip.remoteURL;
  }
  begin() {
    this.stop();
    const token = this.token;
    this.request = new AbortController();
    return { signal:this.request.signal, current:() => token === this.token };
  }

  async resolve(clip: TeamRadioClip, signal: AbortSignal) {
    const { audioUrl, audioFile, remoteURL } = clip;
    if (audioUrl && audioFile && hasPack(clip)) {
      const reserved = audioFile.bytes;
      this._inFlightBytes += reserved;
      this.evictFor(0);
      try {
        const data = await retryCorrupt(async reload => {
          const bytes = await download(audioUrl,audioFile.bytes,signal,reload);
          await verify(audioFile,bytes);
          return bytes;
        },signal);
        return {data,local:true};
      } catch {
        signal.throwIfAborted();
        if (!remoteURL) throw Error("Couldn’t play this recording. Check the pack or try again.");
      } finally {
        this._inFlightBytes -= reserved;
      }
    }
    if (!remoteURL) throw Error(messages.missing);
    const url = audioURL(remoteURL);
    const cached = this.cache.get(url);
    if (cached) {
      this.cache.delete(url);
      this.cache.set(url,cached);
      this.evictFor(cached.byteLength,false,url);
      if (this._cachedBytes + this._inFlightBytes + cached.byteLength <= this.maxBytes) {
        // decodeAudioData transfers ownership. Keep the cached copy attached.
        return {data:cached.slice(0),local:false};
      }
      this.cache.delete(url);
      this._cachedBytes -= cached.byteLength;
      return {data:cached,local:false};
    }
    const generation = this.generation;
    const result = await fetch("/stint/api/openf1?audio="+encodeURIComponent(url),{
      signal: AbortSignal.any([signal,AbortSignal.timeout(30000)]),redirect:"error",
    });
    if (!result.ok) throw Error(messages.http(result.status));
    if (!result.body) throw Error(messages.empty);
    let streamed = 0;
    const tracked = bounded(result.body,audioLimit).pipeThrough(
      new TransformStream<Uint8Array,Uint8Array>({
        transform: (chunk,controller) => {
          streamed += chunk.byteLength;
          this._inFlightBytes += chunk.byteLength;
          this.evictFor(0);
          controller.enqueue(chunk);
        },
      }),
    );
    let data: ArrayBuffer;
    try {
      data = await new Response(tracked).arrayBuffer();
      signal.throwIfAborted();
    } finally {
      this._inFlightBytes -= streamed;
    }
    const size = data.byteLength;
    if (!size) throw Error(messages.empty);
    if (generation !== this.generation) return {data,local:false};
    const existing = this.cache.get(url);
    if (existing) {
      this.cache.delete(url);
      this._cachedBytes -= existing.byteLength;
    }
    // Caching requires room for the stored entry plus the detached decode copy.
    if (this.maxEntries > 0 && size * 2 <= this.maxBytes) {
      this.evictFor(size * 2,true);
      if (this.cache.size < this.maxEntries && this._cachedBytes + this._inFlightBytes + size * 2 <= this.maxBytes) {
        this.cache.set(url,data);
        this._cachedBytes += size;
        // decodeAudioData transfers ownership. Keep the cached copy attached.
        return {data:data.slice(0),local:false};
      }
    }
    // Skip caching clips that exceed the budget; transfer directly for one-shot playback.
    this.evictFor(size);
    return {data,local:false};
  }
}

export function teamInk(hex: string) {
  const color = /^#[a-f0-9]{6}$/i.test(hex) ? hex : "#A7A7A7";
  const n = Number.parseInt(color.slice(1),16);
  const luma = (.2126*(n>>16) + .7152*(n>>8 & 255) + .0722*(n&255))/255;
  return {backgroundColor:color,color:luma > .6 ? "#0B0B0B" : "#F5F5F5"};
}
const frequency = [7.4,10.2,13,9.1,11.7], phase = [0,1.3,2.6,.7,3.8];
export const still = [.38,.74,1,.64,.42];
export function level(time: number, i: number) {
  const f = frequency[i]*time, p = phase[i];
  return Math.max(3/14,Math.min(1,.22+.78*(.5+.35*Math.sin(f+p)+.15*Math.sin(f*.55+p*1.7))));
}
