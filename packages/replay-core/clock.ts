/** All public positions are session-relative seconds, except timeUs. */
const US = 1_000_000;
export const playbackRates = [0.5, 1, 2, 4] as const;

/**
 * A single synchronous clock for graphics, audio, event and UI consumers.
 * Rendering can change hands (e.g. map to venue) without changing time.
 * Use tick() with RAF timestamps, or advance() with measured frame deltas.
 */
export class ReplayClock {
  private endUs: number;
  private currentUs = 0;
  private remainder = 0;
  private lastTimestamp: number | undefined;
  private requestedPlay = false;
  private background = false;
  private buffering = false;
  private speed = 1;

  constructor(duration: number, startSeconds = 0) {
    this.endUs = Math.round(duration * US);
    if (duration < 0 || !Number.isSafeInteger(this.endUs)) throw new RangeError("Invalid replay duration");
    this.seek(startSeconds);
  }

  extend(duration: number) {
    const next = Math.round(duration * US);
    if (!Number.isSafeInteger(next) || duration < 0) throw new RangeError("Invalid replay duration");
    this.endUs = Math.max(this.endUs, next);
  }

  get time() { return this.currentUs / US; }
  get timeUs() { return this.currentUs; }
  get duration() { return this.endUs / US; }
  get playing() { return this.requestedPlay; }
  get suspended() { return this.background || this.buffering; }
  get running() { return this.playing && !this.suspended; }
  get rate() { return this.speed; }

  play() {
    if (this.currentUs === this.endUs) this.seek(0);
    if (!this.requestedPlay) this.lastTimestamp = undefined;
    this.requestedPlay = this.endUs > 0;
  }

  pause() {
    this.requestedPlay = false;
    this.lastTimestamp = undefined;
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(seconds: number): number {
    if (!Number.isFinite(seconds)) return this.time;
    this.currentUs = Math.min(this.endUs, Math.max(0, Math.round(seconds * US)));
    this.remainder = 0;
    this.lastTimestamp = undefined;
    if (this.currentUs >= this.endUs) this.pause();
    return this.time;
  }

  /** Frame stepping is independent of the current playback rate. */
  step(deltaSeconds: number): number {
    this.pause();
    return this.seek(this.time + deltaSeconds);
  }

  setRate(rate: number) {
    if (!playbackRates.some((speed) => speed === rate)) throw new RangeError("Unsupported replay rate");
    this.speed = rate;
  }

  /** The user's intent to play survives a temporary suspension. */
  setBackground(hidden: boolean) {
    if (this.background !== hidden) this.lastTimestamp = undefined;
    this.background = hidden;
  }

  setBuffering(waiting: boolean) {
    if (this.buffering !== waiting) this.lastTimestamp = undefined;
    this.buffering = waiting;
  }

  tick(timestampMs: number): number {
    if (!this.running || !Number.isFinite(timestampMs)) return this.time;
    const previous = this.lastTimestamp ?? timestampMs;
    if (timestampMs < previous) return this.time;
    this.lastTimestamp = timestampMs;
    return this.advance((timestampMs - previous) / 1_000);
  }

  advance(elapsedSeconds: number): number {
    if (!this.running || !Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return this.time;
    // Match RaceSession.advanceFrame's cap on foreground stalls. Carry fractional
    // microseconds rather than rounding each frame independently at 60 or 120 Hz.
    const delta = Math.min(0.25, elapsedSeconds) * this.speed * US + this.remainder;
    const integerDelta = Math.round(delta);
    this.remainder = delta - integerDelta;
    this.currentUs = Math.min(this.endUs, this.currentUs + integerDelta);
    if (this.currentUs >= this.endUs) this.pause();
    return this.time;
  }
}
