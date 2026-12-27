import type { Replay, WeatherOverride } from "./types";
import type { ReplayFile } from "./history/wire";

/** Same streams as RacePackExtras. Times are seconds on the replay clock. */
export interface RaceControlEvent {
  id: string;
  time: number;
  category: string;
  message: string;
  flag?: string;
  scope?: string;
  sector?: number;
  driverNumber?: number;
  lapNumber?: number;
}

export interface WeatherSample {
  time: number;
  airTemperature: number;
  trackTemperature: number;
  humidity: number;
  pressure: number;
  windSpeed: number;
  windDirection: number;
  rainfall: number;
}

export interface TeamRadioClip {
  id: string;
  time: number;
  driverID: string;
  driverNumber: number;
  driverName: string;
  teamColor: string;
  transcript?: string;
  localAudioFilename?: string;
  remoteURL?: string;
  durationSeconds?: number;
  /** Assigned by the decoder only after resolving against the local audio inventory. */
  audioUrl?: string;
  audioFile?: ReplayFile;
}

export interface OvertakeEvent {
  id: string;
  time: number;
  overtakingDriverID: string;
  overtakenDriverID: string;
  position: number;
}

export interface OfficialLapRecord {
  time: number;
  driverID: string;
  lapNumber: number;
  isPitOutLap: boolean;
  lapDuration?: number;
  sector1?: number;
  sector2?: number;
  sector3?: number;
  segmentsSector1?: number[];
  segmentsSector2?: number[];
  segmentsSector3?: number[];
  i1Speed?: number;
  i2Speed?: number;
  stSpeed?: number;
}

export interface DriverClassification {
  driverID: string;
  gridPosition?: number;
  finishPosition?: number;
  points?: number;
  status: "finished" | "dnf" | "dns" | "dsq";
  lapsCompleted?: number;
}

export interface RaceExtras {
  raceControl: RaceControlEvent[];
  weather: WeatherSample[];
  teamRadio: TeamRadioClip[];
  overtakes: OvertakeEvent[];
  lapTelemetry: OfficialLapRecord[];
  classifications: DriverClassification[];
  /** Assigned by LiveReplay only after the official results have arrived. */
  classificationTime?: number;
  /** Verified offline from a release cue and actual stopped cars on the grid. */
  startingRedsUntil?: number;
}

export const MAX_EVENT_TEXT = 160;
export const MAX_EVENT_MESSAGE = 8192;
export const EVENT_STREAM_LIMITS = {
  raceControl: 4_000,
  weather: 4_000,
  teamRadio: 1_000,
  overtakes: 4_000,
  lapTelemetry: 8_000,
  classifications: 64,
} as const;

type EventStreamName = keyof typeof EVENT_STREAM_LIMITS;

type Row = Record<string, unknown>;

function invalid(field: string): never {
  throw new Error(`Invalid replay extras (${field})`);
}

function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("object");
  return value as Row;
}

function text(value: unknown, max = MAX_EVENT_TEXT): string {
  if (typeof value !== "string" || value.length > max) invalid("text");
  return value;
}

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid("measurement");
  return value;
}

function integer(value: unknown): number {
  if (!Number.isSafeInteger(value)) invalid("integer");
  return value as number;
}

function positiveInteger(value: unknown): number {
  const n = integer(value);
  if (n <= 0) invalid("positive integer");
  return n;
}

function nonNegativeInteger(value: unknown): number {
  const n = integer(value);
  if (n < 0) invalid("non-negative integer");
  return n;
}

function seconds(value: unknown): number {
  // Match ReplayClock's microsecond precision. A seek to a message must include that message.
  return integer(Math.round(number(value) * 1e6)) / 1e6;
}

function optional<T>(value: unknown, read: (v: unknown) => T) {
  return value == null ? undefined : read(value);
}

function sectors(value: unknown): number[] | undefined {
  if (value == null) return;
  if (!Array.isArray(value) || value.length > 1024) invalid("segments");
  return value.map(integer);
}

function rows<T>(input: unknown, name: EventStreamName, read: (row: Row) => T): T[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > EVENT_STREAM_LIMITS[name]) invalid(name);
  return input.map((raw) => read(object(raw)));
}

/** Only the official recording host is supported by the edge audio proxy.
 * A replay cannot supply its own local path, origin or credentials. */
function remoteClip(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 4096) return;
  try {
    const url = new URL(raw.trim());
    if (/^https?:$/.test(url.protocol) && url.host === "livetiming.formula1.com" &&
        !url.username && !url.password && /\.(mp3|m4a|aac|wav|ogg)$/i.test(url.pathname)) {
      url.protocol = "https:";
      return url.href;
    }
  } catch { /* A missing recording need not invalidate a whole replay. */ }
}

