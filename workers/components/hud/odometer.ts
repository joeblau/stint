export const digitAt = (phase: number) => (phase % 10 + 10) % 10;

/** The target stays unbounded. A rollover from 9 to 0 advances to 10. */
export function targetPhase(phase: number, digit: number, rising: boolean, animated: boolean) {
  if (!animated) return digit;
  const current = digitAt(Math.round(phase));
  return Math.round(phase) + (rising ? digitAt(digit - current) : -digitAt(current - digit));
}

export function wheelGlyphs(phase: number) {
  const middle = Math.floor(phase);
  return [digitAt(middle - 1), digitAt(middle), digitAt(middle + 1)];
}

/** Normalized critically damped step, with both endpoints exact. */
export function rollProgress(elapsedMs: number) {
  const x = 8 * Math.max(0, Math.min(elapsedMs / 180, 1));
  return (1 - (1 + x) * Math.exp(-x)) / (1 - 9 * Math.exp(-8));
}
