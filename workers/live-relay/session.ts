import type { Circuit, Driver, Track } from "@stint/replay-core/types";
import type {
  OfficialLapRecord,
  OvertakeEvent,
  RaceControlEvent,
  RaceExtras,
  TeamRadioClip,
  WeatherSample,
} from "@stint/replay-core/events";
import { toLocal, sampleRoad } from "@stint/replay-core/road";
import { isValidFix, MAX_GRID_POSITION, teleport, type Fix } from "@stint/replay-core/live/timeline";
import type { Strategy } from "@stint/replay-core/live/strategy";
import { calibrate, isCalibrationLap, outline } from "../lib/sync/align";
import { channels, compounds, extras, pitWindows, type Feeds } from "../lib/sync/builder";
import { bounded } from "../lib/sync/limits";
import { decode, driverInfo, matches, rowLimits, type Endpoint, type Row } from "../lib/sync/schema";
import { Denied } from "./mqtt";

export const LIVE_REST_LIMIT = 32_000_000;
export const MAX_EVENT_TEXT = 160;
export const MAX_EVENT_MESSAGE = 8192;
export const MAX_RACE_CONTROL = 4_000;
export const MAX_WEATHER = 4_000;
export const MAX_TEAM_RADIO = 1_000;
export const MAX_OVERTAKES = 4_000;
export const MAX_LAP_TELEMETRY = 8_000;
export const MAX_CLASSIFICATIONS = 64;
const MAX_CALIBRATION_PER_SESSION = 12;
const MAX_CALIBRATION_TOTAL = 20;
const MAX_CALIBRATION_MS = 25_000;
const US = 1_000_000;
const EVENT_ID_ENDPOINTS = new Set<Endpoint>(["race_control", "team_radio", "overtakes"]);

const toMicros = (seconds: number) => Math.round(seconds * US);
const fromMicros = (us: number) => us / US;
const quantizeSeconds = (seconds: number) => fromMicros(toMicros(seconds));

class ScopeError extends Error {}

class EventIdentity {
  private byExternal = new Map<string, string>();
  private wireToExternal = new Map<string, string>();
  private byNatural = new Map<string, string>();
  private wireToNatural = new Map<string, string[]>();

  private bindNatural(naturalKey: string, wireId: string) {
    if (this.byNatural.has(naturalKey)) return;
    this.byNatural.set(naturalKey, wireId);
    const list = this.wireToNatural.get(wireId);
    if (list) list.push(naturalKey);
    else this.wireToNatural.set(wireId, [naturalKey]);
  }

  isBound(wireId: string): boolean {
    return this.wireToExternal.has(wireId);
  }

  resolve<T extends { id: string }>(
    prefix: string,
    store: Map<string, T>,
    naturalKey: string,
    externalId?: string,
    findUnboundExisting?: () => string | undefined,
    findAnyExisting?: () => string | undefined,
  ): string {
    const naturalId = stableWireId(prefix, naturalKey);
    if (externalId) {
      const mapped = this.byExternal.get(externalId);
      if (mapped) return mapped;
      const existingId =
        findUnboundExisting?.() ??
        (store.has(naturalId) && !this.wireToExternal.has(naturalId) ? naturalId : undefined);
      const id = existingId ?? stableWireId(prefix, "u:" + externalId);
      this.byExternal.set(externalId, id);
      this.wireToExternal.set(id, externalId);
      this.bindNatural(naturalKey, id);
      return id;
    }
    const existingAny = findAnyExisting?.();
    if (existingAny) return existingAny;
    if (store.has(naturalId)) return naturalId;
    const knownNatural = this.byNatural.get(naturalKey);
    if (knownNatural && store.has(knownNatural)) return knownNatural;
    this.bindNatural(naturalKey, naturalId);
    return naturalId;
  }

  forget(wireId: string) {
    const ext = this.wireToExternal.get(wireId);
    if (ext !== undefined) {
      this.wireToExternal.delete(wireId);
      if (this.byExternal.get(ext) === wireId) this.byExternal.delete(ext);
    }
    const nats = this.wireToNatural.get(wireId);
    if (nats) {
      this.wireToNatural.delete(wireId);
      for (const nat of nats) {
        if (this.byNatural.get(nat) === wireId) this.byNatural.delete(nat);
      }
    }
  }
}