/** Reject corrupt fields at the boundary. Never trust embedded local audio URLs. */
export function parseExtras(input: unknown): RaceExtras {
  const data = object(input);
  const stream = <T extends { time: number }>(name: EventStreamName, read: (row: Row) => T): T[] =>
    rows(data[name], name, read).sort((a, b) => a.time - b.time);
  const uniqueStream = <T extends { id: string; time: number }>(
    name: "raceControl" | "teamRadio" | "overtakes",
    read: (row: Row) => T,
  ): T[] => {
    const seen = new Set<string>();
    return rows(data[name], name, (row) => {
      const parsed = read(row);
      if (seen.has(parsed.id)) invalid(`${name} duplicate id`);
      seen.add(parsed.id);
      return parsed;
    }).sort((a, b) => a.time - b.time);
  };
  const startingRedsUntil = optional(data.startingRedsUntil, seconds);
  if (startingRedsUntil != null && (startingRedsUntil <= 0 || startingRedsUntil > 5)) invalid("release");
  return {
    startingRedsUntil,
    raceControl: uniqueStream("raceControl", (r) => ({
      id: text(r.id), time: seconds(r.time), category: text(r.category), message: text(r.message, MAX_EVENT_MESSAGE),
      flag: optional(r.flag, text), scope: optional(r.scope, text), sector: optional(r.sector, integer),
      driverNumber: optional(r.driverNumber, integer), lapNumber: optional(r.lapNumber, integer),
    })),
    weather: stream("weather", (r) => ({
      time: seconds(r.time), airTemperature: number(r.airTemperature), trackTemperature: number(r.trackTemperature),
      humidity: number(r.humidity), pressure: number(r.pressure), rainfall: number(r.rainfall),
      windSpeed: number(r.windSpeed), windDirection: number(r.windDirection),
    })),
    teamRadio: uniqueStream("teamRadio", (r) => {
      const filename = optional(r.localAudioFilename, text);
      if (filename != null && !/^[a-z0-9_-][a-z0-9_.-]*\.(mp3|m4a|ogg|wav|aac|opus)$/i.test(filename)) invalid("radio filename");
      const remoteURL = remoteClip(r.remoteURL);
      const teamColor = text(r.teamColor);
      if (!/^#?[\da-f]{6}$/i.test(teamColor)) invalid("team color");
      return {
        id: text(r.id), time: seconds(r.time), driverID: text(r.driverID), driverNumber: integer(r.driverNumber),
        driverName: text(r.driverName), teamColor: teamColor.startsWith("#") ? teamColor : "#" + teamColor,
        ...(remoteURL ? {remoteURL} : {}), localAudioFilename: filename, durationSeconds: optional(r.durationSeconds, number),
        transcript: optional(r.transcript, (v) => text(v, MAX_EVENT_MESSAGE)),
      };
    }),
    overtakes: uniqueStream("overtakes", (r) => ({
      id: text(r.id), time: seconds(r.time), overtakingDriverID: text(r.overtakingDriverID),
      overtakenDriverID: text(r.overtakenDriverID), position: integer(r.position),
    })),
    lapTelemetry: stream("lapTelemetry", (r) => ({
      time: seconds(r.time), driverID: text(r.driverID), lapNumber: integer(r.lapNumber),
      isPitOutLap: typeof r.isPitOutLap === "boolean" ? r.isPitOutLap : invalid("pit out"),
      lapDuration: optional(r.lapDuration, number), sector1: optional(r.sector1, number),
      sector2: optional(r.sector2, number), sector3: optional(r.sector3, number),
      segmentsSector1: sectors(r.segmentsSector1), segmentsSector2: sectors(r.segmentsSector2),
      segmentsSector3: sectors(r.segmentsSector3), i1Speed: optional(r.i1Speed, number),
      i2Speed: optional(r.i2Speed, number), stSpeed: optional(r.stSpeed, number),
    })),
    classifications: rows(data.classifications, "classifications", (r) => {
      const status = r.status;
      if (status !== "finished" && status !== "dnf" && status !== "dns" && status !== "dsq") invalid("classification");
      const gridPosition = optional(r.gridPosition, positiveInteger);
      const finishPosition = optional(r.finishPosition, positiveInteger);
      const lapsCompleted = optional(r.lapsCompleted, nonNegativeInteger);
      if (status === "finished" && finishPosition == null) invalid("classification finishPosition");
      return {
        driverID: text(r.driverID), status, gridPosition, finishPosition,
        points: optional(r.points, number), lapsCompleted,
      };
    }),
  };
}

export const emptyExtras = parseExtras({});

/** Upper bound into a chronological stream, including all ties at the current timestamp. */
export function eventCount(stream: readonly { time: number }[], time: number): number {
  let lo = 0, hi = stream.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (stream[mid].time <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function isStartingRed(extras: RaceExtras | undefined, time: number): boolean {
  return time >= 0 && time < (extras?.startingRedsUntil ?? 0);
}

type ReplayEnd = Pick<Replay, "source" | "duration" | "extras">;

/** Only finished full races may expose post-race clips and the final classification. */
export function raceFinished(replay: ReplayEnd, time: number) {
  if (!Number.isFinite(time)) return false;
  if (replay.source === "live") return time >= (replay.extras?.classificationTime ?? Infinity);
  return replay.source === "historical" && time >= replay.duration;
}

function isValidClassification(entry: DriverClassification): boolean {
  if (entry.status !== "finished" && entry.status !== "dnf" && entry.status !== "dns" && entry.status !== "dsq") {
    return false;
  }
  if (entry.gridPosition != null && (!Number.isSafeInteger(entry.gridPosition) || entry.gridPosition <= 0)) {
    return false;
  }
  if (entry.finishPosition != null && (!Number.isSafeInteger(entry.finishPosition) || entry.finishPosition <= 0)) {
    return false;
  }
  if (entry.lapsCompleted != null && (!Number.isSafeInteger(entry.lapsCompleted) || entry.lapsCompleted < 0)) {
    return false;
  }
  return entry.status !== "finished" || (entry.finishPosition != null && entry.finishPosition > 0);
}

export function finalClassification(replay: ReplayEnd, time: number) {
  if (!raceFinished(replay, time)) return [];
  return (replay.extras?.classifications ?? [])
    .filter(isValidClassification)
    .slice()
    .sort((a, b) =>
      (a.finishPosition ?? Infinity) - (b.finishPosition ?? Infinity) ||
      (b.lapsCompleted ?? 0) - (a.lapsCompleted ?? 0));
}

export function activeRadioAt(extras: RaceExtras | undefined, time: number, driverID?: string) {
  const clips = extras?.teamRadio ?? emptyExtras.teamRadio;
  for (let i = eventCount(clips, time) - 1; i >= 0; i--) {
    const clip = clips[i];
    if (driverID && clip.driverID !== driverID) continue;
    const duration = clip.durationSeconds && Number.isFinite(clip.durationSeconds) && clip.durationSeconds > 0 ? clip.durationSeconds : 8;
    if (time <= clip.time + duration) return clip;
  }
}

export function speedTrapAt(extras: RaceExtras | undefined, time: number) {
  type Entry = OfficialLapRecord & { stSpeed: number };
  const best = new Map<string, Entry>();
  for (const lap of extras?.lapTelemetry ?? []) {
    if (!Number.isFinite(time) || !Number.isFinite(lap.time) || lap.time > time) continue;
    const speed = lap.stSpeed;
    const previous = best.get(lap.driverID);
    if (speed && Number.isFinite(speed) && speed > 0 &&
        (!previous || speed > previous.stSpeed || speed === previous.stSpeed && lap.time < previous.time)) {
      best.set(lap.driverID, { ...lap, stSpeed: speed });
    }
  }
  return [...best.values()]
    .sort((a, b) => b.stSpeed - a.stSpeed || a.time - b.time || a.driverID.localeCompare(b.driverID))
    .slice(0, 5);
}

const degrees = (v: number) => (v % 360 + 360) % 360;
const wetness = (v: number) => Math.min(1, Math.max(0, v));

function observedWeather(stream: WeatherSample[], time: number): WeatherSample | null {
  if (!stream.length || !Number.isFinite(time)) return null;
  const next = eventCount(stream, time);
  const a = stream[Math.max(0, next - 1)], b = stream[next];
  if (!b || time <= a.time) return { ...a, windDirection: degrees(a.windDirection), rainfall: wetness(a.rainfall) };
  const f = (time - a.time) / (b.time - a.time);
  const mix = (x: number, y: number) => x + (y - x) * f;
  const delta = degrees(b.windDirection - a.windDirection + 180) - 180;
  return {
    time,
    airTemperature: mix(a.airTemperature, b.airTemperature), trackTemperature: mix(a.trackTemperature, b.trackTemperature),
    humidity: mix(a.humidity, b.humidity), pressure: mix(a.pressure, b.pressure), windSpeed: mix(a.windSpeed, b.windSpeed),
    windDirection: degrees(a.windDirection + delta * f), rainfall: wetness(mix(a.rainfall, b.rainfall)),
  };
}

/** Mirrors the temperature, wind, humidity and rainfall limits used by WeatherOverride in Swift. */
const presets = {
  clear:     { air: 25, track: 40, delta: 10, humidity: 42, limit: 50, pressure: 1013.2, wind: 3,   minWind: 0,   rain: 0 },
  overcast:  { air: 19, track: 25, delta: 8,  humidity: 72, limit: 72, pressure: 1009,   wind: 5,   minWind: 4,   rain: 0 },
  lightRain: { air: 17, track: 20, delta: 4,  humidity: 84, limit: 82, pressure: 1004,   wind: 6.5, minWind: 5.5, rain: 0.45 },
  heavyRain: { air: 15, track: 17, delta: 2,  humidity: 95, limit: 92, pressure: 998,    wind: 10,  minWind: 9,   rain: 1 },
};

export function weatherAt(extras: RaceExtras | undefined, time: number, override: WeatherOverride = "auto"): WeatherSample | null {
  const sample = observedWeather(extras?.weather ?? emptyExtras.weather, time);
  if (override === "auto") return sample;
  const p = presets[override];
  const air = sample?.airTemperature ?? p.air, track = sample?.trackTemperature ?? p.track;
  const humidity = sample?.humidity ?? p.humidity;
  return {
    time: sample?.time ?? 0, airTemperature: air,
    trackTemperature: (override === "clear" ? Math.max : Math.min)(track, air + p.delta),
    humidity: (override === "clear" ? Math.min : Math.max)(humidity, p.limit),
    pressure: sample?.pressure ?? p.pressure, windDirection: sample?.windDirection ?? 180,
    windSpeed: Math.max(sample?.windSpeed ?? p.wind, p.minWind), rainfall: p.rain,
  };
}

export type TrackFlag = "green" | "yellow" | "doubleYellow" | "virtualSafetyCar" | "safetyCar" | "red" | "chequered";

interface FlagSnapshot {
  flag: TrackFlag;
  sectors: readonly number[];
}

interface FlagHistory {
  length: number;
  snapshots: FlagSnapshot[];
  hasFlagFeed: boolean;
}

const initialFlag: FlagSnapshot = { flag: "green", sectors: [] };
const flagHistory = new WeakMap<readonly RaceControlEvent[], FlagHistory>();

/** A steward mentioning a safety car, or a blue flag for a driver, is not a track-wide order. */
function flagOrder(event: RaceControlEvent): TrackFlag | undefined {
  const scope = event.scope?.trim().toUpperCase();
  if (scope === "DRIVER") return;
  const message = event.message.trim().toUpperCase();
  const category = event.category.trim().toUpperCase().replace(/[ _]/g, "");
  const flag = event.flag?.trim().toUpperCase();
  if (flag || category === "FLAG") {
    // Some Flag records only carry a description, e.g. "SECTOR 4 - DOUBLE YELLOW".
    // An explicit driver flag always takes precedence over words in the description.
    const cue = flag ?? "";
    if (cue === "CHEQUERED" || (!cue && /\bCHEQUERED\b/.test(message))) return "chequered";
    if (cue === "RED" || (!cue && /\bRED FLAG\b/.test(message))) return "red";
    if (cue === "DOUBLE YELLOW" || (!cue && /\bDOUBLE YELLOW\b/.test(message))) return "doubleYellow";
    if (cue === "YELLOW" || (!cue && /\bYELLOW\b/.test(message))) return "yellow";
    if (cue === "CLEAR" || cue === "GREEN" || (!cue && /\b(CLEAR|GREEN)\b/.test(message))) return "green";
    return;
  }
  if (/PENALTY|NOTED|INVESTIGATION|INCIDENT|INFRINGE|DELETED|REPRIMAND|STEWARDS/.test(message)) return;
  if (/^RED FLAG\b/.test(message)) return "red";
  if (/^CHEQUERED\b/.test(message)) return "chequered";
  if (message === "TRACK CLEAR") return "green";
  const safety = category === "SAFETYCAR" ? /\b(VIRTUAL SAFETY CAR|VSC|SAFETY CAR)\b/ : /^(VIRTUAL SAFETY CAR|VSC|SAFETY CAR)\b/;
  const order = safety.exec(message);
  if (order) {
    if (/\b(ENDED|CLEAR)\b/.test(message)) return "green";
    if (/\b(DEPLOYED|ENDING|IN THIS LAP|PIT LANE)\b/.test(message)) {
      return order[1].startsWith("V") ? "virtualSafetyCar" : "safetyCar";
    }
  }
}

function historyFor(events: readonly RaceControlEvent[]): FlagHistory {
  const cached = flagHistory.get(events);
  if (cached && cached.length === events.length) return cached;
  let track: TrackFlag = "green";
  let hasFlagFeed = false;
  const sectors = new Map<number, TrackFlag>();
  const snapshots = events.map((event) => {
    const order = flagOrder(event);
    if (order !== undefined) hasFlagFeed = true;
    const scope = event.scope?.trim().toUpperCase();
    if (event.sector != null && (!scope || scope === "SECTOR")) {
      if (order === "yellow" || order === "doubleYellow") sectors.set(event.sector, order);
      else if (order === "green") sectors.delete(event.sector);
    } else if (order === "yellow" || order === "doubleYellow") {
      if (track === "green" || track === "yellow" || track === "doubleYellow") track = order;
    } else if (order) {
      track = order;
      if (order === "green" || order === "red" || order === "chequered") sectors.clear();
    }
    let flag = track;
    if (sectors.size && (flag === "green" || flag === "yellow")) {
      flag = [...sectors.values()].includes("doubleYellow") ? "doubleYellow" : "yellow";
    }
    return { flag, sectors: [...sectors.keys()].sort((a, b) => a - b) };
  });
  const history = { length: events.length, snapshots, hasFlagFeed };
  flagHistory.set(events, history);
  return history;
}

/** True only when raceControl contains at least one recognized track/sector flag order. */
export function hasFlagCoverage(events: readonly RaceControlEvent[]): boolean {
  if (!events.length) return false;
  return historyFor(events).hasFlagFeed;
}

/** Seeking only indexes snapshots. History never depends on the order of playback. */
export function trackStatusAt(extras: RaceExtras | undefined, time: number, windowSeconds = 25) {
  const events = extras?.raceControl ?? emptyExtras.raceControl;
  const history = historyFor(events);
  const i = eventCount(events, time) - 1;
  const current = i < 0 ? initialFlag : history.snapshots[i];
  const latest = events[i];
  return {
    ...current,
    hasFlagFeed: history.hasFlagFeed,
    latest: latest && time - latest.time <= windowSeconds ? latest : undefined,
  };
}

/** Use explicit, elapsed FIA decisions only. A stopped car, incomplete track, or
 * last known lap cannot establish retirement. Browser replay and delayed live
 * playback both provide the number of visible race-control records. */
export function retirementsAt(
  extras: RaceExtras | undefined, drivers: Replay["drivers"], through: number, finished: boolean,
) {
  const statuses = new Map<string, DriverClassification["status"]>();
  if (!extras) return statuses;
  const byNumber = new Map(drivers.map(d => [d.number, d.id]));
  for (let i = 0; i < Math.min(through, extras.raceControl.length); i++) {
    const event = extras.raceControl[i];
    if (!Number.isFinite(event.time)) continue;
    const text = event.message.trim().toUpperCase().replace(/\s+/g, " ");
    // Restrict the grammar to single-driver announcements. In particular,
    // ignore investigations, incidents and conditional penalties.
    const match = /^(?:FIA STEWARDS\s*[-:]\s*)?(?:CAR #?(\d{1,3})(?: \(([A-Z0-9_]+)\))?\s*(?:[-:]\s*)?)?(?:(?:HAS BEEN|HAS|IS) )?(RETIRED|DID NOT FINISH|DNF|DID NOT START|WILL NOT START|DNS|DISQUALIFIED|DSQ|REINSTATED)(?: FROM (?:THE )?RACE| THE RACE)?[.]?$/.exec(text);
    if (!match) continue;
    const [, number, code, decision] = match;
    if (!number && event.driverNumber == null) continue;
    if (number && event.driverNumber != null && event.driverNumber !== Number(number)) continue;
    const id = byNumber.get(Number(number ?? event.driverNumber));
    if (!id || (code && code !== id)) continue;
    if (decision === "REINSTATED") statuses.delete(id);
    else if (decision === "DISQUALIFIED" || decision === "DSQ") statuses.set(id, "dsq");
    else if (decision === "DNS" || decision.endsWith("START")) statuses.set(id, "dns");
    else statuses.set(id, "dnf");
  }
  // The official classification supersedes earlier announcements on the
  // final frame of a complete historical race, including corrected finishes.
  if (finished) {
    for (const row of extras.classifications) {
      if (isValidClassification(row)) statuses.set(row.driverID, row.status);
    }
  }
  return statuses;
}
