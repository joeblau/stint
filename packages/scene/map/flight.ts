import type { Track } from '@stint/replay-core/types';
import { flyoverDuration, limit } from './camera';

/**
 * The flyover moves independently of race playback. Scrubs, pauses and
 * suspension rebase the elapsed time once, so the two renderers and controls
 * can sample the same instant without a React update on every animation frame.
 */
export class FlyoverClock {
  readonly duration: number;
  private anchor: number;
  private position = 0;
  private active = true;
  private repeat = false;
  private blocked = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    track: Track,
    start: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.duration = flyoverDuration(track);
    this.anchor = start;
  }

  get playing() {
    return this.active;
  }
  get suspended() {
    return this.blocked;
  }
  get loop() {
    return this.repeat;
  }

  /** Seconds since the beginning of the pass. Frame timestamps are milliseconds. */
  time(now = this.now()) {
    if (!this.active || this.blocked) return this.position;
    const seconds = this.position + Math.max(0, now - this.anchor) / 1000;
    return this.repeat ? seconds % this.duration : Math.min(this.duration, seconds);
  }

  seek(seconds: number) {
    if (!Number.isFinite(seconds)) return;
    this.anchor = this.now();
    this.position = limit(seconds, 0, this.duration);
    this.notify();
  }

  setPlaying(playing: boolean) {
    if (this.active === playing) return;
    this.rebase();
    this.active = playing;
    this.notify();
  }

  /** Keep the user's pause choice when the document hides or a dialog opens. */
  setSuspended(suspended: boolean) {
    if (this.blocked === suspended) return;
    this.rebase();
    this.blocked = suspended;
    this.notify();
  }

  setLoop(loop: boolean) {
    if (this.repeat === loop) return;
    this.rebase();
    this.repeat = loop;
    this.notify();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private rebase() {
    const now = this.now();
    this.position = this.time(now);
    this.anchor = now;
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }
}