const utf8Decoder = new TextDecoder();

/** Enforce a byte ceiling from declared Content-Length and streaming body before materialization. */
export async function readBoundedBytes(response: Response, limit: number): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const parsed = Number(declared.trim());
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > limit) {
      void response.body?.cancel().catch(() => {});
      throw new RangeError("OpenF1 response exceeds size limit.");
    }
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) throw new RangeError("OpenF1 response exceeds size limit.");
    return bytes;
  }
  const bytes = new Uint8Array(await new Response(bounded(response.body, limit)).arrayBuffer());
  if (bytes.byteLength > limit) throw new RangeError("OpenF1 response exceeds size limit.");
  return bytes;
}

export async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
  const bytes = await readBoundedBytes(response, limit);
  return JSON.parse(utf8Decoder.decode(bytes));
}

function fnv1a64(input: string): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x050c5d1f >>> 0;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function stableWireId(prefix: string, key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9._:-]/g, "_");
  if (safe === key && prefix.length + 1 + safe.length <= 120) return prefix + "-" + safe;
  return prefix + "-" + safe.slice(0, 80) + "-" + fnv1a64(key);
}

function upstreamId(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  for (const field of ["id", "event_id", "message_id", "overtake_id", "radio_id"]) {
    const raw = record[field];
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  }
}

function clampText(value: string, max: number) {
  return value.length <= max ? value : value.slice(0, max);
}

/** Validate and normalize live drivers so every car number and internal ID maps to one entrant. */
export function normalizeDrivers(raw: readonly Driver[]): Driver[] {
  const byNumber = new Map<number, Driver>();
  for (const entry of raw) {
    if (!Number.isSafeInteger(entry.number) || entry.number < 1 || entry.number > 999) {
      throw Error("Invalid live driver number.");
    }
    const baseId = clampText((entry.id || String(entry.number)).trim() || String(entry.number), MAX_EVENT_TEXT);
    const name = clampText((entry.name || "Driver " + entry.number).trim() || "Driver " + entry.number, MAX_EVENT_TEXT);
    const team = clampText((entry.team ?? "").trim(), MAX_EVENT_TEXT);
    const color = /^#[\da-f]{6}$/i.test(entry.color) ? entry.color : "#A7A7A7";
    const normalized: Driver = { id: baseId, number: entry.number, name, team, color };
    const existing = byNumber.get(entry.number);
    if (existing) {
      if (existing.id !== normalized.id || existing.name !== normalized.name) {
        throw Error("Duplicate live driver number.");
      }
      continue;
    }
    byNumber.set(entry.number, normalized);
  }
  const list = [...byNumber.values()];
  if (!list.length || list.length > MAX_GRID_POSITION) throw new NoRace();
  // Detect acronym/ID collisions across distinct car numbers and disambiguate deterministically.
  const counts = new Map<string, number>();
  for (const d of list) counts.set(d.id, (counts.get(d.id) ?? 0) + 1);
  const used = new Set<string>();
  for (const d of list) {
    if ((counts.get(d.id) ?? 0) === 1) used.add(d.id);
  }
  return list.map((d) => {
    if ((counts.get(d.id) ?? 0) === 1) return d;
    let candidate = clampText(`${d.id}-${d.number}`, MAX_EVENT_TEXT);
    if (used.has(candidate)) candidate = `drv-${d.number}`;
    used.add(candidate);
    return { ...d, id: candidate };
  });
}

function orderCalibrationCandidates(laps: Row[]): Row[] {
  const plausible = laps
    .filter((l) => isCalibrationLap(l) && Number.isSafeInteger(l.driverNumber) && l.driverNumber >= 0)
    .sort((a, b) => a.lapDuration! - b.lapDuration! || a.lapNumber - b.lapNumber || a.driverNumber - b.driverNumber);
  // Try the fastest plausible lap of each distinct driver first so a single
  // car with broken GPS cannot exhaust the request budget before other cars.
  const firstByDriver: Row[] = [];
  const rest: Row[] = [];
  const seen = new Set<number>();
  for (const lap of plausible) {
    if (!seen.has(lap.driverNumber)) {
      seen.add(lap.driverNumber);
      firstByDriver.push(lap);
    } else {
      rest.push(lap);
    }
  }
  return [...firstByDriver, ...rest];
}

