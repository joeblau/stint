import type { Driver } from "@stint/replay-core/types";
import { parseExtras } from "@stint/replay-core/events";
import type { fit, Geo } from "./align";
import type { Endpoint, Row } from "./schema";
import { audioURL, replayJsonLimit } from "./limits";

export type Feeds = Partial<Record<Endpoint, Row[]>>;
const between = (n: number | undefined, lo: number, hi: number) => (n != null && n >= lo && n <= hi ? n : undefined);
const intBetween = (n: number | undefined, lo: number, hi: number) =>
  Number.isSafeInteger(n) ? between(n, lo, hi) : undefined;
const position = (n?: number) => intBetween(n, 1, 24);
const duration = (n?: number) => between(n, Number.MIN_VALUE, 86400);
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
function bearing(a: Geo, b: Geo) {
  const rad = Math.PI / 180,
    p = a.latitude * rad,
    q = b.latitude * rad,
    delta = (b.longitude - a.longitude) * rad;
  return (
    (Math.atan2(
      Math.sin(delta) * Math.cos(q),
      Math.cos(p) * Math.sin(q) - Math.sin(p) * Math.cos(q) * Math.cos(delta),
    ) /
      rad +
      360) %
    360
  );
}
function latest(stream: Row[] = [], maxAge = Infinity) {
  let index = -1;
  return (at: number) => {
    while (index + 1 < stream.length && stream[index + 1].date <= at) index++;
    return index >= 0 && at - stream[index].date <= maxAge ? stream[index] : undefined;
  };
}
export function channels(car?: Row) {
  return {
    speedKPH: between(car?.speed, 0, 500),
    throttle: car?.throttle == null ? undefined : clamp(car.throttle / 100, 0, 1),
    brake: car?.brake == null ? undefined : clamp(car.brake / 100, 0, 1),
    drs: car?.drs == null ? undefined : [10, 12, 14].includes(car.drs),
    gear: between(car?.nGear, 0, 8),
    rpm: between(car?.rpm, 0, 25000),
  };
}
export const compounds: Record<string, string> = { SOFT: "S", MEDIUM: "M", HARD: "H", INTERMEDIATE: "I", WET: "W" };

export function canonicalStartingGrid(rows?: Row[]): Map<number, number> {
  const grid = new Map<number, number>();
  if (!rows) return grid;
  for (const row of rows) {
    const pos = position(row.position);
    if (pos == null) continue;
    const existing = grid.get(row.driverNumber);
    if (existing != null && existing !== pos) {
      throw Error(
        "Conflicting OpenF1 starting_grid positions for driver #" +
          row.driverNumber +
          " (" +
          existing +
          " vs " +
          pos +
          ").",
      );
    }
    grid.set(row.driverNumber, pos);
  }
  return grid;
}

export function serializeReplayBlob(
  replay: Record<string, unknown> & { recordings: unknown[] },
  limit = replayJsonLimit,
  options: { release?: boolean } = {},
): Blob {
  const encoder = new TextEncoder();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  const push = (chunk: string) => {
    const encoded = encoder.encode(chunk);
    if ((bytes += encoded.byteLength) > limit) throw RangeError("Serialized replay exceeds size limit.");
    parts.push(encoded);
  };
  const { recordings, ...meta } = replay;
  const prefix = JSON.stringify(meta);
  push(prefix.length > 2 ? prefix.slice(0, -1) + ',"recordings":[' : '{"recordings":[');
  for (let i = 0; i < recordings.length; i++) {
    if (i > 0) push(",");
    push(JSON.stringify(recordings[i]));
    if (options.release) recordings[i] = null;
  }
  if (options.release) recordings.length = 0;
  push("]}");
  return new Blob(parts, { type: "application/json" });
}

