import { CircuitRoute } from "./circuitRoute";
import { movingStartDelay, type RaceData } from "./trajectory/types";
import type { CarState, Track } from "./types";

/** Seconds, on the same timeline as the native replay. Index 0 is the start,
 * index 1 is the end of sector 1, index 3 is the first completed lap, etc. */
export type RaceTimingData = Record<string, {
  crossings: [index: number, time: number][];
  gridPosition?: number;
  stints: { startLap: number; compound: string }[];
  pitStops: { lap: number; entryTime: number; exitTime: number; stationary?: number }[];
  movingStartDelay: number;
}>;

type TimingFields = "lap" | "gap" | "interval" | "lastLap" | "bestLap" | "sectors" |
  "sectorColors" | "tyre" | "tyreAge" | "pitStops" | "gridPosition";
export type TimingInput = Omit<CarState, TimingFields> & Partial<Pick<CarState, TimingFields>>;
export type TimedCar = CarState;

function assertValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid replay timing metadata");
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sessionTime(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 86_400;
}

function positiveLap(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Validate downloaded timing once. Keep the native 24-car, 24-hour bounds. */
export function parseTiming(input: unknown): RaceTimingData {
  assertValid(object(input));
  const records = Object.entries(input);
  assertValid(records.length <= 24);
  for (const [id, data] of records) {
    assertValid(id.length > 0 && id.length <= 8 && object(data));
    assertValid(data.gridPosition == null ||
      (positiveLap(data.gridPosition) && data.gridPosition <= 24));
    assertValid(sessionTime(data.movingStartDelay));
    assertValid(Array.isArray(data.crossings) && Array.isArray(data.stints) && Array.isArray(data.pitStops));
    let lastIndex = -Infinity, lastTime = -Infinity;
    for (const item of data.crossings) {
      assertValid(Array.isArray(item) && item.length === 2 &&
        Number.isSafeInteger(item[0]) && item[0] > lastIndex &&
        sessionTime(item[1]) && item[1] >= lastTime);
      [lastIndex, lastTime] = item;
    }
    let lastLap = 0;
    for (const stint of data.stints) {
      assertValid(object(stint) && positiveLap(stint.startLap) && stint.startLap > lastLap &&
        typeof stint.compound === "string" && ["S", "M", "H", "I", "W"].includes(stint.compound));
      lastLap = stint.startLap;
    }
    let lastExit = 0;
    for (const stop of data.pitStops) {
      assertValid(object(stop) && positiveLap(stop.lap) && sessionTime(stop.entryTime) &&
        sessionTime(stop.exitTime) && stop.entryTime >= lastExit && stop.exitTime > stop.entryTime &&
        (stop.stationary == null || (sessionTime(stop.stationary) && stop.stationary > 0 &&
          stop.stationary <= stop.exitTime - stop.entryTime + 1e-6)));
      lastExit = stop.exitTime;
    }
  }
  return input as RaceTimingData;
}

interface Split {
  time: number;
  duration: number | null;
  best: number;
}

function addSplit(records: Split[], time: number, start: number | undefined) {
  const duration = start == null ? null : time - start;
  const best = Math.min(records.at(-1)?.best ?? Infinity, duration ?? Infinity);
  records.push({ time, duration, best });
}

function timingIndex(data: RaceTimingData[string]) {
  const laps: Split[] = [];
  const sectors: Split[][] = [[], [], []];
  const timeByBoundary = new Map<number, number>();
  for (const [index, time] of data.crossings) {
    timeByBoundary.set(index, time);
    const previous = timeByBoundary.get(index - 1);
    if (previous != null) addSplit(sectors[((index % 3) + 2) % 3], time, previous);
    // The first lap may have started before recording. Count its crossing
    // without inventing a duration for the missing prefix.
    if (index >= 3 && index % 3 === 0) addSplit(laps, time, timeByBoundary.get(index - 3));
  }
  return { data, laps, sectors };
}

function countAt(records: Split[], seconds: number) {
  let low = 0, high = records.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (records[mid].time <= seconds) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Session records outlive a driver's appearance in the classification. */
function recordHistory(times: Split[][]) {
  let best = Infinity;
  return times.flat().sort((a, b) => a.time - b.time).filter(split => {
    if (split.duration == null || split.duration >= best) return false;
    best = split.duration;
    return true;
  });
}

function bestAt(records: Split[], time: number) {
  return records[countAt(records, time) - 1]?.duration ?? Infinity;
}

const tolerance = 0.01;

function highlight(split: Split | undefined, sessionBest: number) {
  if (split?.duration == null) return null;
  if (split.duration <= sessionBest + tolerance) return "best";
  return split.duration <= split.best + tolerance ? "personal" : "normal";
}

/** The compact export uses negative integers for lapped cars and NaN for missing gaps. */
function gapValue(value: CarState["gap"] | undefined): CarState["gap"] {
  if (typeof value === "string") return value;
  if (value == null || !Number.isFinite(value)) return null;
  if (value >= 0) return value;
  if (!Number.isInteger(value)) return null;
  return "+" + (-value) + (value === -1 ? " LAP" : " LAPS");
}

function interpolate(x: Float64Array, y: Float64Array, t: number) {
  if (t <= x[0]) return y[0];
  if (t >= x[x.length-1]) return y[y.length-1];
  let lo = 0, hi = x.length-1;
  while (hi-lo > 1) {
    const mid = (lo+hi) >>> 1;
    if (x[mid] < t) lo = mid;
    else hi = mid;
  }
  return y[lo] + (y[hi]-y[lo]) * (t-x[lo]) / Math.max(.000001,x[hi]-x[lo]);
}

/** A seek is a binary search over immutable prefix results, never an accumulation
 * of rendered frames. Session bests are computed at the requested instant. */
export class RaceTiming {
  readonly data: RaceTimingData;
  private progress = new Map<string, { seconds: Float64Array; meters: Float64Array }>();
  private length = 0;

  /** Run in the import worker. The compact crossings are serializable without
   * retaining the much larger progress tables in a decoded replay. */
  static derive(input: RaceData, track: Track | CircuitRoute) {
    const route = track instanceof CircuitRoute ? track : new CircuitRoute(track.points.map(p => ({
      lat: track.origin.lat - p.z/track.origin.latMetersPerDeg,
      lon: track.origin.lon + p.x/track.origin.lonMetersPerDeg,
    })));
    const length = route.length;
    const origin = track instanceof CircuitRoute ? 0 : track.timingS * length/track.length;
    const data: RaceTimingData = Object.create(null);
    const progress: RaceTiming["progress"] = new Map();
    for (const r of input.recordings) {
      const seconds = new Float64Array(r.samples.length), meters = new Float64Array(seconds.length);
      const crossings: [number, number][] = [];
      let hint: number | undefined, lap = 0, previous = 0, boundary = 0;
      for (let i=0; i<seconds.length; i++) {
        const s = r.samples[i];
        const match = route.project({ lat: s.latitude, lon: s.longitude }, hint);
        hint = match.index;
        const station = (match.distance - origin + length) % length;
        if (i === 0) lap = station > length/2 ? -1 : 0;
        else if (station - previous < -length/2) lap++;
        else if (station - previous > length/2) lap--;
        previous = station;
        seconds[i] = s.time;
        const d = station + lap*length;
        // A reversing car cannot un-complete a sector or record a second crossing.
        meters[i] = i ? Math.max(meters[i-1], d) : d;
        if (!i) boundary = Math.ceil(d*3/length) || 0;
        while (boundary*length/3 <= meters[i]) {
          const f = i ? (boundary*length/3 - meters[i-1])/Math.max(.0001,meters[i]-meters[i-1]) : 0;
          crossings.push([boundary++, i ? seconds[i-1]+f*(s.time-seconds[i-1]) : s.time]);
        }
      }
      data[r.driver.id] = { crossings, gridPosition:r.gridPosition, stints:r.stints ?? [],
        pitStops:r.pitStops ?? [], movingStartDelay:movingStartDelay(r.samples) };
      progress.set(r.driver.id, { seconds, meters });
    }
    const result = new RaceTiming(data);
    result.progress = progress;
    result.length = length;
    return result;
  }

  distance(id: string, time: number) {
    const p = this.progress.get(id);
    return p ? interpolate(p.seconds,p.meters,time) : null;
  }

  timeBehind(id: string, aheadId: string, time: number) {
    const ahead = this.progress.get(aheadId);
    const target = this.distance(id,time);
    if (!ahead || target == null || target < ahead.meters[0]) return null;
    const difference = interpolate(ahead.seconds,ahead.meters,time) - target;
    if (difference <= 0) return 0;
    if (difference >= this.length) return -Math.floor(difference/this.length);
    return Math.max(0,time-interpolate(ahead.meters,ahead.seconds,target));
  }

  private readonly byId = new Map<string, ReturnType<typeof timingIndex>>();
  private readonly lapRecords: Split[];
  private readonly sectorRecords: Split[][];

  constructor(input: unknown) {
    this.data = parseTiming(input);
    for (const [id, data] of Object.entries(this.data)) this.byId.set(id, timingIndex(data));
    const drivers = [...this.byId.values()];
    this.lapRecords = recordHistory(drivers.map(driver => driver.laps));
    this.sectorRecords = [0, 1, 2].map(i => recordHistory(drivers.map(driver => driver.sectors[i])));
  }

  hasStarted(id: string, time: number): boolean | undefined {
    const entry = this.byId.get(id);
    return entry ? time >= entry.data.movingStartDelay : undefined;
  }

  /** Cars arrive in classification order, with the native gap and interval
   * at this instant. Returned snapshots are safe to retain across seeks. */
  rows(time: number, order: readonly TimingInput[]): CarState[] {
    const fastestLap = bestAt(this.lapRecords, time);
    const fastestSectors = this.sectorRecords.map(records => bestAt(records, time));
    return order.map((car, position) => {
      const timing = this.byId.get(car.driver.id);
      const completed = timing ? countAt(timing.laps, time) : Math.max(0, (car.lap ?? 1) - 1);
      const last = timing?.laps[completed - 1];
      const latest = timing?.sectors.map(records => records[countAt(records, time) - 1]);
      const gap = position === 0 ? 0 : gapValue(car.gap ?? this.timeBehind(car.driver.id,order[0].driver.id,time));
      let interval = position === 0 ? null : gapValue(car.interval ?? this.timeBehind(car.driver.id,order[position-1].driver.id,time));
      if (position > 0 && interval == null && typeof gap === "number") {
        const ahead = position === 1 ? 0 : gapValue(order[position - 1].gap);
        if (typeof ahead === "number") interval = Math.max(0, gap - ahead);
      }
      const data = timing?.data;
      const lap = completed + 1;
      let tyre: string | null = null, tyreAge: number | null = null;
      for (const stint of data?.stints ?? []) {
        if (stint.startLap > lap) break;
        tyre = stint.compound;
        tyreAge = lap - stint.startLap + 1;
      }
      let stops = 0;
      let pitStatus: CarState["pitStatus"] = null, lastStop: number | undefined;
      for (const stop of data?.pitStops ?? []) {
        if (stop.entryTime > time) break;
        if (time < stop.exitTime) {
          pitStatus = "in";
          break;
        }
        stops++;
        lastStop = stop.stationary ?? stop.exitTime - stop.entryTime;
        pitStatus = time - stop.exitTime < 45 ? "out" : "stopped";
      }
      const bestLap = last && Number.isFinite(last.best) ? last.best : null;
      return {
        ...car, lap, completedLaps: completed, gap, interval,
        gridPosition: data?.gridPosition ?? car.gridPosition ?? null,
        lastLap: last?.duration ?? null, lastLapColor: highlight(last, fastestLap),
        bestLap, bestLapColor: bestLap == null ? null : bestLap <= fastestLap + tolerance ? "best" : "normal",
        sectors: latest?.map((split) => split?.duration ?? null) ?? [null, null, null],
        sectorColors: latest?.map((split, i) => highlight(split, fastestSectors[i])) ?? [null, null, null],
        tyre, tyreAge, pitStops: data ? stops : null, lastStop, pitStatus,
      };
    });
  }
}
