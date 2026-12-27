// Keep the indices in native PowerUnit order. They also cross the audio worklet boundary.
export const powerUnits = ["mercedes", "ferrari", "redBullFord", "honda", "audi"] as const;
export type PowerUnit = typeof powerUnits[number];

export function unitFor(team: string) {
  if (/racing bulls|red bull/i.test(team)) return 2;
  if (/aston martin/i.test(team)) return 3;
  if (/audi/i.test(team)) return 4;
  if (/ferrari|haas|cadillac/i.test(team)) return 1;
  return 0;
}
