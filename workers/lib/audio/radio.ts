import type { TeamRadioClip } from "@stint/replay-core/events";
import { verify } from "../history/decode";
import { download, retryCorrupt } from "../history/download";
import { audioLimit, audioURL, bounded } from "../sync/limits";
import type { RaceAudio } from "../engine";

export const messages = {
  missing: "No audio source is available for this team radio clip.",
  http: (status: number) => "Unable to stream team radio audio (HTTP "+status+").",
  empty: "Team radio stream returned empty audio data.",
  start: "Unable to start team radio audio playback.",
  interrupted: "Team radio playback did not complete.",
  decode: "Unable to decode team radio audio.",
};
export function hasPack(clip: TeamRadioClip) {
  return !!(clip.audioUrl && clip.audioFile && clip.audioFile.bytes <= audioLimit &&
    /^audio\/[a-z0-9_-][a-z0-9_.-]*\.(mp3|m4a|aac|wav|ogg|opus)$/i.test(clip.audioFile.path));
}
export function duration(value?: number) { return value && value > 0 && Number.isFinite(value) ? value : 0; }

/** A decoded clip can move to a new output without a second download or a
 * second auto-play claim. The old audio clock freezes when its route closes. */
export class RadioVoice {
  private source?: AudioBufferSourceNode;
  private offset = 0;
  private started = 0;
  private attempt = 0;
  constructor(private race: RaceAudio, private buffer: AudioBuffer, private ended: (error?: string) => void) {}

  get elapsed() {
    const played = this.source ? Math.max(0,this.source.context.currentTime-this.started) : 0;
    return Math.min(this.buffer.duration,this.offset+played);
  }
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
    this.race.routeChanged = this.play;
    this.detach();
    if (this.offset >= this.buffer.duration) return this.finish();
    try {
      const {ctx,gain} = await this.race.radioBus();
      if (attempt !== this.attempt) return;
      const source = this.source = ctx.createBufferSource();
      source.buffer = this.buffer;
      source.connect(gain);
      this.started = ctx.currentTime;
      source.onended = () => {
        if (attempt !== this.attempt) return;
        if (ctx.state === "closed") return this.race.recover();
        this.finish(this.elapsed+.1 < this.buffer.duration ? messages.interrupted : undefined);
      };
      source.start(0,this.offset);
      this.race.setSpeaking(true);
    } catch {
      if (attempt === this.attempt) this.finish(this.offset ? messages.interrupted : messages.start);
    }
  };
}

export class RadioLibrary {
  readonly played = new Set<string>();
  private readonly cache = new Map<string,ArrayBuffer>();
  private request?: AbortController;
  private token = 0;
  stop() {
    this.token++;
    this.request?.abort();
    this.request = undefined;
  }
  reset() {
    this.stop();
    this.played.clear();
    this.cache.clear();
  }
  get busy() { return !!this.request; }
  claim(clip?: TeamRadioClip) {
    if (!clip || this.busy || this.played.has(clip.id)) return false;
    this.played.add(clip.id);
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
      }
    }
    if (!remoteURL) throw Error(messages.missing);
    const url = audioURL(remoteURL);
    const cached = this.cache.get(url);
    if (cached) return {data:cached.slice(0),local:false};
    const result = await fetch("/stint/api/openf1?audio="+encodeURIComponent(url),{
      signal: AbortSignal.any([signal,AbortSignal.timeout(30000)]),redirect:"error",
    });
    if (!result.ok) throw Error(messages.http(result.status));
    if (!result.body) throw Error(messages.empty);
    const data = await new Response(bounded(result.body,audioLimit)).arrayBuffer();
    signal.throwIfAborted();
    if (!data.byteLength) throw Error(messages.empty);
    if (this.cache.size >= 24) this.cache.clear();
    this.cache.set(url,data);
    // decodeAudioData transfers ownership. Keep the cached copy attached.
    return {data:data.slice(0),local:false};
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