export function recording(
  driver: Driver,
  locations: Row[],
  telemetry: Row[],
  feeds: Feeds,
  transform: ReturnType<typeof fit>,
  start: number,
  end: number,
  startingGrid?: ReadonlyMap<number, number>,
) {
  const mine = (rows?: Row[]) => rows?.filter((x) => x.driverNumber === driver.number) ?? [];
  const gridPositions = startingGrid ?? canonicalStartingGrid(feeds.starting_grid);
  const positions = mine(feeds.position),
    pos = latest(positions),
    interval = latest(mine(feeds.intervals), 10),
    car = latest(mine(telemetry), 2);
  type Sample = Geo & { time: number; heading: number; racePosition?: number; gapToLeader?: number } & Partial<
      ReturnType<typeof channels>
    >;
  const samples: Sample[] = [];
  for (const fix of locations) {
    if (fix.driverNumber !== driver.number) continue;
    const time = fix.date - start;
    if (time < 0 || fix.date > end || time <= (samples.at(-1)?.time ?? -1)) continue;
    const pt = transform.point(fix);
    if (
      !Number.isFinite(pt.latitude) ||
      !Number.isFinite(pt.longitude) ||
      Math.abs(pt.latitude) > 85 ||
      Math.abs(pt.longitude) > 180
    )
      continue;
    const racePosition = position(pos(fix.date)?.position),
      gap = interval(fix.date)?.gapToLeader;
    samples.push({
      ...pt,
      time,
      heading: 0,
      racePosition,
      gapToLeader: racePosition === 1 ? 0 : typeof gap === "number" ? between(gap, 0, 86400) : undefined,
      ...channels(car(fix.date)),
    });
  }
  if (samples.length < 2) return;
  if (samples[0].time > 0)
    samples.unshift({ time: 0, heading: 0, latitude: samples[0].latitude, longitude: samples[0].longitude });
  samples.forEach((sample, i) => {
    const a = samples[i - 1] ?? sample,
      b = samples[i + 1] ?? sample;
    sample.heading = bearing(a, a.latitude === b.latitude && a.longitude === b.longitude ? sample : b);
  });
  const tyres = new Map<number, string>();
  for (const stint of mine(feeds.stints)) {
    const compound = compounds[stint.compound?.toUpperCase() ?? ""];
    if (stint.lapStart && stint.lapStart >= 1 && compound) tyres.set(stint.lapStart, compound);
  }
  const stints = [...tyres].sort(([a], [b]) => a - b).map(([startLap, compound]) => ({ startLap, compound }));
  const pitStops = pitWindows(mine(feeds.pit), start, end);
  return {
    driver,
    samples,
    stints,
    pitStops,
    gridPosition: gridPositions.get(driver.number) ?? position(positions[0]?.position),
  };
}

export function pitWindows(rows: Row[], start: number, end: number) {
  const pitStops = [];
  let lastExit = 0;
  for (const row of rows) {
    const lane = duration(row.laneDuration) ?? duration(row.pitDuration) ?? duration(row.stopDuration);
    if (!lane || !(row.lapNumber >= 1)) continue;
    const entryTime = Math.max(0, row.date - start),
      exitTime = Math.min(end - start, row.date - start + lane);
    if (entryTime < lastExit || exitTime <= entryTime) continue;
    pitStops.push({
      lap: row.lapNumber,
      entryTime,
      exitTime,
      stationary: between(row.stopDuration, Number.MIN_VALUE, exitTime - entryTime),
    });
    lastExit = exitTime;
  }
  return pitStops;
}

