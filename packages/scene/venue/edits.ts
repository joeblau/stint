// Opening-lap windows shared with the native CircuitFilm planner. A verified
// replay pack can move the cut to a clearer window and select a different hero.
const openings: Readonly<Record<string, number>> = {
  melbourne: 20,
  shanghai: 50,
  suzuka: 14,
  miami: 20,
  montreal: 43,
  monaco: 56,
  barcelona: 17,
  spielberg: 12,
  silverstone: 38,
  spafrancorchamps: 14,
  budapest: 19,
  zandvoort: 13,
  monza: 34,
  madrid: 28,
  baku: 31,
  sepang: 22,
  singapore: 87,
  austin: 14,
  mexicocity: 52,
  interlagos: 12,
  lasvegas: 64,
  lusail: 28,
  yasmarina: 38,
};

export const filmStart = (circuitId: string) => openings[circuitId] ?? 20;
export const filmCuts = [0, 2.5, 4.5, 12.5, 15, 18.4, 21.2, 24.9, 30] as const;

export function shotAt(time: number, start: number) {
  // Compare against absolute times so seeking to a cut such as 38.9 is exact.
  for (let i = 0; i + 1 < filmCuts.length; i++) {
    const from = start + filmCuts[i];
    const to = start + filmCuts[i + 1];
    if (time >= from && time < to) {
      const t = (time - from) / (to - from);
      return { index: i, elapsed: time - start, drift: t * t * (3 - 2 * t) };
    }
  }
  return null;
}

export const shotCodes = [5, 2, 1, 8, 9, 2, 11, 12] as const;
export interface ListenerPose {
  x: number;
  y: number;
  z: number;
  rightX: number;
  rightZ: number;
  mode: import('@stint/replay-core/types').Camera;
  fixed: boolean;
  shotCode: number | null;
  spaPilot: boolean;
}
export let audioListener: ListenerPose | undefined;
export function publishListener(pose?: ListenerPose) {
  audioListener = pose;
}