function evictOldest<K, V extends { time: number }>(
  map: Map<K, V>,
  prefer?: (value: V) => boolean,
): K | undefined {
  let victim: K | undefined;
  let victimTime = Infinity;
  if (prefer) {
    for (const [key, value] of map) {
      if (prefer(value) && value.time < victimTime) {
        victim = key;
        victimTime = value.time;
      }
    }
  }
  if (victim === undefined) {
    for (const [key, value] of map) {
      if (value.time < victimTime) {
        victim = key;
        victimTime = value.time;
      }
    }
  }
  if (victim !== undefined) map.delete(victim);
  return victim;
}

const isFloat32 = (value: number) => Number.isFinite(value) && Number.isFinite(Math.fround(value));

export interface BootstrapOptions {
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  restLimit?: number;
}

export class NoRace extends Error {}
export async function bootstrap(token: string, circuit: Circuit, track: Track, options: BootstrapOptions = {}) {
  const fetcher = options.fetch ?? fetch;
  const nowMs = options.now ?? Date.now;
  const restLimit = options.restLimit ?? LIVE_REST_LIMIT;
  const externalIds = new WeakMap<Row, string>();
  const query = async (endpoint: Endpoint, params: Record<string, string>, required = false): Promise<Row[]> => {
    const response = await fetcher("https://api.openf1.org/v1/" + endpoint + "?" + new URLSearchParams(params), {
      headers: { Authorization: "Bearer " + token },
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    });
    if ([401, 403].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      throw new Denied();
    }
    if (response.status === 404) {
      let json: unknown;
      try {
        json = await readBoundedJson(response, Math.min(restLimit, 64 * 1024));
      } catch (error) {
        if (error instanceof RangeError) throw error;
        throw Error("OpenF1 timing unavailable.");
      }
      const detail =
        json && typeof json === "object" && !Array.isArray(json)
          ? (json as Record<string, unknown>).detail
          : undefined;
      if (typeof detail === "string" && detail.trim().toLowerCase() === "no results found.") {
        return [];
      }
      throw Error("OpenF1 timing unavailable.");
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw Error("OpenF1 timing unavailable.");
    }
    const raw = await readBoundedJson(response, restLimit);
    if (!Array.isArray(raw)) throw Error("Invalid OpenF1 " + endpoint + " response.");
    if (raw.length > rowLimits[endpoint]) throw RangeError("OpenF1 " + endpoint + " response exceeds row limit.");

    const sessionParam = params.session_key;
    const latestSessionScope = sessionParam === "latest";
    const sessionScope = sessionParam && !latestSessionScope ? sessionParam : undefined;
    const driverScope = params.driver_number;
    if (sessionScope || latestSessionScope || driverScope) {
      for (const item of raw) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new ScopeError("OpenF1 returned data for another session or driver.");
        }
        const record = item as Record<string, unknown>;
        if (
          (sessionScope &&
            (!Number.isSafeInteger(record.session_key) || String(record.session_key) !== sessionScope)) ||
          (latestSessionScope &&
            (!Number.isSafeInteger(record.session_key) || (record.session_key as number) <= 0)) ||
          (driverScope &&
            (!Number.isSafeInteger(record.driver_number) || String(record.driver_number) !== driverScope))
        ) {
          throw new ScopeError("OpenF1 returned data for another session or driver.");
        }
      }
    }

    let rows: Row[];
    if (EVENT_ID_ENDPOINTS.has(endpoint)) {
      rows = [];
      for (const item of raw) {
        const row = decode(endpoint, [item])[0];
        if (!row) continue;
        const id = upstreamId(item);
        if (id !== undefined) externalIds.set(row, id);
        rows.push(row);
      }
      rows.sort((a, b) => a.date - b.date);
    } else {
      rows = decode(endpoint, raw);
    }

    if (sessionScope || latestSessionScope || driverScope) {
      if (
        rows.some(
          (row) =>
            (sessionScope && (!Number.isSafeInteger(row.sessionKey) || String(row.sessionKey) !== sessionScope)) ||
            (latestSessionScope && (!Number.isSafeInteger(row.sessionKey) || row.sessionKey <= 0)) ||
            (driverScope && (!Number.isSafeInteger(row.driverNumber) || String(row.driverNumber) !== driverScope)),
        )
      ) {
        throw new ScopeError("OpenF1 returned data for another session or driver.");
      }
    }

    if (required && raw.length > 0 && rows.length === 0) {
      throw Error("Invalid OpenF1 " + endpoint + " response.");
    }
    return rows;
  };
  const startedAt = nowMs();
  const now = startedAt / 1000;
  const session = (await query("sessions", { session_key: "latest" })).find(
    (s) => s.dateStart <= now && s.dateEnd + 3600 >= now && matches(s, circuit, s.year),
  );
  if (!session) throw new NoRace();
  const querySession = { session_key: String(session.sessionKey) };
  const drivers = normalizeDrivers((await query("drivers", querySession, true)).map(driverInfo));
  // Qualifying supplies a complete, aligned lap even on the formation lap.
  // Skip previous-session lookup when meetingKey is missing or invalid.
  const previous =
    typeof session.meetingKey === "number" && Number.isSafeInteger(session.meetingKey) && session.meetingKey > 0
      ? (await query("sessions", { meeting_key: String(session.meetingKey) }))
          .filter((s) => s.dateEnd < session.dateStart && !s.isCancelled)
          .sort((a, b) => b.dateStart - a.dateStart)
      : [];
  const sessionsToTry = [previous[0], session, ...previous.slice(1, 3)].filter((s): s is Row => Boolean(s));
  const circuitOutline = outline(track);
  let totalAttempts = 0;
  for (const practice of sessionsToTry) {
    if (totalAttempts >= MAX_CALIBRATION_TOTAL || nowMs() - startedAt > MAX_CALIBRATION_MS) break;
    const session_key = String(practice.sessionKey);
    const laps = await query("laps", { session_key });
    const candidates = orderCalibrationCandidates(laps);
    let sessionAttempts = 0;
    for (const lap of candidates) {
      if (
        sessionAttempts >= MAX_CALIBRATION_PER_SESSION ||
        totalAttempts >= MAX_CALIBRATION_TOTAL ||
        nowMs() - startedAt > MAX_CALIBRATION_MS
      ) {
        break;
      }
      sessionAttempts++;
      totalAttempts++;
      let locations: Row[];
      try {
        locations = await query("location", {
          session_key,
          driver_number: String(lap.driverNumber),
          "date>": new Date(lap.dateStart * 1000).toISOString(),
          "date<": new Date((lap.dateStart + lap.lapDuration!) * 1000).toISOString(),
        });
      } catch (error) {
        if (error instanceof Denied || error instanceof ScopeError) throw error;
        continue;
      }
      const transform = calibrate(locations, [lap], circuitOutline);
      if (transform) {
        const result = new Session(session, drivers, track, transform);
        // Primary snapshots (position, laps, race_control) are required so a
        // mid-race viewer never starts with silent wrong order, lap, or flag.
        const positions = await query("position", querySession, true);
        for (const row of positions) result.ingestRow("position", row);
        if (!result.hasPositions()) throw Error("OpenF1 position snapshot unavailable.");
        for (const row of await query("laps", querySession, true)) result.ingestRow("laps", row);
        const raceControl = await query("race_control", querySession, true);
        if (raceControl.length > 0 && raceControl.every((row) => !row.message && !row.flag)) {
          throw Error("Invalid OpenF1 race_control response.");
        }
        for (const row of raceControl) result.ingestRow("race_control", row, externalIds.get(row));
        // Truly optional supplementary endpoints must not stall live timing.
        for (const endpoint of [
          "starting_grid",
          "stints",
          "pit",
          "weather",
          "team_radio",
          "overtakes",
          "session_result",
        ] as const) {
          try {
            for (const row of await query(endpoint, querySession)) {
              result.ingestRow(endpoint, row, externalIds.get(row));
            }
          } catch (error) {
            if (error instanceof Denied || error instanceof ScopeError) throw error;
          }
        }
        return result;
      }
    }
  }
  throw Error("No usable calibration lap.");
}

