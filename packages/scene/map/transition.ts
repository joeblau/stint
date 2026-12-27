/** Continuous reversal from the value already on screen, including during pause. */
export class Transition {
  private start = 0;
  private initial = 0;
  private target = 0;
  private value = 0;
  private first = true;
  get running() {
    return this.value !== this.target;
  }
  constructor(private readonly duration: number) {}
  sample(goal: number, now: number, snap = false) {
    if (this.first || snap) {
      this.first = false;
      return (this.value = this.initial = this.target = goal);
    }
    if (this.target !== goal) {
      this.initial = this.value;
      this.start = now;
      this.target = goal;
    }
    const t = Math.min(1, Math.max(0, (now - this.start) / this.duration));
    return (this.value = t === 1 ? goal : this.initial + (goal - this.initial) * t * t * (3 - 2 * t));
  }
}
