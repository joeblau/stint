import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { circuits } from "@stint/replay-core/catalog";
import { rectify } from "@stint/replay-core/trajectory/rectify";
import { GET } from "../../app/api/openf1/route";
import { OpenF1Client, busyError, embargoError } from "../../lib/sync/client";
import { proxy } from "../../lib/sync/proxy";
import { aliases, decode, driverInfo, matches, rowLimits, validateDrivers, type Row } from "../../lib/sync/schema";
import {
  calibrate,
  calibrationCandidates,
  coverage,
  fit,
  metersPerDegree,
  validateDriverAlignment,
  type Geo,
} from "../../lib/sync/align";
import {
  canonicalStartingGrid,
  extras,
  filename,
  radioSamples,
  recording,
  serializeReplayBlob,
} from "../../lib/sync/builder";
import { audioLimit, audioURL, bounded, jsonLimit } from "../../lib/sync/limits";
import { downloadRace } from "../../lib/sync/download";
import { buildCatalog } from "../../../tools/web-export/catalog";

const readJSON = (file: string) =>
  JSON.parse(readFileSync(new URL("../../../apple/" + file, import.meta.url), "utf-8"));
const lap = decode(
  "location",
  (readJSON("StintTests/Fixtures/openf1-monaco-lap.json") as Record<string, unknown>[]).map((p) => ({
    ...p,
    session_key: 11299,
    driver_number: 16,
  })),
);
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
    const { times, client, cache } = mockClient(() =>
      Response.json([{ session_key: 11299, driver_number: 16, date, x: 7, y: 9 }]),
    );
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
    const trace = (driver_number: number) =>
      lap.map(({ date, x, y }) => ({
        session_key: 11299,
        driver_number,
        date: new Date(date * 1000).toISOString(),
        x,
        y,
      }));
    const data: Record<string, unknown[]> = {
      sessions: [session],
      team_radio: [{ session_key: 11299, driver_number: 16, date, recording_url: "https://livetiming.formula1.com/one.mp3" }],
      drivers: [
        { session_key: 11299, driver_number: 16 },
        { session_key: 11299, driver_number: 4 },
      ],
      laps: [16, 4].flatMap((driver_number) => [
        { session_key: 11299, driver_number, lap_number: 1, date_start: date },
        { session_key: 11299, driver_number, lap_number: 2, date_start: date, lap_duration: lap.at(-1)!.date - first },
      ]),
    };
    const client = mockClient((_, url) => {
      const q = new URL(url, "https://stint.test").searchParams,
        key = q.get("endpoint")!;
      if (key === "weather" || q.has("audio")) return new Response("Temporarily unavailable", { status: 503 });
      return Response.json(
        key === "location"
          ? q.get("driver_number") === "16"
            ? trace(16)
            : [trace(4)[0], trace(4).at(-1)]
          : (data[key] ?? []),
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

  test("#54 rejects omitted session_key or driver_number on scoped queries and requires driver_number on location/car_data", async () => {
    expect(decode("location", [{ date, x: 7, y: 9 }])).toEqual([]);
    expect(decode("car_data", [{ date, speed: 200 }])).toEqual([]);
    expect(decode("car_data", [{ date, driver_number: 16, speed: 200 }])).toHaveLength(1);

    // Omitted session_key rejected by client
    const missingSession = mockClient(() => Response.json([{ driver_number: 16, date, x: 7, y: 9 }]));
    await expect(missingSession.client.get("location", { ...query, driver_number: "16" })).rejects.toThrow(
      /session or driver/,
    );
    expect(missingSession.cache.size).toBe(0);

    // Omitted driver_number rejected by client on location and car_data
    const missingDriverLoc = mockClient(() => Response.json([{ session_key: 11299, date, x: 7, y: 9 }]));
    await expect(missingDriverLoc.client.get("location", { ...query, driver_number: "16" })).rejects.toThrow(
      /session or driver/,
    );

    const missingDriverCar = mockClient(() => Response.json([{ session_key: 11299, date, speed: 250 }]));
    await expect(missingDriverCar.client.get("car_data", { ...query, driver_number: "16" })).rejects.toThrow(
      /session or driver/,
    );

    // Semantically empty object [{}] on session-scoped query rejected (not treated as [])
    const emptyObj = mockClient(() => Response.json([{}]));
    await expect(emptyObj.client.get("weather", query)).rejects.toThrow(/session or driver/);

    // recording() refuses to attribute unattributed or other-driver rows
    const drv = driverInfo(asRow({ driverNumber: 16 }));
    const rec = recording(
      drv,
      [
        asRow({ date: 1, driverNumber: 16, x: 1, y: 2 }),
        asRow({ date: 2, driverNumber: 4, x: 99, y: 99 }),
        asRow({ date: 3, x: 88, y: 88 }),
        asRow({ date: 4, driverNumber: 16, x: 2, y: 3 }),
      ],
      [asRow({ date: 1, driverNumber: 4, speed: 300 }), asRow({ date: 1, driverNumber: 16, speed: 120 })],
      {},
      { rms: 0, point: (p) => ({ latitude: p.y, longitude: p.x }) },
      0,
      10,
    )!;
    expect(rec.samples).toHaveLength(3); // time 0 anchor + date 1 + date 4
    expect(rec.samples[1].speedKPH).toBe(120);
  });

  test("#55 validates shared calibration transform against every driver and rejects misaligned later drivers", async () => {
    const route = circuit("monaco");
    const first = lap[0].date;
    const duration = lap.at(-1)!.date - first;
    const monacoLaps = (driverNumber: number) => [
      asRow({ driverNumber, lapNumber: 1, dateStart: first }),
      asRow({ driverNumber, lapNumber: 2, dateStart: first, lapDuration: duration }),
    ];
    const transform = calibrate(lap, monacoLaps(16), route)!;
    expect(validateDriverAlignment(lap, monacoLaps(16), transform, route)).toBe(true);

    // Moderate coordinate offset (~120m shift in raw units: Monaco scale ~0.1m/unit -> +1200 units)
    const shifted = lap.map((p) => ({ ...p, driverNumber: 4, x: p.x + 1200, y: p.y - 800 }));
    expect(validateDriverAlignment(shifted, monacoLaps(4), transform, route)).toBe(false);

    // Rotation mismatch (15 degrees)
    const cos = Math.cos((15 * Math.PI) / 180),
      sin = Math.sin((15 * Math.PI) / 180);
    const rotated = lap.map((p) => ({ ...p, driverNumber: 4, x: p.x * cos - p.y * sin, y: p.x * sin + p.y * cos }));
    expect(validateDriverAlignment(rotated, monacoLaps(4), transform, route)).toBe(false);

    // Scale mismatch (1.2x)
    const scaled = lap.map((p) => ({ ...p, driverNumber: 4, x: p.x * 1.2, y: p.y * 1.2 }));
    expect(validateDriverAlignment(scaled, monacoLaps(4), transform, route)).toBe(false);

    // Lap-1 DNF fallback: on-track passes, shifted fails
    const lap1Only = [asRow({ driverNumber: 4, lapNumber: 1, dateStart: first, lapDuration: duration })];
    expect(validateDriverAlignment(lap.slice(0, 30), lap1Only, transform, route)).toBe(true);
    expect(validateDriverAlignment(shifted.slice(0, 30), lap1Only, transform, route)).toBe(false);

    // End-to-end downloadRace: driver #1 calibrates first, misaligned later driver #16 is skipped even with full timing coverage
    const rawLap = (rows: Row[], driver_number: number) =>
      rows.map(({ date: d, x, y }) => ({
        session_key: 11299,
        driver_number,
        date: new Date(d * 1000).toISOString(),
        x,
        y,
      }));
    const data: Record<string, unknown[]> = {
      sessions: [session],
      drivers: [
        { session_key: 11299, driver_number: 1, name_acronym: "VER" },
        { session_key: 11299, driver_number: 16, name_acronym: "LEC" },
      ],
      laps: [1, 16].flatMap((driver_number) => [
        { session_key: 11299, driver_number, lap_number: 1, date_start: date },
        { session_key: 11299, driver_number, lap_number: 2, date_start: date, lap_duration: duration },
      ]),
    };
    const client = mockClient((_, url) => {
      const q = new URL(url, "https://stint.test").searchParams,
        key = q.get("endpoint")!;
      if (key === "location") {
        return Response.json(q.get("driver_number") === "1" ? rawLap(lap, 1) : rawLap(shifted, 16));
      }
      return Response.json(data[key] ?? []);
    });
    const track = buildCatalog().tracks.find((t) => t.id === "monaco")!;
    const { saved, missing } = await downloadRace(
      monaco,
      track,
      2026,
      client.client,
      () => {},
      Date.parse(session.date_end) + 1800000,
    );
    expect(saved.replay.recordings.map((r) => r.driver.number)).toEqual([1]);
    expect(missing).toContain("positions for #16");
    expect([...client.cache.keys()].some((k) => k.includes("driver_number=16"))).toBe(false);
  });

  test("#56 & #57 never fabricate grid-only drivers or positionless results as finished", () => {
    const grid = [
      driverInfo(asRow({ driverNumber: 1, nameAcronym: "VER" })),
      driverInfo(asRow({ driverNumber: 16, nameAcronym: "LEC" })),
      driverInfo(asRow({ driverNumber: 4, nameAcronym: "NOR" })),
      driverInfo(asRow({ driverNumber: 44, nameAcronym: "HAM" })),
    ];
    // Grid-only drivers when session_result is absent
    const gridOnly = extras(
      {
        starting_grid: [
          asRow({ driverNumber: 1, position: 1 }),
          asRow({ driverNumber: 16, position: 2 }),
        ],
      },
      grid,
      0,
      100,
    );
    expect(gridOnly.classifications).toEqual([]);

    // Mixed genuine results, positionless partial row, DNF without position, and grid-only driver
    const mixed = extras(
      {
        starting_grid: [
          asRow({ driverNumber: 1, position: 2 }),
          asRow({ driverNumber: 16, position: 1 }),
          asRow({ driverNumber: 4, position: 3 }),
          asRow({ driverNumber: 44, position: 4 }),
        ],
        session_result: [
          asRow({ driverNumber: 1, position: 1, points: 25, numberOfLaps: 50 }),
          asRow({ driverNumber: 16 }), // positionless without dnf/dns/dsq -> must be excluded
          asRow({ driverNumber: 4, dnf: true, numberOfLaps: 12 }), // DNF without position -> valid
          // #44 is grid-only -> must NOT be fabricated
        ],
      },
      grid,
      0,
      100,
    );
    expect(mixed.classifications).toEqual([
      { driverID: "VER", gridPosition: 2, finishPosition: 1, points: 25, lapsCompleted: 50, status: "finished" },
      { driverID: "NOR", gridPosition: 3, finishPosition: undefined, points: undefined, lapsCompleted: 12, status: "dnf" },
    ]);
  });

  test("#58 canonicalizes identical starting_grid rows and rejects conflicting duplicate grid positions", async () => {
    const identical = [
      asRow({ driverNumber: 16, position: 2 }),
      asRow({ driverNumber: 16, position: 2 }),
      asRow({ driverNumber: 4, position: 1 }),
    ];
    const gridMap = canonicalStartingGrid(identical);
    expect(gridMap.get(16)).toBe(2);
    expect(gridMap.get(4)).toBe(1);

    const conflicting = [
      asRow({ driverNumber: 16, position: 2 }),
      asRow({ driverNumber: 16, position: 5 }),
    ];
    expect(() => canonicalStartingGrid(conflicting)).toThrow(/Conflicting.*starting_grid/);

    const drv = driverInfo(asRow({ driverNumber: 16, nameAcronym: "LEC" }));
    expect(() =>
      recording(
        drv,
        [asRow({ date: 1, driverNumber: 16, x: 1, y: 2 }), asRow({ date: 2, driverNumber: 16, x: 2, y: 3 })],
        [],
        { starting_grid: conflicting },
        { rms: 0, point: (p) => ({ latitude: p.y, longitude: p.x }) },
        0,
        10,
      ),
    ).toThrow(/Conflicting.*starting_grid/);
    expect(() =>
      extras(
        { starting_grid: conflicting, session_result: [asRow({ driverNumber: 16, position: 1 })] },
        [drv],
        0,
        10,
      ),
    ).toThrow(/Conflicting.*starting_grid/);

    // End-to-end downloadRace rejects conflicting starting_grid and invalidates its cache entry
    const first = lap[0].date;
    const duration = lap.at(-1)!.date - first;
    const client = mockClient((_, url) => {
      const key = new URL(url, "https://stint.test").searchParams.get("endpoint")!;
      if (key === "sessions") return Response.json([session]);
      if (key === "drivers") return Response.json([{ session_key: 11299, driver_number: 16, name_acronym: "LEC" }]);
      if (key === "laps")
        return Response.json([
          { session_key: 11299, driver_number: 16, lap_number: 1, date_start: date },
          { session_key: 11299, driver_number: 16, lap_number: 2, date_start: date, lap_duration: duration },
        ]);
      if (key === "starting_grid")
        return Response.json([
          { session_key: 11299, driver_number: 16, position: 2 },
          { session_key: 11299, driver_number: 16, position: 5 },
        ]);
      return Response.json([]);
    });
    const track = buildCatalog().tracks.find((t) => t.id === "monaco")!;
    await expect(
      downloadRace(monaco, track, 2026, client.client, () => {}, Date.parse(session.date_end) + 1800000),
    ).rejects.toThrow(/Conflicting.*starting_grid/);
    expect([...client.cache.keys()].some((k) => k.includes("starting_grid"))).toBe(false);
  });

  test("#59 rejects duplicate driver numbers and colliding OpenF1 driver IDs in schema, downloadRace and rectify", async () => {
    expect(() =>
      validateDrivers([
        driverInfo(asRow({ driverNumber: 1, nameAcronym: "VER" })),
        driverInfo(asRow({ driverNumber: 33, nameAcronym: "VER" })),
      ]),
    ).toThrow(/Duplicate OpenF1 driver ID/);
    expect(() =>
      validateDrivers([
        driverInfo(asRow({ driverNumber: 16, nameAcronym: "LEC" })),
        driverInfo(asRow({ driverNumber: 16, nameAcronym: "CL1" })),
      ]),
    ).toThrow(/Duplicate OpenF1 driver number/);

    // downloadRace rejects colliding driver IDs immediately after fetching drivers
    const client = mockClient((_, url) => {
      const key = new URL(url, "https://stint.test").searchParams.get("endpoint")!;
      if (key === "sessions") return Response.json([session]);
      if (key === "drivers")
        return Response.json([
          { session_key: 11299, driver_number: 1, name_acronym: "VER" },
          { session_key: 11299, driver_number: 33, name_acronym: "VER" },
        ]);
      return Response.json([]);
    });
    const track = buildCatalog().tracks.find((t) => t.id === "monaco")!;
    await expect(
      downloadRace(monaco, track, 2026, client.client, () => {}, Date.parse(session.date_end) + 1800000),
    ).rejects.toThrow(/Duplicate OpenF1 driver ID/);

    // rectify() throws instead of silently collapsing duplicate driver IDs
    const pt = (x: number, y = 0) => ({ latitude: 45 + y / 111320, longitude: 9 + x / (111320 * Math.cos(Math.PI / 4)) });
    const samples = [0, 1, 2, 3].map((t) => ({ ...pt(t * 20), heading: 90, time: t }));
    expect(() =>
      rectify({
        version: 1,
        title: "Dup Test",
        circuit: [pt(0), pt(400), pt(400, 300), pt(0, 300)],
        recordings: [
          { driver: { id: "VER", number: 1, name: "Driver A", team: "T", color: "#112233" }, samples },
          { driver: { id: "VER", number: 33, name: "Driver B", team: "T", color: "#445566" }, samples: samples.slice(0, 3) },
        ],
      }),
    ).toThrow(/Duplicate driver ID/);
  });

  test("#60 proxy buffers and validates complete historical JSON before edge caching and deletes on refresh", async () => {
    const store = new Map<string, Response>();
    let deletes = 0;
    const mockCache = {
      async match(req: Request) {
        return store.get(req.url)?.clone();
      },
      async put(req: Request, res: Response) {
        store.set(req.url, res.clone());
      },
      async delete(req: Request) {
        deletes++;
        return store.delete(req.url);
      },
    };
    const prevCaches = globalThis.caches;
    const prevFetch = globalThis.fetch;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (task: Promise<unknown>) => void pending.push(task) };
    let upstream: () => Response = () => Response.json([]);
    Object.defineProperty(globalThis, "caches", { value: { default: mockCache }, configurable: true });
    globalThis.fetch = (async () => upstream()) as unknown as typeof fetch;
    try {
      const req = (extraHeaders?: Record<string, string>) =>
        new Request("https://stint.test/stint/api/openf1?endpoint=drivers&session_key=11299", {
          headers: extraHeaders,
        });

      // 1. Truncated JSON starting with `[{` must NOT be cached
      upstream = () =>
        new Response('[{"session_key":11299,"driver_number":16', {
          headers: { "content-type": "application/json" },
        });
      const truncated = await proxy(req(), ctx);
      await Promise.all(pending.splice(0));
      expect(truncated.headers.get("cache-control")).toBe("no-store");
      expect(store.size).toBe(0);

      // 2. Semantically empty `[{}]` must NOT be cached
      upstream = () => Response.json([{}]);
      const emptyDecoded = await proxy(req(), ctx);
      await Promise.all(pending.splice(0));
      expect(emptyDecoded.headers.get("cache-control")).toBe("no-store");
      expect(store.size).toBe(0);

      // 3. Empty `[]` must NOT be cached
      upstream = () => Response.json([]);
      const emptyArr = await proxy(req(), ctx);
      await Promise.all(pending.splice(0));
      expect(emptyArr.headers.get("cache-control")).toBe("no-store");
      expect(store.size).toBe(0);

      // 4. Mismatched session_key must NOT be cached
      upstream = () => Response.json([{ session_key: 99999, driver_number: 16 }]);
      const wrongSession = await proxy(req(), ctx);
      await Promise.all(pending.splice(0));
      expect(wrongSession.headers.get("cache-control")).toBe("no-store");
      expect(store.size).toBe(0);

      // 5. Complete valid historical response with >= 1 matching row IS cached
      upstream = () => Response.json([{ session_key: 11299, driver_number: 16 }]);
      const valid = await proxy(req(), ctx);
      await Promise.all(pending.splice(0));
      expect(valid.headers.get("cache-control")).toBe("public, max-age=86400");
      expect(store.size).toBe(1);

      // 6. x-stint-refresh deletes the edge cache entry even when refreshed response is non-cacheable
      upstream = () => new Response(null, { status: 503 });
      const refreshed = await proxy(req({ "x-stint-refresh": "1" }), ctx);
      await Promise.all(pending.splice(0));
      expect(refreshed.status).toBe(503);
      expect(deletes).toBe(1);
      expect(store.size).toBe(0);
    } finally {
      Object.defineProperty(globalThis, "caches", { value: prevCaches, configurable: true });
      globalThis.fetch = prevFetch;
    }
  });

  test("#72 message-only race control rows never fabricate flag fields or Flag category", () => {
    const data = extras(
      {
        race_control: [
          asRow({ date: 10, message: "CAR 4 TRACK LIMITS", flag: "   " }),
          asRow({ date: 20, message: "5 SECOND PENALTY FOR CAR 16" }),
        ],
      },
      [driverInfo(asRow({ driverNumber: 4 }))],
      0,
      100,
    );
    expect(data.raceControl).toHaveLength(2);
    for (const ev of data.raceControl) {
      expect(ev.flag).toBeUndefined();
      expect(ev.category).toBe("Other");
    }
  });

  test("#73 enforces aggregate audio, telemetry, sample and serialized replay byte budgets", async () => {
    const first = lap[0].date;
    const duration = lap.at(-1)!.date - first;
    const rawLap = lap.map(({ date: d, x, y }) => ({
      session_key: 11299,
      driver_number: 16,
      date: new Date(d * 1000).toISOString(),
      x,
      y,
    }));
    const radioRows = [0, 1, 2].map((i) => ({
      session_key: 11299,
      driver_number: 16,
      date: new Date((first + i * 5) * 1000).toISOString(),
      recording_url: `https://livetiming.formula1.com/clip-${i}.mp3`,
    }));
    const baseData: Record<string, unknown[]> = {
      sessions: [session],
      drivers: [{ session_key: 11299, driver_number: 16, name_acronym: "LEC" }],
      laps: [
        { session_key: 11299, driver_number: 16, lap_number: 1, date_start: date },
        { session_key: 11299, driver_number: 16, lap_number: 2, date_start: date, lap_duration: duration },
      ],
      location: rawLap,
      team_radio: radioRows,
    };
    const track = buildCatalog().tracks.find((t) => t.id === "monaco")!;

    // Aggregate audio cap: 3 clips of 1000 bytes each with 2500-byte total budget -> retains 2 clips only
    const audioClient = mockClient((_, url) => {
      const q = new URL(url, "https://stint.test").searchParams;
      if (q.has("audio")) return new Response(new Uint8Array(1000), { headers: { "content-type": "audio/mpeg" } });
      return Response.json(baseData[q.get("endpoint")!] ?? []);
    });
    const audioResult = await downloadRace(
      monaco,
      track,
      2026,
      audioClient.client,
      () => {},
      Date.parse(session.date_end) + 1800000,
      { totalAudioLimit: 2500 },
    );
    expect(Object.keys(audioResult.audio)).toHaveLength(2);
    expect(Object.values(audioResult.audio).reduce((s, b) => s + b.byteLength, 0)).toBe(2000);
    expect(audioResult.missing).toEqual(["1 of 3 radio clips"]);
    expect(audioResult.extras.teamRadio.filter((r) => r.localAudioFilename)).toHaveLength(2);

    // Aggregate telemetry cap
    const telClient = mockClient((_, url) => {
      const q = new URL(url, "https://stint.test").searchParams;
      return Response.json(baseData[q.get("endpoint")!] ?? []);
    });
    await expect(
      downloadRace(monaco, track, 2026, telClient.client, () => {}, Date.parse(session.date_end) + 1800000, {
        totalTelemetryLimit: 10,
      }),
    ).rejects.toThrow(/telemetry row budget/);

    // Aggregate sample cap
    const sampleClient = mockClient((_, url) => {
      const q = new URL(url, "https://stint.test").searchParams;
      return Response.json(baseData[q.get("endpoint")!] ?? []);
    });
    await expect(
      downloadRace(monaco, track, 2026, sampleClient.client, () => {}, Date.parse(session.date_end) + 1800000, {
        totalSamplesLimit: 10,
      }),
    ).rejects.toThrow(/sample budget/);

    // serializeReplayBlob round-trips, releases object graph, and enforces byte budget
    const replayObj = { version: 1, title: "Test", recordings: [{ id: "A", n: 1 }, { id: "B", n: 2 }] };
    const blob = serializeReplayBlob(replayObj, 10_000, { release: true });
    expect(replayObj.recordings).toHaveLength(0);
    expect(JSON.parse(await blob.text())).toEqual({
      version: 1,
      title: "Test",
      recordings: [{ id: "A", n: 1 }, { id: "B", n: 2 }],
    });
    expect(() => serializeReplayBlob({ version: 1, recordings: [{ pad: "x".repeat(200) }] }, 50)).toThrow(
      /size limit/,
    );
  });

  test("#87, #89, #91 & #104 enforce schema domains, row caps, iterative bounds and plausible calibration candidates", () => {
    // #87: meetingKey optional and only populated for positive safe integer
    const [withoutMeeting] = decode("sessions", [session]);
    expect(withoutMeeting.meetingKey).toBeUndefined();
    const [badMeeting] = decode("sessions", [{ ...session, meeting_key: 0 }, { ...session, meeting_key: 1.5 }]);
    expect(badMeeting.meetingKey).toBeUndefined();
    const [goodMeeting] = decode("sessions", [{ ...session, meeting_key: 1234 }]);
    expect(goodMeeting.meetingKey).toBe(1234);

    // #89: reject fractional/out-of-range positions and Float32-infinite coordinates
    const [posBad] = decode("position", [{ date, driver_number: 1, position: 2.5 }]);
    expect(posBad.position).toBeUndefined();
    const [posWrap] = decode("position", [{ date, driver_number: 1, position: 256 }]);
    expect(posWrap.position).toBeUndefined();
    const [posOk] = decode("position", [{ date, driver_number: 1, position: 12 }]);
    expect(posOk.position).toBe(12);
    expect(decode("location", [{ date, driver_number: 1, x: 1e40, y: 10 }])).toEqual([]);

    // #91: endpoint row caps and iterative coverage without variadic spread RangeError
    const tooManyDrivers = Array.from({ length: rowLimits.drivers + 1 }, (_, i) => ({ driver_number: i + 1 }));
    expect(() => decode("drivers", tooManyDrivers)).toThrow(/row limit/);

    // 150,000 laps would overflow JS variadic argument limit with Math.min(...laps.map(...))
    const manyLaps = Array.from({ length: 150_000 }, (_, i) =>
      asRow({ lapNumber: i + 1, dateStart: 1000 + i * 0.01, lapDuration: 0.01 }),
    );
    const locs = [asRow({ date: 1000, x: 1, y: 1 }), asRow({ date: 1030, x: 1, y: 1 }), asRow({ date: 1060, x: 1, y: 1 })];
    expect(() => coverage(locs, manyLaps)).not.toThrow();

    // #104: calibrationCandidates filters implausible durations before sorting and doesn't slice to 3
    const route = circuit("monaco");
    const first = lap[0].date;
    const duration = lap.at(-1)!.date - first;
    const laps = [
      asRow({ driverNumber: 16, lapNumber: 2, dateStart: first, lapDuration: 5 }), // corrupt < 20s
      asRow({ driverNumber: 16, lapNumber: 3, dateStart: first, lapDuration: 10 }), // corrupt < 20s
      asRow({ driverNumber: 16, lapNumber: 4, dateStart: first, lapDuration: 15 }), // corrupt < 20s
      asRow({ driverNumber: 16, lapNumber: 5, dateStart: first, lapDuration: 450 }), // > 300s
      asRow({ driverNumber: 16, lapNumber: 6, dateStart: first + 500, lapDuration: 60 }), // incomplete (no points)
      asRow({ driverNumber: 16, lapNumber: 7, dateStart: first + 600, lapDuration: 61 }), // incomplete (no points)
      asRow({ driverNumber: 16, lapNumber: 8, dateStart: first + 700, lapDuration: 62 }), // incomplete (no points)
      asRow({ driverNumber: 16, lapNumber: 9, dateStart: first, lapDuration: duration }), // 4th plausible lap -> valid!
    ];
    const candidates = calibrationCandidates(laps);
    expect(candidates.map((l) => l.lapNumber)).toEqual([6, 7, 8, 9]);
    expect(calibrate(lap, laps, route)).toBeDefined();
  });
});
