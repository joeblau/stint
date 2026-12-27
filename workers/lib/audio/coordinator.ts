import type { Preferences, PreferencesPatch } from "../viewer";
import { RaceAudio } from "../engine";
import { Soundtrack } from "./soundtrack";

type Screen = { musicScreen: boolean; suspended: boolean };
export type AudioState = Screen & { hidden: boolean; prefs: Preferences };
export type Update = (prefs: PreferencesPatch) => void;

export function policy({musicScreen,suspended,hidden,prefs}: AudioState) {
  const available = !hidden && !suspended;
  return {
    music: available && musicScreen && prefs.soundtrack,
    engine: available && !musicScreen && prefs.audio,
    radio: available && !musicScreen,
  };
}

export class AudioCoordinator {
  readonly race = new RaceAudio();
  readonly music = new Soundtrack();
  private listeners = new Set<() => void>();
  private revision = 0;
  private gesture = false;
  private state?: AudioState;
  private mix = { engine: false, radio: false, music: false };
  private loadedEngine = false;
  private command = 0;
  private away = false;
  private frozen = false;
  error?: {title: string; message: string};
  stopRadio?: () => void;
  update: Update = () => {};
  enabled = true;
  busy = false;

  constructor() {
    this.race.allowed = () => this.mix.engine;
    this.race.ready = () => !this.music.fading && !this.music.playing;
    this.race.interrupted = () => this.stopRadio?.();
    this.race.failed = error => {
      if (!this.mix.engine) return;
      this.race.silence();
      this.update({ audio: false });
      this.error = {title:"Engine audio unavailable", message: (error as Error)?.message || "Unable to start race audio."};
      this.emit();
    };
    this.music.changed = this.emit;
    this.music.failed = message => {
      this.music.dispose();
      this.update({ soundtrack: false });
      this.error = { title:"Music unavailable", message };
      this.emit();
    };
  }
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.revision;
  private emit = () => { this.revision++; for (const notify of this.listeners) notify(); };
  dismiss = () => { this.error = undefined; this.emit(); };
  toggle = () => this.update({soundtrack: !this.enabled});
  get canPlayRadio() { return this.mix.radio; }

  async replace(file?: File) {
    if (this.busy) return;
    this.busy = true;
    this.emit();
    try {
      if (await this.music.replace(file)) this.update({soundtrack:true});
    } catch (error) {
      this.music.failed((error as Error).message);
    } finally {
      this.busy = false;
      this.emit();
    }
  }

  sync(state: AudioState) {
    const {prefs} = state, previous = this.mix;
    this.state = state;
    // pagehide can precede visibilitychange (including the back-forward
    // cache). A React preference update must not clear that suspension.
    const next = this.mix = policy({...state,hidden:state.hidden || this.away || this.frozen});
    this.race.setVolumes(prefs.volumes.engine,prefs.volumes.radio);
    this.music.setVolume(prefs.volumes.music);
    if (this.enabled !== prefs.soundtrack) {
      this.enabled = prefs.soundtrack;
      this.emit();
    }
    if (!next.radio && previous.radio) this.stopRadio?.();
    if (!next.engine) {
      if (this.loadedEngine) this.command++;
      this.race.silence();
      this.loadedEngine = false;
    }
    if (!next.music && (previous.music || this.music.fading)) this.music.pause(next.radio && prefs.soundtrack);
    if (this.gesture) this.start();
  }
  private start = () => {
    if (this.mix.music) void this.music.play();
    if (this.mix.engine && !this.loadedEngine) {
      this.loadedEngine = true;
      const token = this.command;
      void this.race.unlock().catch(error => {
        if (token !== this.command) return;
        this.loadedEngine = false;
        if (error?.name !== "NotAllowedError") this.race.failed(error);
      });
    }
  };
  private unlock = () => {
    this.gesture = true;
    this.start();
    this.recover();
  };
  private recover = () => {
    if (this.mix.radio) this.race.recover();
    if (this.mix.music) this.music.recover();
  };
  private pageHide = () => { this.away = true; this.visibility(); };
  private pageShow = () => { this.away = false; this.visibility(); };
  private online = () => { if (this.gesture && this.mix.music) void this.music.play(); };
  private freeze = () => { this.frozen = true; this.visibility(); };
  private resume = () => { this.frozen = false; this.visibility(); };
  private visibility = () => {
    if (this.state) this.sync({...this.state, hidden: document.hidden});
  };

  mount() {
    void this.music.restore();
    document.addEventListener("visibilitychange",this.visibility);
    document.addEventListener("freeze",this.freeze);
    document.addEventListener("resume",this.resume);
    window.addEventListener("pagehide",this.pageHide);
    window.addEventListener("pageshow",this.pageShow);
    window.addEventListener("online",this.online);
    window.addEventListener("stint:storage-cleared",this.music.clearStored);
    window.addEventListener("pointerdown",this.unlock,true);
    window.addEventListener("keydown",this.unlock,true);
    navigator.mediaDevices?.addEventListener?.("devicechange",this.recover);
    return () => {
      document.removeEventListener("visibilitychange",this.visibility);
      document.removeEventListener("freeze",this.freeze);
      document.removeEventListener("resume",this.resume);
      window.removeEventListener("pagehide",this.pageHide);
      window.removeEventListener("pageshow",this.pageShow);
      window.removeEventListener("online",this.online);
      window.removeEventListener("stint:storage-cleared",this.music.clearStored);
      window.removeEventListener("pointerdown",this.unlock,true);
      window.removeEventListener("keydown",this.unlock,true);
      navigator.mediaDevices?.removeEventListener?.("devicechange",this.recover);
      this.command++;
      this.away = this.frozen = this.gesture = this.loadedEngine = false;
      this.mix = {engine:false,radio:false,music:false};
      this.state = undefined;
      this.stopRadio?.();
      this.race.dispose();
      this.music.dispose();
    };
  }
}
export const audio = new AudioCoordinator();
