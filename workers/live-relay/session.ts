import type { Circuit, Driver, Track } from "@stint/replay-core/types";
import { toLocal, sampleRoad } from "@stint/replay-core/road";
import { teleport, type Fix } from "@stint/replay-core/live/timeline";
import type { Strategy } from "@stint/replay-core/live/strategy";
import { calibrate, outline } from "../lib/sync/align";
import { channels, compounds, extras, pitWindows, type Feeds } from "../lib/sync/builder";
import { decode, driverInfo, matches, type Endpoint, type Row } from "../lib/sync/schema";
import { Denied } from "./mqtt";

export class NoRace extends Error {}
export async function bootstrap(token: string, circuit: Circuit, track: Track) {
  const query = async (endpoint: Endpoint, params: Record<string, string>) => {
    const response = await fetch("https://api.openf1.org/v1/" + endpoint + "?" + new URLSearchParams(params), {
      headers: { Authorization: "Bearer " + token },
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    });
    if ([401, 403].includes(response.status)) throw new Denied();
    if (response.status === 404) return [];
    if (!response.ok) throw Error("OpenF1 timing unavailable.");
    return decode(endpoint, await response.json());
  };
  const now = Date.now() / 1000;
  const session = (await query("sessions", { session_key: "latest" })).find(
    (s) => s.dateStart <= now && s.dateEnd + 3600 >= now && matches(s, circuit, s.year),
  );
  if (!session) throw new NoRace();
  const querySession = { session_key: String(session.sessionKey) };
  const drivers = (await query("drivers", querySession)).map(driverInfo);
  if (!drivers.length || drivers.length > 24) throw new NoRace();
  // Qualifying supplies a complete, aligned lap even on the formation lap.
  const previous = (await query("sessions", { meeting_key: String(session.meetingKey) }))
    .filter((s) => s.dateEnd < session.dateStart && !s.isCancelled)
    .sort((a, b) => b.dateStart - a.dateStart);
  for (const practice of [previous[0], session].filter(Boolean)) {
    const session_key = String(practice.sessionKey);
    const laps = await query("laps", { session_key });
    const candidates = laps
      .filter((l) => l.lapDuration && l.dateStart && l.lapNumber > 1 && !l.isPitOutLap)
      .sort((a, b) => a.lapDuration! - b.lapDuration!)
      .slice(0, 3);
    for (const lap of candidates) {
      const locations = await query("location", {
        session_key,
        driver_number: String(lap.driverNumber),
        "date>": new Date(lap.dateStart * 1000).toISOString(),
        "date<": new Date((lap.dateStart + lap.lapDuration!) * 1000).toISOString(),
      });
      const transform = calibrate(locations, [lap], outline(track));
      if (transform) {
        const result = new Session(session, drivers, track, transform);
        // A viewer connecting mid-race must see the current order and flag
        // even if nobody changes places after the connection opens.
        for (const endpoint of [
          "position", "laps", "starting_grid", "stints", "pit", "race_control", "weather", "team_radio", "overtakes", "session_result",
        ] as const) {
          try {
            for (const row of await query(endpoint, querySession)) result.ingestRow(endpoint, row);
          } catch (error) {
            if (error instanceof Denied) throw error;
            // A missing optional endpoint must not stall the position feed.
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
  private events: Feeds = {};
  private strategies = new Map<number, Strategy>();
  private lastFixTime = 0;
  private sequence = Date.now() * 1000;
  constructor(
    readonly race: Row,
    readonly drivers: Driver[],
    readonly track: Track,
    private transform: NonNullable<ReturnType<typeof calibrate>>,
  ) {}
  get metadata() {
    return JSON.stringify({
      drivers: this.drivers,
      acknowledgements: true,
      startDate: new Date(this.race.dateStart * 1000).toISOString(),
      session: this.race.sessionKey,
    });
  }
  get eventFrame() {
    return JSON.stringify({
      extras: extras(this.events, this.drivers, this.race.dateStart, this.race.dateStart + 86400),
      strategies: [...this.strategies.values()],
    });
  }
  ingest(endpoint: Endpoint, input: unknown): Fix | string | undefined {
    const row = decode(endpoint, [input])[0];
    if (!row) return;
    const delta = this.ingestRow(endpoint, row);
    if (delta === "strategy") return JSON.stringify({ strategies: [this.strategies.get(row.driverNumber)] });
    if (delta !== "event") return delta;
    // A complete snapshot is sent once on join. Stream only the new entry,
    // preserving stable IDs in the off-line format for the inspector.
    const event = extras({ [endpoint]: [row] }, this.drivers, this.race.dateStart, this.race.dateStart + 86400);
    for (const clip of [...event.raceControl, ...event.teamRadio, ...event.overtakes]) {
      clip.id = clip.id.replace("-0", "-" + (this.events[endpoint]!.length - 1));
    }
    return JSON.stringify({ delta: event });
  }
  private updateStrategy(driver: Driver, endpoint: Endpoint, row: Row, streams: Feeds) {
    const n = driver.number;
    let strategy = this.strategies.get(n);
    if (!strategy) {
      strategy = { driverID: driver.id, pitStops: [], stints: [], results: [] };
      this.strategies.set(n, strategy);
    }
    const start = this.race.dateStart;
    if (endpoint === "starting_grid") {
      if (Number.isInteger(row.position) && row.position! >= 1 && row.position! <= 24)
        strategy.gridPosition = row.position;
    } else if (endpoint === "stints") {
      const compound = compounds[row.compound?.toUpperCase() ?? ""];
      const lap = row.lapStart;
      if (!compound || !lap || !Number.isInteger(lap) || lap < 1) return;
      const age = row.tyreAgeAtStart ?? 0;
      strategy.stints = strategy.stints.filter((s) => s.startLap !== lap);
      strategy.stints.push({ startLap: lap, compound, age: Number.isInteger(age) && age > 0 ? age : 0 });
      strategy.stints.sort((a, b) => a.startLap - b.startLap);
    } else if (endpoint === "pit") {
      streams.pit = (streams.pit ?? []).filter((r) => r.date !== row.date);
      streams.pit.push(row);
      streams.pit.sort((a, b) => a.date - b.date);
      strategy.pitStops = pitWindows(streams.pit, start, start + 86400);
    } else {
      // session_result has no timestamp on some feeds. Anchor those
      // publications to the latest received pose, never to session start.
      const time = row.date != null
        ? row.date - start
        : this.lastFixTime > 0
          // Player's live edge is the last seekable microsecond before duration.
          ? Math.max(0, this.lastFixTime - 0.000001)
          : Date.now() / 1000 - start;
      if (time < 0 || time > 86400) return;
      const result = extras({ session_result: [row] }, this.drivers, start, start + 86400).classifications[0];
      if (!result || (result.status === "finished" && result.finishPosition == null)) return;
      strategy.results = strategy.results.filter((r) => r.time !== time);
      strategy.results.push({ ...result, time });
      strategy.results.sort((a, b) => a.time - b.time);
    }
  }

  ingestRow(endpoint: Endpoint, row: Row): Fix | "event" | "strategy" | undefined {
    if (row.sessionKey !== this.race.sessionKey) return;
    const n = row.driverNumber;
    if (["race_control", "weather", "overtakes", "team_radio", "laps"].includes(endpoint)) {
      if (endpoint === "laps") {
        if (!this.drivers.some((d) => d.number === n)) return;
        let streams = this.latest.get(n);
        if (!streams) this.latest.set(n, (streams = {}));
        const lap = (streams.laps ??= []);
        const date = row.dateStart ?? (row.lapNumber === 1 ? this.race.dateStart : undefined);
        if (date != null) {
          streams.laps = lap.filter((r) => r.lapNumber !== row.lapNumber);
          streams.laps.push({ ...row, date });
          streams.laps.sort((a, b) => a.date - b.date);
        }
        if (!row.lapDuration) return;
        this.events.laps = this.events.laps?.filter((l) => l.driverNumber !== n || l.lapNumber !== row.lapNumber);
      }
      (this.events[endpoint] ??= []).push(row);
      return "event";
    }
    const driver = this.drivers.find((d) => d.number === n);
    if (!driver) return;
    let streams = this.latest.get(n);
    if (!streams) this.latest.set(n, (streams = {}));
    if (["starting_grid", "stints", "pit", "session_result"].includes(endpoint)) {
      this.updateStrategy(driver, endpoint, row, streams);
      return "strategy";
    }
    if (endpoint !== "location") {
      const list = (streams[endpoint] ??= []);
      const index = list.findLastIndex((r) => r.date <= row.date);
      list.splice(index + 1, 0, row);
      if (list.length > 64) list.shift();
      return;
    }
    const time = row.date - this.race.dateStart,
      prev = this.prior.get(n);
    if (time < 0 || time > 86400 || (prev && time <= prev.time)) return;
    const point = this.transform.point(row),
      [x, z] = toLocal(this.track, point.longitude, point.latitude);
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
      position = last(streams.position)?.position;
    const fix: Fix = {
      seq: ++this.sequence,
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
      ...channels(last(streams.car_data, 2)),
    };
    if (prev && teleport(prev, fix)) return;
    this.prior.set(n, fix);
    this.lastFixTime = Math.max(this.lastFixTime, time);
    return fix;
  }
}
