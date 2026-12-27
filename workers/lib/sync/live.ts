import { eventCount, type RaceExtras } from "@stint/replay-core/events";
import { applyStrategy, type Strategy } from "@stint/replay-core/live/strategy";
import { LiveRing, manualDelay } from "@stint/replay-core/live/timeline";
import type { Driver, Replay, Track } from "@stint/replay-core/types";

const US = 1_000_000;
const quantizeSeconds = (seconds: number) => Math.round(seconds * US) / US;

/** Late packets or official revisions replace the corresponding entry.
 * RaceControl snapshots rely on chronological ordering, including on rewind. */
export function mergeEvents(events: RaceExtras, delta: RaceExtras) {
  const add = <T extends { time: number }>(rows: T[], updates: T[], identity: (item: T) => number | string) => {
    for (const item of updates) {
      const index = rows.findIndex((prev) => identity(prev) === identity(item));
      if (index >= 0) rows.splice(index, 1);
      rows.splice(eventCount(rows, item.time), 0, item);
    }
  };
  add(events.weather, delta.weather, (x) => x.time);
  add(events.raceControl, delta.raceControl, (x) => x.id);
  add(events.overtakes, delta.overtakes, (x) => x.id);
  add(events.teamRadio, delta.teamRadio, (x) => x.id);
  add(events.lapTelemetry, delta.lapTelemetry, (x) => x.driverID + "/" + x.lapNumber);
}