export class Session {
  private latest = new Map<number, Feeds>();
  private prior = new Map<number, Fix>();
  private driverByNumber = new Map<number, Driver>();
  private raceControl = new Map<string, RaceControlEvent>();
  private raceControlIds = new EventIdentity();
  private weather = new Map<number, WeatherSample>();
  private teamRadio = new Map<string, TeamRadioClip>();
  private teamRadioIds = new EventIdentity();
  private overtakes = new Map<string, OvertakeEvent>();
  private overtakeIds = new EventIdentity();
  private lapTelemetry = new Map<string, OfficialLapRecord>();
  private strategies = new Map<number, Strategy>();
  private lastFixTime = 0;
  private sequence = 0;
  readonly epoch: string;
  constructor(
    readonly race: Row,
    readonly drivers: Driver[],
    readonly track: Track,
    private transform: NonNullable<ReturnType<typeof calibrate>>,
    epoch = crypto.randomUUID(),
  ) {
    if (!drivers.length || drivers.length > MAX_GRID_POSITION) throw Error("Invalid live driver list.");
    const seenIds = new Set<string>();
    for (const driver of drivers) {
      if (!Number.isSafeInteger(driver.number) || driver.number < 1 || driver.number > 999) {
        throw Error("Invalid live driver number.");
      }
      if (
        !driver.id ||
        driver.id.length > MAX_EVENT_TEXT ||
        driver.name.length > MAX_EVENT_TEXT ||
        !/^#[\da-f]{6}$/i.test(driver.color)
      ) {
        throw Error("Invalid live driver metadata.");
      }
      if (this.driverByNumber.has(driver.number) || seenIds.has(driver.id)) {
        throw Error("Duplicate live driver number or ID.");
      }
      this.driverByNumber.set(driver.number, driver);
      seenIds.add(driver.id);
    }
    this.epoch = epoch;
  }
  hasPositions() {
    for (const streams of this.latest.values()) {
      if (streams.position?.length) return true;
    }
    return false;
  }
  /** Keep sequence IDs strictly above a hub high-water mark within/across epochs. */
  raiseSequenceFloor(floor: number) {
    if (Number.isSafeInteger(floor) && floor > this.sequence) this.sequence = floor;
  }
  get metadata() {
    return JSON.stringify({
      drivers: this.drivers,
      acknowledgements: true,
      startDate: new Date(this.race.dateStart * 1000).toISOString(),
      session: this.race.sessionKey,
      epoch: this.epoch,
    });
  }
  get eventFrame() {
    const byTime = <T extends { time: number }>(map: Map<unknown, T>) =>
      [...map.values()].sort((a, b) => a.time - b.time);
    return JSON.stringify({
      extras: {
        raceControl: byTime(this.raceControl),
        weather: byTime(this.weather),
        teamRadio: byTime(this.teamRadio),
        overtakes: byTime(this.overtakes),
        lapTelemetry: byTime(this.lapTelemetry),
        classifications: [],
      },
      strategies: [...this.strategies.values()],
    });
  }
  ingest(endpoint: Endpoint, input: unknown): Fix | string | undefined {
    const row = decode(endpoint, [input])[0];
    if (!row) return;
    const delta = this.ingestRow(endpoint, row, upstreamId(input));
    if (delta === "strategy") return JSON.stringify({ strategies: [this.strategies.get(row.driverNumber)] });
    if (delta && "raceControl" in delta) return JSON.stringify({ delta });
    return delta;
  }
  private updateStrategy(driver: Driver, endpoint: Endpoint, row: Row, streams: Feeds): boolean {
    const n = driver.number;
    const existing = this.strategies.get(n);
    const ensure = () => {
      let s = this.strategies.get(n);
      if (!s) {
        s = { driverID: driver.id, pitStops: [], stints: [], results: [] };
        this.strategies.set(n, s);
      }
      return s;
    };
    const start = this.race.dateStart;
    if (endpoint === "starting_grid") {
      if (!Number.isInteger(row.position) || row.position! < 1 || row.position! > MAX_GRID_POSITION) return false;
      ensure().gridPosition = row.position;
      return true;
    } else if (endpoint === "stints") {
      const compound = compounds[row.compound?.toUpperCase() ?? ""];
      const lap = row.lapStart;
      if (!compound || !lap || !Number.isInteger(lap) || lap < 1 || lap > 9999) return false;
      const age = row.tyreAgeAtStart ?? 0;
      const strategy = ensure();
      strategy.stints = strategy.stints.filter((s) => s.startLap !== lap);
      strategy.stints.push({ startLap: lap, compound, age: Number.isInteger(age) && age > 0 ? age : 0 });
      strategy.stints.sort((a, b) => a.startLap - b.startLap);
      if (strategy.stints.length > MAX_CLASSIFICATIONS) strategy.stints.shift();
      return true;
    } else if (endpoint === "pit") {
      const next = (streams.pit ?? []).filter((r) => r.date !== row.date);
      next.push(row);
      next.sort((a, b) => a.date - b.date);
      if (next.length > 128) next.shift();
      streams.pit = next;
      ensure().pitStops = pitWindows(streams.pit, start, start + 86400);
      return true;
    } else {
      // Clamp results at or beyond the live edge to the last seekable pose and
      // quantize to ReplayClock's microsecond grid so dated winning
      // classifications never remain unreachable due to float64 residuals.
      const lastFixUs = this.lastFixTime > 0 ? toMicros(this.lastFixTime) : undefined;
      const edgeUs = lastFixUs !== undefined ? Math.max(0, lastFixUs - 1) : undefined;
      const rawTime =
        row.date != null ? row.date - start : edgeUs !== undefined ? fromMicros(edgeUs) : Date.now() / 1000 - start;
      if (!Number.isFinite(rawTime) || rawTime < 0 || rawTime > 86400) return false;
      const rawUs = toMicros(rawTime);
      if (!Number.isSafeInteger(rawUs) || rawUs < 0 || rawUs > 86400 * US) return false;
      const time = fromMicros(lastFixUs !== undefined && rawUs >= lastFixUs ? edgeUs! : rawUs);
      const clean: Row = {
        ...row,
        position: Number.isInteger(row.position) ? row.position : undefined,
        numberOfLaps: Number.isSafeInteger(row.numberOfLaps) ? row.numberOfLaps : undefined,
      };
      let result: RaceExtras["classifications"][number] | undefined;
      try {
        result = extras({ session_result: [clean] }, this.drivers, start, start + 86400).classifications[0];
      } catch {
        return false;
      }
      if (
        !result ||
        (result.status === "finished" &&
          (!Number.isInteger(result.finishPosition) ||
            result.finishPosition! < 1 ||
            result.finishPosition! > MAX_GRID_POSITION))
      ) {
        return false;
      }
      const strategy = existing ?? ensure();
      strategy.results = strategy.results.filter((r) => r.time !== time);
      strategy.results.push({ ...result, time });
      strategy.results.sort((a, b) => a.time - b.time);
      if (strategy.results.length > MAX_CLASSIFICATIONS) strategy.results.shift();
      return true;
    }
  }

