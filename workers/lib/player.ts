import { grid } from "@stint/replay-core/catalog";
import { modelAliases } from "@stint/replay-core/grid";
import { powerUnits, unitFor, type PowerUnit } from "@stint/replay-core/powerUnit";
import type { LiveReplay } from "./sync/live";
import { ReplayClock } from "@stint/replay-core/clock";
import type { Circuit, RaceFrame, Replay, Track } from "@stint/replay-core/types";

/**
 * One synchronous sampler for the active renderer and the slower React HUD.
 * Keep the last complete frame on screen while a seek is resolving. A late
 * request may warm the decoder but must never replace a more recent seek.
 */
export class Player {
  readonly clock: ReplayClock;
  readonly modelAliases: Readonly<Record<string, string>>;
  readonly unitsByDriver: Readonly<Record<string, PowerUnit>>;
  readonly delayedStarters: Readonly<Record<string, number>>;
  readonly live?: LiveReplay;
  private followingLive = false;
  private waitingLive = false;
  private current: RaceFrame;
  private generation = 0;
  private requestTime: number | null = null;
  private disposed = false;
  private scrubWasPlaying: boolean | null = null;
  private lastDisplay = 0;
  seekRevision = 0;
  error: string | null = null;
  notify: () => void = () => {};

  constructor(readonly circuit: Circuit, readonly track: Track, readonly replay: Replay, initial: RaceFrame) {
    this.current = initial;
    this.modelAliases = modelAliases(replay.drivers);
    this.unitsByDriver = Object.fromEntries(replay.drivers.map(driver => {
      const team = driver.team || grid.find(entry => entry.id === driver.id)?.team || "";
      return [driver.id, powerUnits[unitFor(team)]];
    }));
    this.delayedStarters = replay.delayedStarters ?? {};
    this.clock = new ReplayClock(replay.duration, initial.time);
    if (replay.source === "live") {
      const live = this.live = replay as LiveReplay;
      this.followingLive = replay.duration - initial.time <= 1.5;
      live.onUpdate = (metadataChanged) => {
        if (this.disposed) return;
        this.clock.extend(live.duration);
        // Late official results can arrive after the position stream stops.
        // Refresh paused frames without advancing a spectator's TV delay.
        if (metadataChanged && live.duration > 0 && this.requestTime == null) {
          this.sample();
          this.notify();
        }
        if (live.fault && this.error !== live.fault) {
          this.error = live.fault;
          this.notify();
        }
        if (this.clock.time < live.firstPlaybackTime && !this.scrubbing) this.seek(live.firstPlaybackTime);
        if (live.duration > 0 && this.clock.time > live.duration - .000001 && !this.scrubbing) {
          this.seek(live.duration - .000001);
        }
        this.waitForFeed(live.stalled || this.clock.time >= live.duration ||
          (this.followingLive && live.duration - live.firstPlaybackTime < live.delay));
      };
    }
  }

  private waitForFeed(waiting: boolean) {
    if (this.waitingLive === waiting) return;
    this.waitingLive = waiting;
    this.clock.setBuffering(this.buffering);
    this.notify();
  }

  syncLive(delay: number | null) {
    if (!this.live) return;
    this.live.setDelay(delay);
    this.clock.setRate(1);
    this.seek(this.live.duration - Math.max(.000001, this.live.delay));
    this.followingLive = true;
    this.clock.play();
    this.live.onUpdate?.();
    this.notify();
  }

  getFrame = () => this.current;
  get buffering() { return this.waitingLive || this.requestTime !== null; }
  get scrubbing() { return this.scrubWasPlaying !== null; }

  private sample() {
    if (this.disposed) return;
    const time = this.clock.time;
    const frame = this.replay.sample(time);
    if (frame) {
      if (this.buffering) ++this.generation;
      this.requestTime = null;
      this.error = null;
      this.clock.setBuffering(this.waitingLive);
      this.current = frame;
      return;
    }
    if (this.requestTime === time) return;
    this.requestTime = time;
    this.error = null;
    this.clock.setBuffering(true);
    const request = ++this.generation;
    void this.replay.ensure(time).then(() => {
      if (this.disposed || request !== this.generation) return;
      const ready = this.replay.sample(time);
      if (!ready) throw new Error("Replay data unavailable at this time.");
      this.current = ready;
      this.clock.setBuffering(this.waitingLive);
      this.requestTime = null;
      this.notify();
    }).catch((err: unknown) => {
      if (this.disposed || request !== this.generation) return;
      this.requestTime = null;
      this.clock.setBuffering(this.waitingLive);
      this.clock.pause();
      this.error = err instanceof Error ? err.message : "Could not load this part of the replay.";
      this.notify();
    });
  }

  tick(now: number) {
    if (!this.clock.running || this.disposed) return;
    const live = this.live;
    if (live) {
      const edge = live.duration - .000001;
      const target = Math.max(live.firstPlaybackTime, live.duration - live.delay);
      if (this.followingLive && Math.abs(this.clock.time - target) > .5) {
        this.clock.seek(Math.min(edge, target));
      }
      if (this.clock.tick(now) >= edge) {
        this.clock.seek(edge);
        this.clock.play();
        this.waitForFeed(true);
      }
    } else this.clock.tick(now);
    if (this.clock.time !== this.current.time) this.sample();
    if (now - this.lastDisplay >= 100 || !this.clock.running) {
      this.lastDisplay = now;
      this.notify();
    }
  }

  seek = (seconds: number) => {
    if (this.live) {
      this.followingLive = false;
      this.waitingLive = this.live.stalled;
      seconds = Math.min(seconds, this.live.duration - .000001);
    }
    this.clock.seek(Math.max(this.replay.firstPlaybackTime, seconds));
    this.seekRevision++;
    this.sample();
    this.notify();
  };

  toggle = () => {
    if (this.scrubbing) return;
    if (this.clock.time >= this.clock.duration) this.seek(this.replay.firstPlaybackTime);
    this.followingLive = false;
    this.clock.toggle();
    if (this.error) this.sample();
    this.notify();
  };

  rate = (value: number) => {
    this.followingLive = false;
    this.clock.setRate(value);
    this.notify();
  };

  scrub = (active: boolean) => {
    if (active === this.scrubbing) return;
    if (active) {
      this.scrubWasPlaying = this.clock.playing;
      this.seekRevision++;
      this.clock.pause();
    } else {
      if (this.scrubWasPlaying && this.clock.time < this.clock.duration && !this.error) this.clock.play();
      this.scrubWasPlaying = null;
    }
    this.notify();
  };

  dispose() {
    this.disposed = true;
    this.generation++;
    this.clock.pause();
    this.replay.dispose();
    this.notify = () => {};
  }
}