export function radioSamples(rows: Row[], start: number, end: number) {
  const candidates: Row[] = [],
    seen = new Set<string>();
  for (const row of rows) {
    if (!row.recordingUrl || row.date < start - 120 || row.date > end + 300 || seen.has(row.recordingUrl)) continue;
    try {
      audioURL(row.recordingUrl);
    } catch {
      continue;
    }
    seen.add(row.recordingUrl);
    candidates.push(row);
  }
  return candidates.length <= 40
    ? candidates
    : Array.from({ length: 40 }, (_, i) => candidates[Math.floor((i * (candidates.length - 1)) / 39)]);
}
export function filename(row: Row, driver: string, index: number) {
  const ext = new URL(audioURL(row.recordingUrl!)).pathname.split(".").at(-1)!.toLowerCase();
  return (
    "radio-" +
    String(index + 1).padStart(2, "0") +
    "-" +
    (driver.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "driver") +
    "." +
    ext
  );
}
export function extras(
  data: Feeds,
  grid: Driver[],
  start: number,
  end: number,
  names: Map<string, string> = new Map(),
  startingGrid?: ReadonlyMap<number, number>,
) {
  const drivers = new Map(grid.map((d) => [d.number, d]));
  const id = (n: number) => drivers.get(n)?.id ?? String(n);
  const time = (date: number) => clamp(date - start, 0, end - start);
  const slice = (source: Row[] = [], before = 60, after = 300) =>
    source.filter((x) => x.date >= start - before && x.date <= end + after);
  const raceControl = [];
  for (const x of slice(data.race_control)) {
    const message = x.message?.trim() || undefined;
    const flag = x.flag?.trim() || undefined;
    if (!message && !flag) continue;
    const scope = x.scope?.trim() || undefined;
    const category = x.category?.trim() || (flag ? "Flag" : "Other");
    raceControl.push({
      id: "rc-" + raceControl.length,
      // Keep post-race notices separate from seekable events at the finish.
      time: Math.max(0, x.date - start),
      message: message ?? flag,
      flag,
      scope,
      category,
      sector: intBetween(x.sector, 1, 999),
      driverNumber: intBetween(x.driverNumber, 0, 999),
      lapNumber: intBetween(x.lapNumber, 1, 999),
    });
  }
  const weather = new Map();
  for (const x of slice(data.weather, 3600)) {
    const air = between(x.airTemperature, -60, 100),
      track = between(x.trackTemperature, -60, 120);
    if (air == null && track == null) continue;
    weather.set(time(x.date), {
      time: time(x.date),
      airTemperature: air ?? track,
      trackTemperature: track ?? air,
      windDirection: (((x.windDirection ?? 0) % 360) + 360) % 360,
      windSpeed: clamp(x.windSpeed ?? 0, 0, 200),
      pressure: between(x.pressure, 700, 1200) ?? 1013.25,
      humidity: clamp(x.humidity ?? 50, 0, 100),
      rainfall: clamp(x.rainfall ?? 0, 0, 1),
    });
  }
  const teamRadio = slice(data.team_radio, 120).map((x, i) => {
    const d = drivers.get(x.driverNumber);
    return {
      id: "radio-" + i + "-" + id(x.driverNumber),
      time: time(x.date),
      driverID: id(x.driverNumber),
      driverName: d?.name ?? "Driver " + x.driverNumber,
      driverNumber: x.driverNumber,
      teamColor: d?.color ?? "#A7A7A7",
      localAudioFilename: names.get(x.recordingUrl ?? ""),
      remoteURL: x.recordingUrl,
    };
  });
  const overtakes = slice(data.overtakes, 10, 60)
    .filter((x) => id(x.overtakenDriverNumber) !== id(x.overtakingDriverNumber) && position(x.position))
    .map((x, i) => ({
      id: "ot-" + i,
      time: time(x.date),
      position: x.position,
      overtakenDriverID: id(x.overtakenDriverNumber),
      overtakingDriverID: id(x.overtakingDriverNumber),
    }));
  const lapTelemetry = [];
  for (const x of data.laps ?? []) {
    const sector1 = duration(x.durationSector1),
      sector2 = duration(x.durationSector2),
      sector3 = duration(x.durationSector3);
    const lapDuration = duration(x.lapDuration),
      elapsed = lapDuration ?? (sector1 && sector2 && sector3 ? sector1 + sector2 + sector3 : 0);
    const date = x.dateStart ? x.dateStart + elapsed : x.lapNumber === 1 && lapDuration ? start + lapDuration : NaN;
    if (!(date >= start - 60 && date <= end + 300)) continue;
    lapTelemetry.push({
      driverID: id(x.driverNumber),
      lapNumber: x.lapNumber,
      time: time(date),
      lapDuration,
      sector1,
      sector2,
      sector3,
      segmentsSector1: x.segmentsSector1,
      segmentsSector2: x.segmentsSector2,
      segmentsSector3: x.segmentsSector3,
      i1Speed: between(x.i1Speed, 0, 500),
      i2Speed: between(x.i2Speed, 0, 500),
      stSpeed: between(x.stSpeed, 0, 500),
      isPitOutLap: x.isPitOutLap ?? false,
    });
  }
  const gridPositions = startingGrid ?? canonicalStartingGrid(data.starting_grid);
  const result = new Map<number, Row>();
  for (const row of data.session_result ?? []) {
    const finishPosition = position(row.position);
    const status = row.dsq ? "dsq" : row.dns ? "dns" : row.dnf ? "dnf" : "finished";
    if (status === "finished" && finishPosition == null) continue;
    result.set(row.driverNumber, row);
  }
  const classifications = [...result.entries()].map(([n, row]) => ({
    driverID: id(n),
    gridPosition: gridPositions.get(n),
    finishPosition: position(row.position),
    points: between(row.points, 0, 100),
    lapsCompleted: intBetween(row.numberOfLaps, 0, 999),
    status: (row.dsq ? "dsq" : row.dns ? "dns" : row.dnf ? "dnf" : "finished") as "finished" | "dnf" | "dns" | "dsq",
  }));
  return parseExtras({
    raceControl,
    weather: [...weather.values()],
    teamRadio,
    overtakes,
    lapTelemetry,
    classifications,
  });
}