  private ingestEvent(endpoint: Endpoint, row: Row, externalId?: string): RaceExtras | undefined {
    const start = this.race.dateStart;
    const end = start + 86400;
    const empty = (): RaceExtras => ({
      raceControl: [],
      weather: [],
      teamRadio: [],
      overtakes: [],
      lapTelemetry: [],
      classifications: [],
    });

    if (endpoint === "race_control") {
      if (!row.message && !row.flag) return;
      if (row.message !== undefined && row.message.length > MAX_EVENT_MESSAGE) return;
      if (row.category !== undefined && row.category.length > MAX_EVENT_TEXT) return;
      if (row.flag !== undefined && row.flag.length > MAX_EVENT_TEXT) return;
      if (row.scope !== undefined && row.scope.length > MAX_EVENT_TEXT) return;
      const clean = {
        ...row,
        sector: Number.isSafeInteger(row.sector) ? row.sector : undefined,
        driverNumber: Number.isSafeInteger(row.driverNumber) ? row.driverNumber : undefined,
        lapNumber: Number.isSafeInteger(row.lapNumber) ? row.lapNumber : undefined,
      } as Row;
      let entry: RaceControlEvent | undefined;
      try {
        entry = extras({ race_control: [clean] }, this.drivers, start, end).raceControl[0];
      } catch {
        return;
      }
      if (!entry) return;
      const naturalKey = `${Math.round(row.date * 1e6)}:${entry.category.trim().toUpperCase()}:${(entry.scope ?? "").trim().toUpperCase()}:${entry.sector ?? ""}:${entry.driverNumber ?? ""}:${entry.lapNumber ?? ""}`;
      const id = this.raceControlIds.resolve("rc", this.raceControl, naturalKey, externalId);
      entry = { ...entry, id };
      if (!this.raceControl.has(id) && this.raceControl.size >= MAX_RACE_CONTROL) {
        const victim = evictOldest(this.raceControl, (e) => !e.flag && e.category.toUpperCase() !== "SAFETYCAR");
        if (victim !== undefined) this.raceControlIds.forget(victim);
      }
      this.raceControl.set(id, entry);
      return { ...empty(), raceControl: [entry] };
    }

    if (endpoint === "weather") {
      let entry: WeatherSample | undefined;
      try {
        entry = extras({ weather: [row] }, this.drivers, start, end).weather[0];
      } catch {
        return;
      }
      if (!entry) return;
      if (!this.weather.has(entry.time) && this.weather.size >= MAX_WEATHER) {
        evictOldest(this.weather);
      }
      this.weather.set(entry.time, entry);
      return { ...empty(), weather: [entry] };
    }

    if (endpoint === "team_radio") {
      if (!Number.isSafeInteger(row.driverNumber) || row.driverNumber < 0) return;
      if (row.recordingUrl !== undefined && row.recordingUrl.length > 4096) return;
      let entry: TeamRadioClip | undefined;
      try {
        entry = extras({ team_radio: [row] }, this.drivers, start, end).teamRadio[0];
      } catch {
        return;
      }
      if (!entry) return;
      const naturalKey = `${Math.round(row.date * 1e6)}:${row.driverNumber}`;
      const matchRadio = (requireUnbound: boolean) => {
        if (!entry!.remoteURL) return undefined;
        for (const existing of this.teamRadio.values()) {
          if (
            existing.driverNumber === entry!.driverNumber &&
            existing.remoteURL === entry!.remoteURL &&
            (!requireUnbound || !this.teamRadioIds.isBound(existing.id))
          ) {
            return existing.id;
          }
        }
        return undefined;
      };
      const id = this.teamRadioIds.resolve(
        "radio",
        this.teamRadio,
        naturalKey,
        externalId,
        () => matchRadio(true),
        () => matchRadio(false),
      );
      entry = { ...entry, id };
      if (!this.teamRadio.has(id) && this.teamRadio.size >= MAX_TEAM_RADIO) {
        const victim = evictOldest(this.teamRadio);
        if (victim !== undefined) this.teamRadioIds.forget(victim);
      }
      this.teamRadio.set(id, entry);
      return { ...empty(), teamRadio: [entry] };
    }

    if (endpoint === "overtakes") {
      if (
        !Number.isSafeInteger(row.overtakingDriverNumber) ||
        !Number.isSafeInteger(row.overtakenDriverNumber) ||
        !Number.isInteger(row.position) ||
        row.position! < 1 ||
        row.position! > MAX_GRID_POSITION
      ) {
        return;
      }
      let entry: OvertakeEvent | undefined;
      try {
        entry = extras({ overtakes: [row] }, this.drivers, start, end).overtakes[0];
      } catch {
        return;
      }
      if (!entry) return;
      const naturalKey = `${Math.round(row.date * 1e6)}:${row.overtakingDriverNumber}:${row.overtakenDriverNumber}`;
      const id = this.overtakeIds.resolve("ot", this.overtakes, naturalKey, externalId);
      entry = { ...entry, id };
      if (!this.overtakes.has(id) && this.overtakes.size >= MAX_OVERTAKES) {
        const victim = evictOldest(this.overtakes);
        if (victim !== undefined) this.overtakeIds.forget(victim);
      }
      this.overtakes.set(id, entry);
      return { ...empty(), overtakes: [entry] };
    }

    if (endpoint === "laps") {
      const n = row.driverNumber;
      if (!this.driverByNumber.has(n)) return;
      let streams = this.latest.get(n);
      if (!streams) this.latest.set(n, (streams = {}));
      const lap = (streams.laps ??= []);
      const date = row.dateStart ?? (row.lapNumber === 1 ? this.race.dateStart : undefined);
      if (date != null && Number.isFinite(date)) {
        streams.laps = lap.filter((r) => r.lapNumber !== row.lapNumber);
        streams.laps.push({ ...row, date });
        streams.laps.sort((a, b) => a.date - b.date);
        if (streams.laps.length > 256) streams.laps.shift();
      }
      if (!row.lapDuration) return;
      let entry: OfficialLapRecord | undefined;
      try {
        entry = extras({ laps: [row] }, this.drivers, start, end).lapTelemetry[0];
      } catch {
        return;
      }
      if (!entry) return;
      const key = `${entry.driverID}/${entry.lapNumber}`;
      if (!this.lapTelemetry.has(key) && this.lapTelemetry.size >= MAX_LAP_TELEMETRY) {
        evictOldest(this.lapTelemetry);
      }
      this.lapTelemetry.set(key, entry);
      return { ...empty(), lapTelemetry: [entry] };
    }
  }

