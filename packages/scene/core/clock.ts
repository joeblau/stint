export const prefersReducedMotion = () => !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

type CameraPosition = { distance: number; heading: number; pitch: number; lat: number; lon: number };
export function cameraChanged(a: CameraPosition, b: CameraPosition) {
  return (
    Math.abs(a.distance - b.distance) > 0.05 ||
    Math.abs(a.heading - b.heading) > 0.01 ||
    Math.abs(a.pitch - b.pitch) > 0.01 ||
    Math.abs(a.lat - b.lat) > 1e-7 ||
    Math.abs(a.lon - b.lon) > 1e-7
  );
}

/** A demand-driven scheduler, independent of replay time. Times and deltas in milliseconds. */
export class DisplayClock {
  private previous: number | null = null;
  private pending: number | null = null;
  private active = true;
  private continuous = false;
  private dirty = false;
  private disposed = false;
  get reducedMotion() {
    return prefersReducedMotion();
  }

  constructor(
    private readonly draw: (now: number, delta: number) => void,
    private readonly signal?: AbortSignal,
  ) {
    if (signal?.aborted) {
      this.disposed = true;
      return;
    }
    signal?.addEventListener('abort', this.dispose, { once: true });
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('blur', this.resetTime);
    window.addEventListener('pagehide', this.suspend);
    window.addEventListener('pageshow', this.visibility);
  }

  setActive(active: boolean) {
    if (active === this.active) return;
    this.active = active;
    this.visibility();
  }
  setContinuous(continuous: boolean) {
    this.continuous = continuous;
    if (continuous || this.dirty) this.request();
    else this.suspend();
  }
  readonly invalidate = () => {
    this.dirty = true;
    this.request();
  };
  private readonly resetTime = () => {
    this.previous = null;
  };
  private readonly suspend = () => {
    this.resetTime();
    if (this.pending !== null) cancelAnimationFrame(this.pending);
    this.pending = null;
  };
  private readonly visibility = () => {
    if (document.hidden || !this.active) this.suspend();
    else this.invalidate();
  };
  private request() {
    if (this.disposed || this.pending !== null || !this.active || document.hidden) return;
    this.pending = requestAnimationFrame(this.tick);
  }
  private readonly tick = (now: number) => {
    this.pending = null;
    if (document.hidden || !this.active || this.disposed) {
      this.suspend();
      return;
    }
    const delta = this.previous === null ? 0 : now - this.previous;
    // Leave headroom for 120 Hz timestamps with privacy rounding.
    if (this.continuous && delta > 0 && delta < 7.8) {
      this.request();
      return;
    }
    this.dirty = false;
    this.previous = now;
    this.draw(now, Math.min(175, Math.max(0, delta)));
    if (this.continuous || this.dirty) this.request();
    else this.resetTime();
  };
  readonly dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.suspend();
    this.signal?.removeEventListener('abort', this.dispose);
    document.removeEventListener('visibilitychange', this.visibility);
    window.removeEventListener('blur', this.resetTime);
    window.removeEventListener('pagehide', this.suspend);
    window.removeEventListener('pageshow', this.visibility);
  };
}
