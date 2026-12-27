import type { FlyoverClock } from "@stint/scene/map/flight";

/** Match the race transport's 5-second and Shift + 30-second steps. */
export function flyoverTarget(key: string, shift: boolean, seconds: number, duration: number) {
  const step = shift ? 30 : 5;
  switch (key) {
    case "ArrowRight": case "ArrowUp": return Math.min(duration, seconds + step);
    case "ArrowLeft": case "ArrowDown": return Math.max(0, seconds - step);
    case "Home": return 0;
    case "End": return duration;
    default: return null;
  }
}

type Clock = Pick<FlyoverClock, "playing" | "suspended" | "duration" | "setPlaying" | "seek">;

/** Captured pointer input must preserve an explicit pause across a seek. */
export class FlyoverDrag {
  private pointer: number | null = null;
  private resume = false;

  constructor(private readonly clock: Clock) {}

  get active() { return this.pointer !== null; }

  begin(pointer: number) {
    if (this.active || this.clock.suspended) return false;
    this.pointer = pointer;
    this.resume = this.clock.playing;
    this.clock.setPlaying(false);
    return true;
  }

  move(pointer: number, x: number, bounds: Pick<DOMRect, "left" | "width">) {
    if (pointer !== this.pointer) return;
    // Match the center and travel of the shared 12px range thumb.
    const fraction = (x - bounds.left - 6) / Math.max(1, bounds.width - 12);
    this.clock.seek(Math.min(1, Math.max(0, fraction)) * this.clock.duration);
  }

  finish(pointer = this.pointer) {
    if (!this.active || pointer !== this.pointer) return;
    this.pointer = null;
    this.clock.setPlaying(this.resume);
  }
}
