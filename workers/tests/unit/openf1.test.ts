import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { circuits } from "@stint/replay-core/catalog";
import { GET } from "../../app/api/openf1/route";
import { OpenF1Client, busyError, embargoError } from "../../lib/sync/client";
import { aliases, decode, driverInfo, matches, type Row } from "../../lib/sync/schema";
import { calibrate, coverage, fit, metersPerDegree, type Geo } from "../../lib/sync/align";
import { extras, filename, radioSamples, recording } from "../../lib/sync/builder";
import { audioLimit, audioURL, bounded, jsonLimit } from "../../lib/sync/limits";
import { downloadRace } from "../../lib/sync/download";
import { buildCatalog } from "../../../tools/web-export/catalog";

const readJSON = (file: string) =>
  JSON.parse(readFileSync(new URL("../../../apple/" + file, import.meta.url), "utf-8"));
const lap = decode("location", readJSON("StintTests/Fixtures/openf1-monaco-lap.json"));
const circuit = (id: string): Geo[] =>
  readJSON("Stint/Resources/" + id + ".geojson").features[0].geometry.coordinates.map(
    ([longitude, latitude]: number[]) => ({ longitude, latitude }),
  );
const monaco = circuits.find((c) => c.id === "monaco")!;
const date = "2026-06-07T13:04:37.999000+00:00";
const session = {
  session_key: 11299,
  date_start: date,
  date_end: "2026-06-07T15:04:37Z",
  year: 2026,
  circuit_short_name: "Monte Carlo",
  session_name: "Race",
};
const query = { session_key: "11299" };
const asRow = (data: Partial<Row>) => data as Row;
function mockClient(respond: (index: number, url: string) => Response) {
  const times: number[] = [],
    cache = new Map<string, ArrayBuffer>();
  const aborter = new AbortController();
  let now = 0;
  const client = new OpenF1Client(aborter.signal, {
    fetch: async (url, init) => {
      expect(init.credentials).toBe("omit");
      times.push(now);
      return respond(times.length - 1, url);
    },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    read: async (key) => cache.get(key),
    write: async (key, b) => {
      cache.set(key, b);
    },
    remove: async (key) => {
      cache.delete(key);
    },
  });
  return { times, client, cache, aborter };
}
describe("OpenF1 request queue", () => {
  test("serializes requests, applies shared backoff, and avoids caching discovery or empty responses", async () => {
    const { times, client, cache } = mockClient((i) =>
      i === 0
        ? new Response(null, { status: 429, headers: { "Retry-After": "7" } })
        : i === 1
          ? Response.json([session])
          : i === 2
            ? Response.json({ detail: "No results found." }, { status: 404 })
            : Response.json([]),
    );
    const [, empty] = await Promise.all([
      client.get("sessions", { year: "2026" }),
      client.get("location", query),
      client.get("weather", query),
    ]);
    expect(times).toEqual([0, 7000, 9100, 11200]);
    expect(cache.size).toBe(0);
    expect(empty).toEqual([]);
  });
  test("enforces exact busy, timeout, embargo and cancellation behavior", async () => {
    const { times, client } = mockClient((i) => {
      if (!i) throw Error("network");
      return new Response(null, { status: 502 });
    });
    await expect(client.get("laps", query)).rejects.toThrow(busyError);
    expect(times).toEqual([0, 5000, 15000, 35000]);
    for (const status of [401, 403]) {
      const c = mockClient(() => new Response(null, { status }));
      await expect(c.client.get("drivers", query)).rejects.toThrow(embargoError);
      expect(c.times.length).toBe(1);
    }
    const c = mockClient(() => {
      c.aborter.abort();
      return Response.json([{ driver_number: 16 }]);
    });
    await expect(c.client.get("drivers", query)).rejects.toThrow();
    expect(c.cache.size).toBe(0);
  });
  test("sorts cache keys, permits invalidation and caps declared and streamed bytes", async () => {
    const { times, client, cache } = mockClient(() => Response.json([{ date, x: 7, y: 9 }]));
    await client.get("location", { ...query, driver_number: "16" });
    await client.get("location", { driver_number: "16", ...query });
    expect(times).toEqual([0]);
    expect([...cache.keys()]).toEqual(["https://api.openf1.org/v1/location?driver_number=16&session_key=11299"]);
    await client.invalidate("location", { ...query, driver_number: "16" });
    expect(cache.size).toBe(0);
    const large = (n: number) =>
      mockClient(() => new Response("x", { headers: { "Content-Length": String(n + 1) } })).client;
    await expect(large(jsonLimit).get("drivers", query)).rejects.toThrow(/size limit/);
    await expect(large(audioLimit).binary("https://livetiming.formula1.com/clip.mp3")).rejects.toThrow(/size limit/);
    await expect(new Response(bounded(new Response("abcd").body!, 3)).arrayBuffer()).rejects.toThrow();
  });
  test("proxy blocks unsafe schemes, hosts, credentials and extra query parameters", async () => {
    for (const url of [
      "file:///radio.mp3",
      "https://evil.org/radio.mp3",
      "https://user@livetiming.formula1.com/a.mp3",
      "https://livetiming.formula1.com:999/a.mp3",
    ]) {
      expect(() => audioURL(url)).toThrow();
      expect(
        (await GET(new Request("https://stint.test/stint/api/openf1?audio=" + encodeURIComponent(url)))).status,
      ).toBe(400);
    }
    expect(
      (await GET(new Request("https://stint.test/stint/api/openf1?endpoint=drivers&authorization=x"))).status,
    ).toBe(400);
    expect(
      (await GET(new Request("https://stint.test/stint/api/openf1", { headers: { origin: "https://evil.test" } })))
        .status,
    ).toBe(403);
  });
});
describe("OpenF1 data and calibration", () => {
  test("matches all aliases and rejects wrong weekends, years and cancelled races", () => {
    const [race] = decode("sessions", [session]);
    expect(matches(race, monaco)).toBe(true);
    expect(matches({ ...race, isCancelled: true }, monaco)).toBe(false);
    expect(matches({ ...race, dateStart: race.dateStart - 86400 * 5 }, monaco)).toBe(false);
    expect(matches({ ...race, year: 2025 }, monaco)).toBe(false);
    expect(Object.keys(aliases)).toHaveLength(13);
    for (const [id, names] of Object.entries(aliases))
      for (const name of names)
        expect(matches({ ...race, circuitShortName: name.normalize("NFD") }, { ...monaco, id })).toBe(true);
  });
  test("handles missing and polymorphic channels", () => {
    expect(driverInfo(decode("drivers", [{ driver_number: 16, team_colour: "blue" }])[0])).toMatchObject({
      id: "16",
      name: "Driver 16",
      color: "#A7A7A7",
    });
    const gaps = decode("intervals", [
      { date, driver_number: 1, gap_to_leader: "+1 LAP" },
      { date: "2026-06-07T13:04:38Z", driver_number: 2, gap_to_leader: 2.5 },
    ]);
    expect(gaps.map((x) => x.gapToLeader)).toEqual(["+1 LAP", 2.5]);
    expect(gaps[1].date - gaps[0].date).toBeCloseTo(0.001, 5);
    const [row] = decode("laps", [
      { driver_number: 1, lap_number: 1, duration_sector_1: "oops", segments_sector_1: [1, null, 2], i1_speed: 320 },
    ]);
    expect(row.durationSector1).toBeUndefined();
    expect(row.segmentsSector1).toEqual([1, 0, 2]);
    expect(row.i1Speed).toBe(320);
    expect(
      decode("weather", [
        { date, rainfall: true },
        { date, rainfall: 0.5 },
      ]).map((x) => x.rainfall),
    ).toEqual([1, 0.5]);
  });
  test("matches native OpenF1MapTransform on archived Monaco session 11299", () => {
    const result = fit(lap, circuit("monaco"));
    // Swift OpenF1MapTransform.fit on apple/StintTests/Fixtures/openf1-monaco-lap.json.
    expect(result.rms).toBeCloseTo(2.4294159056204263, 6);
    for (const [i, latitude, longitude] of [
      [0, 43.735442414878015, 7.421214645444107],
      [100, 43.74029559277668, 7.429458771847371],
      [200, 43.73695112961819, 7.423862552883101],
      [295, 43.73531847863097, 7.421229034686605],
    ]) {
      const p = result.point(lap[i]);
      expect(111320 * Math.hypot(p.latitude - latitude, p.longitude - longitude)).toBeLessThan(0.01);
    }
  });
  test("Monza trimmed ICP removes start/finish bias and rejects teleport laps and long gaps", () => {
    const route = circuit("monza"),
      origin = route[0],
      scale = metersPerDegree(origin.latitude);
    const trace = route
      .slice(0, Math.floor(route.length * 0.96))
      .filter((_, i) => !(i % Math.floor(route.length / 240)))
      .map((p, i) => {
        const x = (p.longitude - origin.longitude) * scale.x,
          y = (p.latitude - origin.latitude) * scale.y,
          c = Math.cos(0.62),
          s = Math.sin(0.62);
        return asRow({ x: 10 * (c * x - s * y) + 4200, y: 10 * (s * x + c * y) - 1800, date: 100 + i * 0.3 });
      });
    expect(fit(trace, route).rms).toBeLessThan(1.5);
    const laps = [asRow({ lapNumber: 2, dateStart: 100, lapDuration: (trace.length - 1) * 0.3 })];
    expect(coverage(trace, laps)).toBe(true);
    expect(coverage([trace[0], trace.at(-1)!], laps)).toBe(false);
    expect(calibrate(trace, laps, route)).toBeDefined();
    trace[65].x += 9000;
    expect(calibrate(trace, laps, route)).toBeUndefined();
  });
  test("samples 40 evenly spaced radio clips and sanitizes driver names", () => {
    const rows = Array.from({ length: 100 }, (_, i) =>
      asRow({ date: i, driverNumber: 16, recordingUrl: "https://livetiming.formula1.com/" + i + ".mp3" }),
    );
    const selected = radioSamples(rows, 0, 100);
    expect(selected.map((x) => x.date)).toEqual(Array.from({ length: 40 }, (_, i) => Math.floor((i * 99) / 39)));
    expect(filename(selected[0], "../evil\\a", 0)).toBe("radio-01-evila.mp3");
  });
  test("fuses channels causally, holds only fresh values and merges all extras", () => {
    const grid = [driverInfo(asRow({ driverNumber: 1 }))];
    const at = (date: number, x: Partial<Row> = {}) => asRow({ date, driverNumber: 1, ...x });
    const input = {
      position: [at(0, { position: 2 })],
      intervals: [at(0, { gapToLeader: 3 })],
      stints: [at(0, { lapStart: 1, compound: "SOFT" })],
      pit: [at(1, { lapNumber: 1, laneDuration: 6, pitDuration: 9 }), at(2, { lapNumber: 1, pitDuration: 4 })],
      laps: [at(0, { lapNumber: 1, lapDuration: 20 })],
      race_control: [at(-35, { flag: "YELLOW" }), at(20, { flag: "CHEQUERED" }), at(47, { message: "Decision" })],
      weather: [at(-60, { airTemperature: 25 }), at(-10, { airTemperature: 21 })],
      team_radio: [at(2)],
      overtakes: [at(3, { position: 1, overtakingDriverNumber: 1, overtakenDriverNumber: 2 })],
      starting_grid: [at(0, { position: 3 })],
      session_result: [at(0, { dnf: true, dns: true, dsq: true })],
    };
    const rec = recording(
      grid[0],
      [at(1, { x: 2, y: 3 }), at(15, { x: 3, y: 4 })],
      [at(0, { speed: 130, drs: 14, brake: 140 })],
      input,
      { rms: 0, point: (p) => ({ latitude: p.y, longitude: p.x }) },
      0,
      20,
    )!;
    expect(rec.samples[0].speedKPH).toBeUndefined();
    expect(rec.samples[1]).toMatchObject({ speedKPH: 130, drs: true, brake: 1, gapToLeader: 3 });
    expect(rec.samples[2].speedKPH).toBeUndefined();
    expect(rec.samples[2].gapToLeader).toBeUndefined();
    expect(rec.pitStops).toHaveLength(1);
    expect(rec.pitStops[0].exitTime).toBe(7);
    expect(rec.stints[0].compound).toBe("S");
    const data = extras(input, grid, 0, 20);
    expect(data.weather).toHaveLength(1);
    expect(data.weather[0]).toMatchObject({ airTemperature: 21, time: 0 });
    expect(data.lapTelemetry[0].time).toBe(20);
    expect(data.classifications[0].status).toBe("dsq");
    expect(data.teamRadio[0].time).toBe(2);
    expect(data.raceControl.map(event => event.time)).toEqual([0, 20, 47]);
    expect(data.overtakes[0].time).toBe(3);
  });
  test("reports unavailable streams, radio and interrupted driver without warning on empty feeds", async () => {
    const first = lap[0].date;
    const trace = lap.map(({ date, x, y }) => ({ date: new Date(date * 1000).toISOString(), x, y }));
    const data: Record<string, unknown[]> = {
      sessions: [session],
      team_radio: [{ driver_number: 16, date, recording_url: "https://livetiming.formula1.com/one.mp3" }],
      drivers: [{ driver_number: 16 }, { driver_number: 4 }],
      laps: [16, 4].flatMap((driver_number) => [
        { driver_number, lap_number: 1, date_start: date },
        { driver_number, lap_number: 2, date_start: date, lap_duration: lap.at(-1)!.date - first },
      ]),
    };
    const client = mockClient((_, url) => {
      const q = new URL(url, "https://stint.test").searchParams,
        key = q.get("endpoint")!;
      if (key === "weather" || q.has("audio")) return new Response("Temporarily unavailable", { status: 503 });
      return Response.json(
        key === "location" ? (q.get("driver_number") === "16" ? trace : [trace[0], trace.at(-1)]) : (data[key] ?? []),
      );
    });
    const track = buildCatalog().tracks.find((t) => t.id === "monaco")!;
    const progress: number[] = [];
    const { saved, missing } = await downloadRace(
      monaco,
      track,
      2026,
      client.client,
      (n) => progress.push(n),
      Date.parse(session.date_end) + 1800000,
    );
    expect(missing).toEqual(["positions for #4", "weather", "1 radio clip"]);
    expect(saved.replay.recordings.map((r) => r.driver.number)).toEqual([16]);
    expect(saved.replay.recordings[0].samples.length).toBe(lap.length);
    expect([...client.cache.keys()].some((k) => k.includes("driver_number=4"))).toBe(false);
    expect(progress.slice(0, 3)).toEqual([0, 0.02, 0.06]);
  });
});