  ingestRow(endpoint: Endpoint, row: Row, externalId?: string): Fix | RaceExtras | "strategy" | undefined {
    if (row.sessionKey !== this.race.sessionKey) return;
    if (["race_control", "weather", "overtakes", "team_radio", "laps"].includes(endpoint)) {
      return this.ingestEvent(endpoint, row, externalId);
    }
    const n = row.driverNumber;
    const driver = this.driverByNumber.get(n);
    if (!driver) return;
    let streams = this.latest.get(n);
    if (!streams) this.latest.set(n, (streams = {}));
    if (["starting_grid", "stints", "pit", "session_result"].includes(endpoint)) {
      return this.updateStrategy(driver, endpoint, row, streams) ? "strategy" : undefined;
    }
    if (endpoint === "position") {
      if (!Number.isInteger(row.position) || row.position! < 1 || row.position! > MAX_GRID_POSITION) return;
      const list = (streams.position ??= []);
      const index = list.findLastIndex((r) => r.date <= row.date);
      list.splice(index + 1, 0, row);
      if (list.length > 64) list.shift();
      return;
    }
    if (endpoint !== "location") {
      const list = (streams[endpoint] ??= []);
      const index = list.findLastIndex((r) => r.date <= row.date);
      list.splice(index + 1, 0, row);
      if (list.length > 64) list.shift();
      return;
    }
    const rawTime = row.date - this.race.dateStart,
      prev = this.prior.get(n);
    if (!Number.isFinite(rawTime) || rawTime < 0 || rawTime > 86400) return;
    const time = quantizeSeconds(rawTime);
    if (prev && time <= prev.time) return;
    const point = this.transform.point(row),
      [x, z] = toLocal(this.track, point.longitude, point.latitude);
    if (!isFloat32(x) || !isFloat32(z)) return;
    let nearest = this.track.points[0],
      best = Infinity;
    for (const p of this.track.points) {
      const delta = (p.x - x) ** 2 + (p.z - z) ** 2;
      if (delta < best) {
        best = delta;
        nearest = p;
      }
    }
    const road = sampleRoad(this.track, nearest.s),
      movement = prev ? Math.hypot(x - prev.x, z - prev.z) : 0;
    const last = (list: Row[] | undefined, age = Infinity) =>
      list?.findLast((r) => r.date <= row.date && row.date - r.date <= age);
    const intervals = last(streams.intervals, 10),
      rawPosition = last(streams.position)?.position,
      position =
        Number.isInteger(rawPosition) && rawPosition! >= 1 && rawPosition! <= MAX_GRID_POSITION
          ? rawPosition
          : undefined;
    const car = channels(last(streams.car_data, 2));
    const fix: Fix = {
      seq: this.sequence + 1,
      number: n,
      x,
      y: nearest.y,
      z,
      time,
      s: nearest.s,
      yaw:
        prev && movement > 0.5 ? Math.atan2(x - prev.x, prev.z - z) : (prev?.yaw ?? (road.heading * Math.PI) / 180),
      distance: (prev?.distance ?? 0) + movement,
      lap: last(streams.laps)?.lapNumber ?? 1,
      position,
      gap: position === 1 ? 0 : intervals?.gapToLeader,
      interval: position === 1 ? undefined : intervals?.interval,
      speedKPH: car.speedKPH,
      throttle: car.throttle,
      brake: car.brake,
      drs: car.drs,
      gear: Number.isInteger(car.gear) ? car.gear : undefined,
      rpm: Number.isInteger(car.rpm) ? car.rpm : undefined,
    };
    if (!isValidFix(fix) || (prev && teleport(prev, fix))) return;
    this.sequence = fix.seq;
    this.prior.set(n, fix);
    this.lastFixTime = Math.max(this.lastFixTime, time);
    return fix;
  }
}