export class LiveReplay implements Replay {
  readonly source = "live";
  totalLaps: number | null = null;
  private strategies = new Map<string, Strategy>();
  drivers: Driver[] = [];
  startDate?: string;
  extras?: RaceExtras;
  private events?: RaceExtras;
  private through = -1;
  private nextEvent = 0;
  private timesByDriver = new Map<string, { lap: number; last: number; best: number; sectors: (number | null)[] }>();
  firstPlaybackTime = 0;
  manual: number | null = null;
  auto = 0.25;
  stalled = false;
  fault?: string;
  onUpdate?: (metadataChanged?: boolean) => void;
  private latest = new LiveRing(130);
  private rewind?: { start: number; ring: LiveRing };
  private requests = new Map<number, (error?: Error) => void>();
  private seq = 0;
  private sessionKey?: number;
  private epoch?: string;
  private resultEndUs = 0;
  private disposed = false;
  private release?: () => void;
  constructor(
    private track: Track,
    private worker: Worker,
    ready: (error?: Error) => void,
  ) {
    const fail = (error: string) => {
      if (this.disposed) return;
      this.fault = error;
      this.stalled = true;
      ready(Error(error));
      this.onUpdate?.();
      this.dispose();
    };
    const resetSession = () => {
      this.latest = new LiveRing(130);
      this.rewind = undefined;
      this.seq++;
      for (const reject of this.requests.values()) reject(Error("Live session changed."));
      this.requests.clear();
      this.events = undefined;
      this.extras = undefined;
      this.strategies.clear();
      this.timesByDriver.clear();
      this.totalLaps = null;
      this.through = -1;
      this.nextEvent = 0;
      this.firstPlaybackTime = 0;
      this.auto = 0.25;
      this.resultEndUs = 0;
    };
    const updateResultEnd = () => {
      let maxUs = 0;
      for (const strategy of this.strategies.values()) {
        for (const result of strategy.results) {
          if (
            typeof result.time === "number" &&
            Number.isFinite(result.time) &&
            result.time >= 0 &&
            result.time <= 86400
          ) {
            const us = Math.round(result.time * US);
            if (us > maxUs) maxUs = us;
          }
        }
      }
      this.resultEndUs = maxUs;
    };
    this.worker.onerror = () => fail("Live timing worker unavailable.");
    this.worker.onmessage = ({ data }) => {
      if (this.disposed) return;
      if (data.error) return fail(data.error);
      if (data.window) {
        const stale =
          (data.epoch !== undefined && this.epoch !== undefined && data.epoch !== this.epoch) ||
          (data.session !== undefined && this.sessionKey !== undefined && data.session !== this.sessionKey);
        if (!stale) {
          const ring = new LiveRing();
          for (const fix of data.window) ring.push(fix);
          if (data.id === this.seq) this.rewind = { start: data.start, ring };
        }
        this.requests.get(data.id)?.();
        this.requests.delete(data.id);
        return;
      }
      const nextSession = typeof data.session === "number" ? data.session : undefined;
      const nextEpoch = typeof data.epoch === "string" ? data.epoch : undefined;
      let reset = false;
      if (data.drivers || data.reset) {
        const sessionChanged =
          this.sessionKey !== undefined && nextSession !== undefined && nextSession !== this.sessionKey;
        const epochChanged =
          this.epoch !== undefined && nextEpoch !== undefined && nextEpoch !== this.epoch;
        if (data.reset || sessionChanged || epochChanged) {
          resetSession();
          reset = true;
        }
        if (nextSession !== undefined) this.sessionKey = nextSession;
        if (nextEpoch !== undefined) this.epoch = nextEpoch;
      }
      if (data.drivers) {
        if (!Array.isArray(data.drivers)) return fail("Invalid live driver metadata.");
        const seenNumbers = new Set<number>();
        const seenIds = new Set<string>();
        for (const d of data.drivers as Driver[]) {
          if (!d || typeof d.number !== "number" || seenNumbers.has(d.number)) {
            return fail("Duplicate live driver metadata.");
          }
          seenNumbers.add(d.number);
          if (d.id !== undefined) {
            if (typeof d.id !== "string" || !d.id || seenIds.has(d.id)) {
              return fail("Duplicate live driver metadata.");
            }
            seenIds.add(d.id);
          }
        }
        this.drivers = data.drivers;
        this.startDate = data.startDate;
      }
      if (data.extras) {
        this.events = data.extras;
        this.strategies.clear();
        this.resultEndUs = 0;
        this.through = -1;
        this.nextEvent = 0;
      }
      if (data.strategies) {
        for (const strategy of data.strategies as Strategy[]) {
          const results = Array.isArray(strategy.results)
            ? strategy.results
                .map((result) =>
                  typeof result.time === "number" && Number.isFinite(result.time)
                    ? { ...result, time: quantizeSeconds(result.time) }
                    : result,
                )
                .sort((a, b) => a.time - b.time)
            : [];
          this.strategies.set(strategy.driverID, { ...strategy, results });
        }
        updateResultEnd();
        this.through = -1;
        this.nextEvent = 0;
      }
      if (data.delta && this.events) {
        mergeEvents(this.events, data.delta);
        this.through = -1;
        this.nextEvent = 0;
      }
      if (data.stalled) this.stalled = true;
      if (data.fix) {
        const staleFix =
          (nextEpoch !== undefined && this.epoch !== undefined && nextEpoch !== this.epoch) ||
          (nextSession !== undefined && this.sessionKey !== undefined && nextSession !== this.sessionKey);
        if (!staleFix) {
          this.latest.push(data.fix);
          this.firstPlaybackTime = data.first;
          this.auto = data.delay;
          this.stalled = false;
          if (this.drivers.length && this.duration - this.firstPlaybackTime > 0.25) ready();
        }
      }
      this.onUpdate?.(!!(data.extras || data.delta || data.strategies || reset));
    };
    this.worker.onmessageerror = () => fail("Invalid live timing message.");
    try {
      this.worker.postMessage({ circuit: track.id });
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  get duration() {
    if (this.latest.duration <= 0) return 0;
    const latestUs = Math.round(this.latest.duration * US);
    return this.resultEndUs > 0
      ? Math.max(latestUs, this.resultEndUs + 1) / US
      : latestUs > 0
        ? latestUs / US
        : this.latest.duration;
  }
  get delay() {
    return this.manual ?? this.auto;
  }
  setDelay(value: number | null) {
    this.manual = value == null ? null : manualDelay(value);
  }
  sample(time: number) {
    const cache = this.rewind;
    const ring =
      time >= this.latest.first
        ? this.latest
        : cache && time >= cache.start && time <= cache.start + 10
          ? cache.ring
          : null;
    const frame = ring?.sample(time, this.drivers, this.track);
    if (!frame) return null;
    this.updateEvents(time);
    for (const car of frame.cars) {
      const record = this.timesByDriver.get(car.driver.id);
      if (record) {
        car.completedLaps = record.lap;
        car.lap = Math.max(car.lap, record.lap + 1);
        car.lastLap = record.last;
        car.bestLap = record.best;
        car.sectors = record.sectors;
      }
      if (this.totalLaps) car.lap = Math.min(car.lap, this.totalLaps);
      const strategy = this.strategies.get(car.driver.id);
      if (strategy) applyStrategy(car, time, strategy);
    }
    frame.lap = frame.cars[0].lap;
    return frame;
  }
  /** Event snapshots must also rewind. In particular, never let the weather
   * interpolator look ahead into a broadcast delay or a future flag change. */
  private updateEvents(time: number) {
    const source = this.events;
    if (!source || (time >= this.through && time < this.nextEvent)) return;
    this.through = time;
    this.nextEvent = Infinity;
    const visible = <T extends { time: number }>(rows: T[]) => {
      const end = eventCount(rows, time);
      if (end < rows.length) this.nextEvent = Math.min(this.nextEvent, rows[end].time);
      return rows.slice(0, end);
    };
    this.extras = {
      raceControl: visible(source.raceControl),
      weather: visible(source.weather),
      teamRadio: visible(source.teamRadio),
      overtakes: visible(source.overtakes),
      lapTelemetry: visible(source.lapTelemetry),
      classifications: [],
    };
    this.totalLaps = null;
    for (const strategy of this.strategies.values()) {
      const result = visible(strategy.results).at(-1);
      if (result) {
        this.extras.classifications.push({ ...result, gridPosition: strategy.gridPosition });
        // A DNS or retirement alone does not establish the end of a race.
        if (result.finishPosition === 1 && result.status === "finished") {
          this.extras.classificationTime = result.time;
          this.totalLaps = result.lapsCompleted ?? null;
        }
      }
    }
    this.timesByDriver.clear();
    for (const lap of this.extras.lapTelemetry) {
      if (!lap.lapDuration) continue;
      this.timesByDriver.set(lap.driverID, {
        lap: lap.lapNumber,
        last: lap.lapDuration,
        best: Math.min(lap.lapDuration, this.timesByDriver.get(lap.driverID)?.best ?? Infinity),
        sectors: [lap.sector1 ?? null, lap.sector2 ?? null, lap.sector3 ?? null],
      });
    }
  }
  async ensure(time: number) {
    if (this.disposed) throw Error("Live timing disconnected.");
    if (this.sample(time)) return;
    await new Promise<void>((resolve, reject) => {
      const id = ++this.seq;
      this.requests.set(id, (error) => (error ? reject(error) : resolve()));
      this.worker.postMessage({ id, seek: time });
    });
  }
  bind(signal: AbortSignal) {
    const cancel = () => this.dispose();
    signal.addEventListener("abort", cancel, { once: true });
    this.release = () => signal.removeEventListener("abort", cancel);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.release?.();
    this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null;
    this.worker.terminate();
    for (const reject of this.requests.values()) reject(Error("Live timing disconnected."));
    this.requests.clear();
    this.onUpdate = undefined;
  }
}

export function openLive(track: Track, signal: AbortSignal, worker: Worker): Promise<LiveReplay> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (error) {
        replay.dispose();
        reject(error);
      } else {
        replay.bind(signal);
        resolve(replay);
      }
    };
    const replay = new LiveReplay(track, worker, finish);
    const timer = setTimeout(
      () => finish(Error("No live timing data arrived. Check the selected race and live subscription.")),
      60000,
    );
    const cancel = () => finish(signal.reason ?? new DOMException("Navigation cancelled.", "AbortError"));
    signal.addEventListener("abort", cancel, { once: true });
  });
}
