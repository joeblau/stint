import { describe, expect, test } from "bun:test";
import { circuits, grid, trackHashes } from "@stint/replay-core/catalog";
import { finalClassification, parseExtras, raceFinished } from "@stint/replay-core/events";
import { Field } from "@stint/replay-core/history/binary";
import {
  decodeFix,
  encodeFix,
  fixBytes,
  isValidFix,
  type Fix,
} from "@stint/replay-core/live/timeline";
import { toGeo } from "@stint/replay-core/road";
import type { Driver, Track } from "@stint/replay-core/types";
import { buildCatalog } from "../../../tools/web-export/catalog";
import {
  Broadcast,
  LiveRaceHub,
  OUTBOX_COALESCE_BYTES,
  OUTBOX_MAX_BYTES,
  trackFor,
  type RelayEnv,
} from "../../live-relay";
import {
  connectMqtt,
  Denied,
  primaryTopics,
  type Broker,
  type MqttSocket,
  type Publication,
} from "../../live-relay/mqtt";
import {
  bootstrap,
  MAX_LAP_TELEMETRY,
  MAX_OVERTAKES,
  MAX_RACE_CONTROL,
  MAX_TEAM_RADIO,
  MAX_WEATHER,
  normalizeDrivers,
  Session,
} from "../../live-relay/session";
import { Player } from "../../lib/player";
import { LiveReplay } from "../../lib/sync/live";
import { LiveWorkerState } from "../../lib/sync/live.worker";
import type { Row } from "../../lib/sync/schema";

const track = buildCatalog().tracks.find((t) => t.id === "monza")!;
const circuit = circuits.find((c) => c.id === "monza")!;
const driverA = grid[0];
const driverB = grid[1];

const validFix = (overrides: Partial<Fix> = {}): Fix => ({
  seq: 1,
  number: driverA.number,
  time: 10,
  lap: 1,
  x: 10,
  y: 0,
  z: 20,
  yaw: 0,
  s: 10,
  distance: 10,
  position: 1,
  speedKPH: 250,
  rpm: 11000,
  throttle: 1,
  brake: 0,
  gear: 7,
  drs: false,
  ...overrides,
});

function mqttPacket(code: number, body: number[]) {
  let left = body.length;
  const header = [code];
  do {
    const low = left % 128;
    left = Math.floor(left / 128);
    header.push(left ? low | 128 : low);
  } while (left);
  return Uint8Array.from([...header, ...body]);
}

function mqttField(text: string) {
  const bytes = new TextEncoder().encode(text);
  return [bytes.length >> 8, bytes.length & 255, ...bytes];
}

function mqttPublish(topic: string, payload: string) {
  const bytes = new TextEncoder().encode(payload);
  return mqttPacket(0x30, [...mqttField(topic), ...bytes]);
}

function createFakeMqttSocket() {
  let inbound!: ReadableStreamDefaultController<Uint8Array>;
  let resolveClosed!: () => void;
  const written: Uint8Array[] = [];
  let closed = false;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      inbound = controller;
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(new Uint8Array(chunk));
    },
  });
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const socket: MqttSocket = {
    readable,
    writable,
    closed: closedPromise,
    async close() {
      if (closed) return;
      closed = true;
      try {
        inbound.close();
      } catch {
        /* already closed */
      }
      resolveClosed();
    },
  };
  return {
    socket,
    written,
    isClosed: () => closed,
    push: (chunk: Uint8Array) => inbound.enqueue(chunk),
    end: () => {
      if (!closed) inbound.close();
    },
  };
}

function createFakeWs() {
  const sent: (string | ArrayBuffer)[] = [];
  let closed = false;
  const socket = Object.assign(new EventTarget(), {
    accept() {},
    send(body: string | ArrayBuffer) {
      sent.push(body);
    },
    close(this: EventTarget) {
      if (closed) return;
      closed = true;
      this.dispatchEvent(new Event("close"));
    },
    bufferedAmount: 0,
  });
  return { socket, sent, isClosed: () => closed };
}

function buildTrackLocationLap(sessionKey: number, driverNumber: number, dateStart: number, duration: number) {
  // Generate clean 2D points proportional to the track's WGS84 outline so calibrate() fits with ~0 RMS.
  const outline = track.geographicOutline ?? track.points.map((p) => toGeo(track, p.x, p.z));
  const count = 80;
  const rows = [];
  const scaleLon = track.origin.lonMetersPerDeg;
  const scaleLat = track.origin.latMetersPerDeg;
  for (let i = 0; i < count; i++) {
    const idx = Math.floor((i / count) * outline.length) % outline.length;
    const [lon, lat] = outline[idx];
    const x = Math.round((lon - track.origin.lon) * scaleLon * 10);
    const y = Math.round((lat - track.origin.lat) * scaleLat * 10);
    const t = dateStart + (i / (count - 1)) * duration;
    rows.push({
      session_key: sessionKey,
      driver_number: driverNumber,
      date: new Date(t * 1000).toISOString(),
      x: x || 1,
      y: y || 1,
    });
  }
  return rows;
}

function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("Live relay & protocol invariants", () => {
  test("#53: every viewer independently completes primary-topic SUBACK before warm-hub attachment and only one broker stays open", async () => {
    // 1) Protocol level: CONNECT succeeds, primary-topic SUBACK refuses one topic -> Denied.
    const refused = createFakeMqttSocket();
    const authRefused = connectMqtt("valid_token_123456", refused.socket, { authTimeoutMs: 500 });
    await new Promise((r) => setTimeout(r, 5));
    // Server replies CONNACK OK -> client sends SUBSCRIBE for all primaryTopics.
    refused.push(mqttPacket(0x20, [0, 0]));
    await new Promise((r) => setTimeout(r, 5));
    expect(refused.written.length).toBeGreaterThanOrEqual(2);
    expect(refused.written[1][0]).toBe(0x82);
    // Refuse the first primary topic (0x80).
    const refusalCodes = [0x80, ...new Array(primaryTopics.length - 1).fill(0)];
    refused.push(mqttPacket(0x90, [0, 1, ...refusalCodes]));
    await expect(authRefused).rejects.toBeInstanceOf(Denied);
    expect(refused.isClosed()).toBe(true);

    // 2) Warm hub level: Viewer A opens hub; Viewer B passes CONNECT but fails primary SUBACK;
    // Viewer C passes both, attaches to A's broadcast, and closes its probe broker immediately.
    const nowSec = Date.now() / 1000;
    const race = { dateStart: nowSec - 60, dateEnd: nowSec + 3600, sessionKey: 11299 } as Row;
    const session = new Session(race, [driverA], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    const activeBrokers = new Set<string>();
    let subscribeCalls = 0;
    let authorizeCalls = 0;
    let publish!: Publication;
    let disconnect!: () => void;

    const hub = new LiveRaceHub({}, {} as RelayEnv, {
      authenticate: async (token) => {
        activeBrokers.add(token);
        const broker: Broker = {
          async authorize() {
            authorizeCalls++;
            if (token === "connect-only-token") throw new Denied();
          },
          subscribe(next, onClose) {
            subscribeCalls++;
            publish = next;
            disconnect = onClose;
          },
          close() {
            activeBrokers.delete(token);
          },
        };
        return broker;
      },
      trackFor: async () => track,
      bootstrap: async () => session,
      upgrade: () => {
        throw Error("unused");
      },
    });

    const url = "https://stint.test/stint/api/live/v1/stream?circuit=monza";
    const post = (token: string) =>
      hub.fetch(new Request(url, { method: "POST", headers: { Authorization: "Bearer " + token } }));

    const viewerA = await post("viewer-a-valid");
    expect(viewerA.status).toBe(200);
    expect(subscribeCalls).toBe(1);
    expect(activeBrokers.size).toBe(1);

    // Warm-hub unauthorized viewer: CONNECT succeeds, primary-topic SUBACK refuses -> 401!
    const viewerB = await post("connect-only-token");
    expect(viewerB.status).toBe(401);
    expect(activeBrokers.has("connect-only-token")).toBe(false);
    expect(activeBrokers.size).toBe(1);

    // Warm-hub authorized viewer: passes probe, attaches to A's broadcast, probe broker closed.
    const viewerC = await post("viewer-c-valid");
    expect(viewerC.status).toBe(200);
    expect(authorizeCalls).toBe(3);
    expect(subscribeCalls).toBe(1);
    expect(activeBrokers.size).toBe(1);
    expect(activeBrokers.has("viewer-a-valid")).toBe(true);

    // Publications from the single retained broker still flow.
    publish("location", {
      session_key: 11299,
      date: new Date((nowSec - 50) * 1000).toISOString(),
      driver_number: driverA.number,
      x: 10,
      y: 20,
    });
    disconnect();
    await viewerA.body!.cancel();
    await viewerC.body!.cancel();
  });

  test("#57: live session never emits finished status without a valid positive grid position", () => {
    const session = new Session({ dateStart: 1000, sessionKey: 11299 } as Row, [driverA], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    expect(session.ingest("session_result", { session_key: 11299, driver_number: driverA.number })).toBeUndefined();
    expect(
      session.ingest("session_result", { session_key: 11299, driver_number: driverA.number, position: 0 }),
    ).toBeUndefined();
    expect(
      session.ingest("session_result", { session_key: 11299, driver_number: driverA.number, position: 2.5 }),
    ).toBeUndefined();
    expect(
      session.ingest("session_result", { session_key: 11299, driver_number: driverA.number, position: 25 }),
    ).toBeUndefined();
    expect(JSON.parse(session.eventFrame).strategies).toEqual([]);

    // Non-finished status without position IS valid.
    const dnf = session.ingest("session_result", {
      session_key: 11299,
      driver_number: driverA.number,
      date: new Date(1010 * 1000).toISOString(),
      dnf: true,
    });
    expect(typeof dnf).toBe("string");
    expect(JSON.parse(dnf as string).strategies[0].results[0].status).toBe("dnf");

    // Finished with valid integer position 1..24 IS valid.
    const win = session.ingest("session_result", {
      session_key: 11299,
      driver_number: driverA.number,
      date: new Date(1020 * 1000).toISOString(),
      position: 1,
      number_of_laps: 53,
      points: 25,
    });
    expect(typeof win).toBe("string");
    expect(JSON.parse(win as string).strategies[0].results.at(-1)).toMatchObject({
      status: "finished",
      finishPosition: 1,
      lapsCompleted: 53,
    });
  });

  test("#63: replacing an expired session atomically rotates session, broker, broadcast, timer, and callbacks", async () => {
    let nowMs = 1_000_000;
    const race1 = { dateStart: 900, dateEnd: 1000, sessionKey: 1001 } as Row;
    const race2 = { dateStart: 5000, dateEnd: 8000, sessionKey: 2002 } as Row;
    const s1 = new Session(race1, [driverA], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    const s2 = new Session(race2, [driverB], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    let currentSession = s1;
    const brokerEvents: { id: number; publish?: Publication; onClose?: () => void; closed: boolean; subscribed: boolean }[] = [];
    let nextWs = createFakeWs();

    const hub = new LiveRaceHub({}, {} as RelayEnv, {
      now: () => nowMs,
      authenticate: async () => {
        const entry = { id: brokerEvents.length + 1, closed: false, subscribed: false } as (typeof brokerEvents)[number];
        brokerEvents.push(entry);
        return {
          subscribe(next, onClose) {
            entry.subscribed = true;
            entry.publish = next;
            entry.onClose = onClose;
          },
          close() {
            entry.closed = true;
          },
        };
      },
      trackFor: async () => track,
      bootstrap: async () => currentSession,
      upgrade: () => ({ socket: nextWs.socket as unknown as WebSocket & { accept(): void }, response: new Response(null) }),
    });

    const url = "https://stint.test/stint/api/live/v1/stream?circuit=monza";
    // Viewer A connects during race 1.
    const wsA = nextWs;
    await hub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    wsA.socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ token: "tokA" }) }));
    await new Promise((r) => setTimeout(r, 10));
    expect(brokerEvents[0].subscribed).toBe(true);
    brokerEvents[0].publish!("location", {
      session_key: 1001,
      date: new Date(910 * 1000).toISOString(),
      driver_number: driverA.number,
      x: 10,
      y: 20,
    });
    expect(wsA.sent.filter((m) => m instanceof ArrayBuffer)).toHaveLength(1);

    // Advance past race 1 dateEnd + 3600 and connect Viewer B for race 2.
    nowMs = (1000 + 3601) * 1000;
    currentSession = s2;
    const wsB = (nextWs = createFakeWs());
    await hub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    wsB.socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ token: "tokB" }) }));
    await new Promise((r) => setTimeout(r, 10));

    // Old epoch torn down completely; new broker subscribed and retained; zero stale poses leaked to B.
    expect(brokerEvents[0].closed).toBe(true);
    expect(wsA.isClosed()).toBe(true);
    expect(brokerEvents[1].subscribed).toBe(true);
    expect(brokerEvents[1].closed).toBe(false);
    const metaB = JSON.parse(wsB.sent[0] as string);
    expect(metaB.session).toBe(2002);
    expect(metaB.epoch).toBe(s2.epoch);
    expect(wsB.sent.filter((m) => m instanceof ArrayBuffer)).toHaveLength(0);

    // Late callbacks from old broker cannot affect new epoch or tear it down.
    brokerEvents[0].publish!("location", {
      session_key: 2002,
      date: new Date(5010 * 1000).toISOString(),
      driver_number: driverB.number,
      x: 10,
      y: 20,
    });
    brokerEvents[0].onClose!();
    expect(brokerEvents[1].closed).toBe(false);
    expect(wsB.isClosed()).toBe(false);

    // Publications on new broker reach Viewer B cleanly.
    brokerEvents[1].publish!("location", {
      session_key: 2002,
      date: new Date(5010 * 1000).toISOString(),
      driver_number: driverB.number,
      x: 10,
      y: 20,
    });
    const framesB = wsB.sent.filter((m): m is ArrayBuffer => m instanceof ArrayBuffer).map(decodeFix);
    expect(framesB).toHaveLength(1);
    expect(framesB[0].number).toBe(driverB.number);
    expect(framesB[0].time).toBe(10);

    brokerEvents[1].onClose!();
  });

  test("#64: bootstrap fails loudly on position, laps, or race_control errors and missing position data", async () => {
    const raceStart = Date.parse("2026-09-06T13:00:00Z") / 1000;
    const qualStart = Date.parse("2026-09-05T14:00:00Z") / 1000;
    const nowMs = (raceStart + 600) * 1000;
    const calLocations = buildTrackLocationLap(100, driverA.number, qualStart + 100, 80);

    const makeFetch = (override: Partial<Record<string, () => Response>> = {}): typeof fetch =>
      (async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const ep = url.pathname.replace(/^\/v1\//, "");
        const sessionKey = url.searchParams.get("session_key");
        if (override[`${ep}:${sessionKey}`]) return override[`${ep}:${sessionKey}`]!();
        if (override[ep]) return override[ep]!();
        if (ep === "sessions" && sessionKey === "latest") {
          return jsonResponse([
            {
              session_key: 200,
              meeting_key: 50,
              year: 2026,
              session_name: "Race",
              circuit_short_name: "Monza",
              date_start: new Date(raceStart * 1000).toISOString(),
              date_end: new Date((raceStart + 7200) * 1000).toISOString(),
            },
          ]);
        }
        if (ep === "sessions" && url.searchParams.get("meeting_key") === "50") {
          return jsonResponse([
            {
              session_key: 100,
              meeting_key: 50,
              year: 2026,
              session_name: "Qualifying",
              circuit_short_name: "Monza",
              date_start: new Date(qualStart * 1000).toISOString(),
              date_end: new Date((qualStart + 3600) * 1000).toISOString(),
            },
          ]);
        }
        if (ep === "drivers") {
          return jsonResponse([
            {
              session_key: 200,
              driver_number: driverA.number,
              name_acronym: driverA.id,
              full_name: driverA.name,
              team_colour: "3671C6",
            },
          ]);
        }
        if (ep === "laps" && sessionKey === "100") {
          return jsonResponse([
            {
              session_key: 100,
              driver_number: driverA.number,
              lap_number: 2,
              date_start: new Date((qualStart + 100) * 1000).toISOString(),
              lap_duration: 80,
              is_pit_out_lap: false,
            },
          ]);
        }
        if (ep === "location") return jsonResponse(calLocations);
        if (ep === "position") {
          return jsonResponse([
            {
              session_key: 200,
              driver_number: driverA.number,
              date: new Date((raceStart + 5) * 1000).toISOString(),
              position: 1,
            },
          ]);
        }
        if (ep === "laps" && sessionKey === "200") return jsonResponse([]);
        if (ep === "race_control") {
          return jsonResponse([
            { session_key: 200, date: new Date(raceStart * 1000).toISOString(), flag: "GREEN", message: "GREEN LIGHT" },
          ]);
        }
        return jsonResponse([]);
      }) as typeof fetch;

    // Optional endpoint 500 does NOT fail bootstrap.
    const ok = await bootstrap("tok", circuit, track, {
      fetch: makeFetch({ weather: () => new Response("err", { status: 500 }) }),
      now: () => nowMs,
    });
    expect(ok.race.sessionKey).toBe(200);

    // Required position 500 -> fails loudly.
    await expect(
      bootstrap("tok", circuit, track, {
        fetch: makeFetch({ position: () => new Response("err", { status: 500 }) }),
        now: () => nowMs,
      }),
    ).rejects.toThrow();

    // Required position empty (missing current order) -> fails loudly.
    await expect(
      bootstrap("tok", circuit, track, {
        fetch: makeFetch({ position: () => jsonResponse([]) }),
        now: () => nowMs,
      }),
    ).rejects.toThrow(/position/i);

    // Required position malformed -> fails loudly.
    await expect(
      bootstrap("tok", circuit, track, {
        fetch: makeFetch({ position: () => jsonResponse({ not: "array" }) }),
        now: () => nowMs,
      }),
    ).rejects.toThrow();

    // Required laps snapshot 500 -> fails loudly.
    await expect(
      bootstrap("tok", circuit, track, {
        fetch: makeFetch({ "laps:200": () => new Response("err", { status: 500 }) }),
        now: () => nowMs,
      }),
    ).rejects.toThrow();

    // Required race_control 500 -> fails loudly.
    await expect(
      bootstrap("tok", circuit, track, {
        fetch: makeFetch({ race_control: () => new Response("err", { status: 500 }) }),
        now: () => nowMs,
      }),
    ).rejects.toThrow();

    // Optional endpoint 403 still propagates Denied.
    await expect(
      bootstrap("tok", circuit, track, {
        fetch: makeFetch({ weather: () => new Response(null, { status: 403 }) }),
        now: () => nowMs,
      }),
    ).rejects.toBeInstanceOf(Denied);
  });

  test("#65: accepted live events enforce text/field/collection limits and eventFrame never throws", () => {
    const session = new Session({ dateStart: 1000, sessionKey: 11299 } as Row, [driverA, driverB], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    const ts = (s: number) => new Date((1000 + s) * 1000).toISOString();

    // Oversized text fields are rejected before retention.
    expect(
      session.ingest("race_control", { session_key: 11299, date: ts(1), message: "A".repeat(8193) }),
    ).toBeUndefined();
    expect(
      session.ingest("race_control", { session_key: 11299, date: ts(2), flag: "Y".repeat(161) }),
    ).toBeUndefined();
    expect(
      session.ingest("race_control", { session_key: 11299, date: ts(3), category: "C".repeat(161), message: "ok" }),
    ).toBeUndefined();
    // Non-integer optional numeric fields are sanitized and cannot break parseExtras.
    expect(
      session.ingest("race_control", {
        session_key: 11299,
        date: ts(4),
        message: "ok",
        sector: 1.5,
        driver_number: 2.5,
        lap_number: 3.5,
      }),
    ).toBeDefined();

    // Overflow every bounded stream and verify caps + parseExtras validity.
    for (let i = 0; i < MAX_RACE_CONTROL + 50; i++) {
      session.ingest("race_control", {
        session_key: 11299,
        date: ts(10 + i * 0.01),
        category: "Other",
        message: "Note " + i,
      });
    }
    for (let i = 0; i < MAX_WEATHER + 50; i++) {
      session.ingest("weather", {
        session_key: 11299,
        date: ts(10 + i * 0.01),
        air_temperature: 25,
        track_temperature: 40,
      });
    }
    for (let i = 0; i < MAX_TEAM_RADIO + 50; i++) {
      session.ingest("team_radio", {
        session_key: 11299,
        date: ts(10 + i * 0.01),
        driver_number: driverA.number,
      });
    }
    for (let i = 0; i < MAX_OVERTAKES + 50; i++) {
      session.ingest("overtakes", {
        session_key: 11299,
        date: ts(10 + i * 0.01),
        overtaking_driver_number: driverA.number,
        overtaken_driver_number: driverB.number,
        position: 1,
      });
    }
    for (let i = 1; i <= MAX_LAP_TELEMETRY + 50; i++) {
      session.ingest("laps", {
        session_key: 11299,
        driver_number: driverA.number,
        lap_number: i,
        date_start: ts(10 + i * 0.001),
        lap_duration: 1,
      });
    }

    const frame = JSON.parse(session.eventFrame);
    const parsed = parseExtras(frame.extras);
    expect(parsed.raceControl.length).toBeLessThanOrEqual(MAX_RACE_CONTROL);
    expect(parsed.weather.length).toBeLessThanOrEqual(MAX_WEATHER);
    expect(parsed.teamRadio.length).toBeLessThanOrEqual(MAX_TEAM_RADIO);
    expect(parsed.overtakes.length).toBeLessThanOrEqual(MAX_OVERTAKES);
    expect(parsed.lapTelemetry.length).toBeLessThanOrEqual(MAX_LAP_TELEMETRY);
  });

  test("#66: live driver numbers and internal IDs are unique across bootstrap, Session, and LiveReplay", () => {
    // Exact duplicate rows deduplicate to 1 entrant.
    expect(normalizeDrivers([driverA, { ...driverA }])).toHaveLength(1);

    // Conflicting car number throws.
    expect(() =>
      normalizeDrivers([driverA, { ...driverB, number: driverA.number }]),
    ).toThrow(/duplicate/i);

    // Acronym collision across distinct car numbers yields deterministic unique IDs.
    const disambiguated = normalizeDrivers([
      { id: "MSC", number: 10, name: "Driver Ten", team: "Haas", color: "#FFFFFF" },
      { id: "MSC", number: 47, name: "Driver FortySeven", team: "Haas", color: "#FFFFFF" },
    ]);
    expect(new Set(disambiguated.map((d) => d.number)).size).toBe(2);
    expect(new Set(disambiguated.map((d) => d.id)).size).toBe(2);
    expect(disambiguated.map((d) => d.id)).toEqual(["MSC-10", "MSC-47"]);

    // Session constructor directly rejects duplicate number or duplicate ID.
    const transform = { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) };
    expect(
      () => new Session({ dateStart: 1000, sessionKey: 1 } as Row, [driverA, driverA], track, transform),
    ).toThrow(/duplicate/i);
    expect(
      () =>
        new Session(
          { dateStart: 1000, sessionKey: 1 } as Row,
          [driverA, { ...driverB, id: driverA.id }],
          track,
          transform,
        ),
    ).toThrow(/duplicate/i);

    // LiveReplay rejects corrupt metadata with duplicate driver IDs or numbers.
    let err: Error | undefined;
    const worker = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replay = new LiveReplay(track, worker, (e) => {
      err = e;
    });
    worker.onmessage!(
      new MessageEvent("message", {
        data: { drivers: [driverA, { ...driverB, id: driverA.id }] },
      }),
    );
    expect(err).toBeDefined();
    expect(replay.fault).toMatch(/duplicate/i);
  });

  test("#67: malformed MQTT JSON and handler errors are metered and discarded without closing the shared broker", async () => {
    const fake = createFakeMqttSocket();
    const dropped: string[] = [];
    const brokerPromise = connectMqtt("valid_token_123456", fake.socket, {
      authTimeoutMs: 500,
      onDroppedPublication: (topic, reason) => dropped.push(`${topic}:${reason}`),
    });
    await new Promise((r) => setTimeout(r, 5));
    fake.push(mqttPacket(0x20, [0, 0]));
    await new Promise((r) => setTimeout(r, 5));
    fake.push(mqttPacket(0x90, [0, 1, ...new Array(primaryTopics.length).fill(0)]));
    const broker = await brokerPromise;

    const received: unknown[] = [];
    let closed = false;
    broker.subscribe(
      (topic, data) => {
        if ((data as { boom?: boolean }).boom) throw Error("handler bug");
        received.push([topic, data]);
      },
      () => {
        closed = true;
      },
    );

    // Valid, then malformed JSON, then truncated JSON, then handler throw, then valid again.
    fake.push(mqttPublish("v1/location", '{"ok":1}'));
    fake.push(mqttPublish("v1/location", "{"));
    fake.push(mqttPublish("v1/race_control", '{"bad":'));
    fake.push(mqttPublish("v1/location", '{"boom":true}'));
    fake.push(mqttPublish("v1/location", '{"ok":2}'));
    await new Promise((r) => setTimeout(r, 10));

    expect(closed).toBe(false);
    expect(fake.isClosed()).toBe(false);
    expect(received).toEqual([
      ["location", { ok: 1 }],
      ["location", { ok: 2 }],
    ]);
    expect(broker.metrics).toEqual({ malformedJson: 2, handlerErrors: 1 });
    expect(dropped).toEqual(["location:json", "race_control:json", "location:handler"]);

    // Genuine MQTT protocol framing error (truncated PUBLISH with length 1 byte) DOES close transport.
    fake.push(mqttPacket(0x30, [0]));
    await new Promise((r) => setTimeout(r, 10));
    expect(closed).toBe(true);
    expect(fake.isClosed()).toBe(true);
  });

  test("#68: live REST and track responses enforce declared and streaming byte limits before materialization", async () => {
    const bigChunked = (chunks: number, size: number) => {
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ >= chunks) return controller.close();
          controller.enqueue(new Uint8Array(size).fill(65));
        },
      });
      return { response: new Response(stream, { status: 200 }), sent: () => sent };
    };

    // 1) REST excessive Content-Length rejected immediately.
    await expect(
      bootstrap("tok", circuit, track, {
        restLimit: 1024,
        fetch: async () =>
          new Response("[]", { status: 200, headers: { "Content-Length": "999999" } }),
      }),
    ).rejects.toBeInstanceOf(RangeError);

    // 2) REST chunked body without Content-Length stops before buffering entire stream.
    const restStream = bigChunked(100, 1024);
    await expect(
      bootstrap("tok", circuit, track, {
        restLimit: 4096,
        fetch: async () => restStream.response,
      }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(restStream.sent()).toBeLessThan(20);

    // 3) trackFor excessive Content-Length rejected.
    const envWith = (response: Response): RelayEnv => ({
      LIVE_HUB: {} as RelayEnv["LIVE_HUB"],
      ASSETS: { fetch: async () => response },
    });
    await expect(
      trackFor(circuit, envWith(new Response("{}", { status: 200, headers: { "Content-Length": "50000" } })), 1024),
    ).rejects.toBeInstanceOf(RangeError);

    // 4) trackFor chunked streaming body without Content-Length rejected before full read.
    const trackStream = bigChunked(100, 1024);
    await expect(trackFor(circuit, envWith(trackStream.response), 4096)).rejects.toBeInstanceOf(RangeError);
    expect(trackStream.sent()).toBeLessThan(20);

    // 5) trackFor non-OK status rejects without buffering body and cancels stream.
    let cancelled = false;
    let errPulled = 0;
    const errResp = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (errPulled++ >= 100) return controller.close();
          controller.enqueue(new Uint8Array(1024).fill(65));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 500 },
    );
    await expect(trackFor(circuit, envWith(errResp), 4096)).rejects.toThrow(/unavailable/i);
    expect(errPulled).toBeLessThanOrEqual(1);
    expect(cancelled).toBe(true);
    expect(trackHashes[circuit.id]).toBeTruthy();
  });

  test("#69 & #86: session/epoch change resets browser worker + LiveReplay and hub maintains monotonic sequence floor", async () => {
    // 1) Worker + LiveReplay full reset on session change AND on same-session epoch change with regressed seq.
    const worker = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replay = new LiveReplay(track, worker, () => {});
    let fakeNow = 1000;
    const workerState = new LiveWorkerState(
      (data) => worker.onmessage!(new MessageEvent("message", { data })),
      () => (fakeNow += 1000),
    );

    const raceA = { dateStart: 1000, dateEnd: 2000, sessionKey: 100 } as Row;
    const sessionA = new Session(
      raceA,
      [driverA],
      track,
      { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) },
      "epoch-1",
    );
    workerState.consume(sessionA.metadata);
    workerState.consume(sessionA.eventFrame);
    // Warm up jitter and high seq in epoch-1.
    workerState.consume(encodeFix(validFix({ seq: 5000, time: 100 })));
    workerState.consume(encodeFix(validFix({ seq: 5001, time: 105, x: 20 })));
    workerState.consume(
      JSON.stringify({
        delta: {
          raceControl: [{ id: "rc-old", time: 101, category: "Flag", message: "YELLOW", flag: "YELLOW" }],
          weather: [],
          teamRadio: [],
          overtakes: [],
          lapTelemetry: [],
          classifications: [],
        },
      }),
    );
    expect(workerState.seq).toBe(5001);
    expect(replay.duration).toBe(105);
    expect(replay.sample(105)!.cars[0].driver.number).toBe(driverA.number);
    expect(replay.extras?.raceControl.map((r) => r.id)).toEqual(["rc-old"]);
    expect(JSON.parse(workerState.handshake("tok")).epoch).toBe("epoch-1");
    expect(workerState.sseHeaders("tok")["X-Stint-Epoch"]).toBe("epoch-1");

    // Hub restarts with SAME sessionKey=100, NEW epoch-2, and regressed seq=1!
    const sessionARestart = new Session(
      raceA,
      [driverA],
      track,
      { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) },
      "epoch-2",
    );
    workerState.consume(sessionARestart.metadata);
    workerState.consume(sessionARestart.eventFrame);
    expect(workerState.seq).toBe(0);
    expect(workerState.jitter.delay).toBe(0.25);
    expect(replay.duration).toBe(0);
    expect(replay.extras).toBeUndefined();

    // Regressed seq=1 is accepted cleanly after epoch reset!
    workerState.consume(encodeFix(validFix({ seq: 1, time: 10, x: 50 })));
    expect(workerState.seq).toBe(1);
    expect(replay.duration).toBe(10);
    expect(replay.sample(10)!.cars[0].x).toBe(50);

    // Session changes to race B (sessionKey=200, epoch-3) -> full reset including drivers & state.
    const raceB = { dateStart: 5000, dateEnd: 9000, sessionKey: 200 } as Row;
    const sessionB = new Session(
      raceB,
      [driverB],
      track,
      { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) },
      "epoch-3",
    );
    workerState.consume(sessionB.metadata);
    workerState.consume(sessionB.eventFrame);
    expect(replay.drivers.map((d) => d.number)).toEqual([driverB.number]);
    expect(replay.duration).toBe(0);
    workerState.consume(encodeFix(validFix({ seq: 1, number: driverB.number, time: 2, x: 88 })));
    expect(replay.duration).toBe(2);
    expect(replay.sample(2)!.cars[0].driver.number).toBe(driverB.number);
    replay.dispose();

    // 2) Durable Object storage keeps sequence high-water mark monotonic across hub incarnations,
    // and hub ignores a client's stale lastEventId from a prior epoch.
    const store = new Map<string, unknown>();
    const durableState = {
      storage: {
        get: async <T>(k: string) => store.get(k) as T | undefined,
        put: async (k: string, v: unknown) => {
          store.set(k, v);
        },
      },
    };
    const makeHub = (epochId: string) => {
      const nowSec = Date.now() / 1000;
      const s = new Session(
        { dateStart: nowSec - 60, dateEnd: nowSec + 3600, sessionKey: 100 } as Row,
        [driverA],
        track,
        { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) },
        epochId,
      );
      let pub!: Publication;
      let close!: () => void;
      const ws = createFakeWs();
      const hub = new LiveRaceHub(durableState, {} as RelayEnv, {
        authenticate: async () => ({
          subscribe(next, onClose) {
            pub = next;
            close = onClose;
          },
          close() {},
        }),
        trackFor: async () => track,
        bootstrap: async () => s,
        upgrade: () => ({ socket: ws.socket as unknown as WebSocket & { accept(): void }, response: new Response(null) }),
      });
      return { hub, ws, pub: () => pub, close: () => close, nowSec };
    };

    const url = "https://stint.test/stint/api/live/v1/stream?circuit=monza";
    const inc1 = makeHub("inc-1");
    await inc1.hub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    inc1.ws.socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ token: "t1" }) }));
    await new Promise((r) => setTimeout(r, 10));
    inc1.pub()("location", {
      session_key: 100,
      date: new Date((inc1.nowSec - 50) * 1000).toISOString(),
      driver_number: driverA.number,
      x: 10,
      y: 20,
    });
    const seq1 = decodeFix(inc1.ws.sent.find((m): m is ArrayBuffer => m instanceof ArrayBuffer)!).seq;
    inc1.close();

    // Incarnation 2 restarts with same storage; sequence IDs strictly exceed seq1,
    // and a client passing old epoch + huge lastEventId still receives new-epoch history.
    const inc2 = makeHub("inc-2");
    await inc2.hub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    inc2.ws.socket.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({ token: "t2", lastEventId: 999_999_999, epoch: "inc-1" }),
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    inc2.pub()("location", {
      session_key: 100,
      date: new Date((inc2.nowSec - 40) * 1000).toISOString(),
      driver_number: driverA.number,
      x: 10,
      y: 20,
    });
    const seq2 = decodeFix(inc2.ws.sent.find((m): m is ArrayBuffer => m instanceof ArrayBuffer)!).seq;
    expect(seq2).toBeGreaterThan(seq1);
    inc2.close();
  });

  test("#70: a dated winning result arriving beyond the last pose is always reachable in LiveReplay and Player", () => {
    // Path A: live arrival through Session when last pose is at t=59 and dated winner arrives at t=70.
    const session = new Session({ dateStart: 1000, sessionKey: 11299 } as Row, [driverA], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    const workerA = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replayA = new LiveReplay(track, workerA, () => {});
    const sendA = (data: unknown) => workerA.onmessage!(new MessageEvent("message", { data }));
    sendA(JSON.parse(session.metadata));
    sendA(JSON.parse(session.eventFrame));
    const date = (t: number) => new Date((1000 + t) * 1000).toISOString();
    for (const t of [1, 30, 59]) {
      const f = session.ingest("location", {
        session_key: 11299,
        driver_number: driverA.number,
        date: date(t),
        x: 10,
        y: 20,
      }) as Fix;
      sendA({ fix: decodeFix(encodeFix(f)), first: 1, delay: 0.25 });
    }
    const playerA = new Player(circuit, track, replayA, replayA.sample(59 - 0.000001)!);
    playerA.seek(59);
    expect(raceFinished(replayA, playerA.clock.time)).toBe(false);

    const lateWin = session.ingest("session_result", {
      session_key: 11299,
      driver_number: driverA.number,
      date: date(70),
      position: 1,
      number_of_laps: 53,
      points: 25,
    }) as string;
    sendA(JSON.parse(lateWin));
    expect(raceFinished(replayA, playerA.clock.time)).toBe(true);
    expect(finalClassification(replayA, playerA.clock.time)[0]).toMatchObject({
      driverID: driverA.id,
      finishPosition: 1,
      points: 25,
    });
    expect(replayA.totalLaps).toBe(53);
    playerA.dispose();

    // Path B: dated winning result from bootstrap (time=70) while poses stop at t=59 -> extends seekable duration.
    const workerB = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replayB = new LiveReplay(track, workerB, () => {});
    const sendB = (data: unknown) => workerB.onmessage!(new MessageEvent("message", { data }));
    sendB({ drivers: [driverA], session: 11299, epoch: "e1" });
    sendB({
      extras: parseExtras({}),
      strategies: [
        {
          driverID: driverA.id,
          pitStops: [],
          stints: [],
          results: [{ driverID: driverA.id, status: "finished", finishPosition: 1, lapsCompleted: 53, points: 25, time: 70 }],
        },
      ],
    });
    sendB({ fix: validFix({ seq: 1, time: 1 }), first: 1, delay: 0.25 });
    sendB({ fix: validFix({ seq: 2, time: 59 }), first: 1, delay: 0.25 });
    expect(replayB.duration).toBeGreaterThan(70);
    const playerB = new Player(circuit, track, replayB, replayB.sample(59)!);
    playerB.seek(70);
    expect(playerB.clock.time).toBe(70);
    expect(raceFinished(replayB, 70)).toBe(true);
    expect(finalClassification(replayB, 70)[0]).toMatchObject({ finishPosition: 1, points: 25 });
    expect(replayB.totalLaps).toBe(53);
    playerB.dispose();
  });

  test("#84: repeated and corrected race_control, overtakes, and team_radio events keep one stable identity", () => {
    const session = new Session({ dateStart: 1000, sessionKey: 11299 } as Row, [driverA, driverB], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    const worker = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replay = new LiveReplay(track, worker, () => {});
    const send = (data: unknown) => worker.onmessage!(new MessageEvent("message", { data }));
    send(JSON.parse(session.metadata));
    send(JSON.parse(session.eventFrame));

    const ts = new Date(1050 * 1000).toISOString();
    // Duplicate + correction on race_control.
    const rc1 = JSON.parse(
      session.ingest("race_control", { session_key: 11299, date: ts, category: "Flag", scope: "Sector", sector: 2, flag: "YELLOW", message: "YELLOW" }) as string,
    );
    const rc2 = JSON.parse(
      session.ingest("race_control", { session_key: 11299, date: ts, category: "Flag", scope: "Sector", sector: 2, flag: "DOUBLE YELLOW", message: "DOUBLE YELLOW" }) as string,
    );
    expect(rc1.delta.raceControl[0].id).toBe(rc2.delta.raceControl[0].id);
    send(rc1);
    send(rc2);

    // Duplicate + correction on overtakes.
    const ot1 = JSON.parse(
      session.ingest("overtakes", {
        session_key: 11299,
        date: ts,
        overtaking_driver_number: driverA.number,
        overtaken_driver_number: driverB.number,
        position: 4,
      }) as string,
    );
    const ot2 = JSON.parse(
      session.ingest("overtakes", {
        session_key: 11299,
        date: ts,
        overtaking_driver_number: driverA.number,
        overtaken_driver_number: driverB.number,
        position: 3,
      }) as string,
    );
    expect(ot1.delta.overtakes[0].id).toBe(ot2.delta.overtakes[0].id);
    send(ot1);
    send(ot2);

    // Duplicate + correction on team_radio (both same timestamp and same recordingUrl with shifted timestamp).
    const url = "https://livetiming.formula1.com/static/radio_01.mp3";
    const rad1 = JSON.parse(
      session.ingest("team_radio", { session_key: 11299, date: ts, driver_number: driverA.number, recording_url: url }) as string,
    );
    const rad2 = JSON.parse(
      session.ingest("team_radio", {
        session_key: 11299,
        date: new Date(1052 * 1000).toISOString(),
        driver_number: driverA.number,
        recording_url: url,
      }) as string,
    );
    expect(rad1.delta.teamRadio[0].id).toBe(rad2.delta.teamRadio[0].id);
    send(rad1);
    send(rad2);

    // Upstream ID preservation on correction even if timestamp changes.
    const rcUp1 = JSON.parse(
      session.ingest("race_control", { id: "fia-99", session_key: 11299, date: new Date(1060 * 1000).toISOString(), message: "Draft" }) as string,
    );
    const rcUp2 = JSON.parse(
      session.ingest("race_control", { id: "fia-99", session_key: 11299, date: new Date(1061 * 1000).toISOString(), message: "Final" }) as string,
    );
    expect(rcUp1.delta.raceControl[0].id).toBe(rcUp2.delta.raceControl[0].id);
    send(rcUp1);
    send(rcUp2);

    // Reconnect snapshot has identical IDs and zero duplicates.
    const snapshot = JSON.parse(session.eventFrame).extras;
    expect(snapshot.raceControl).toHaveLength(2);
    expect(snapshot.raceControl[0].id).toBe(rc1.delta.raceControl[0].id);
    expect(snapshot.raceControl[0].flag).toBe("DOUBLE YELLOW");
    expect(snapshot.raceControl[1].message).toBe("Final");
    expect(snapshot.overtakes).toHaveLength(1);
    expect(snapshot.overtakes[0].position).toBe(3);
    expect(snapshot.teamRadio).toHaveLength(1);

    // LiveReplay state also has zero duplicates after delta merges.
    send({ fix: validFix({ seq: 1, time: 100 }), first: 0, delay: 0.25 });
    replay.sample(100);
    expect(replay.extras?.raceControl).toHaveLength(2);
    expect(replay.extras?.overtakes).toHaveLength(1);
    expect(replay.extras?.overtakes[0].position).toBe(3);
    expect(replay.extras?.teamRadio).toHaveLength(1);
    replay.dispose();
  });

  test("#85: reconnect history trims and selects fresh snapshot windows against the global cross-driver time watermark", () => {
    const broadcast = new Broadcast();
    // Driver A arrives at t=200.
    broadcast.push(validFix({ seq: 1, number: driverA.number, time: 200 }));
    // Delayed Driver B arrives at t=100 (> 60s behind global watermark 200 -> must not be retained).
    broadcast.push(validFix({ seq: 2, number: driverB.number, time: 100 }));
    // Delayed Driver B arrives at t=180 (within 60s of 200, retained for cursor resume, NOT fresh 3s snapshot).
    broadcast.push(validFix({ seq: 3, number: driverB.number, time: 180 }));

    // Fresh subscriber (after=0) receives ONLY fixes within [watermark - 3, watermark] = [197, 200].
    const fresh: number[] = [];
    broadcast.subscribe(
      {
        send: (body) => fresh.push(decodeFix(body as ArrayBuffer).time),
        close() {},
        busy: () => false,
        ping() {},
      },
      0,
    );
    expect(fresh).toEqual([200]);

    // Advance Driver A to t=250 (cutoff = 190): out-of-order t=180 (sitting after t=200!) MUST be trimmed!
    broadcast.push(validFix({ seq: 4, number: driverA.number, time: 250 }));
    const resumed: number[] = [];
    broadcast.subscribe(
      {
        send: (body) => resumed.push(decodeFix(body as ArrayBuffer).time),
        close() {},
        busy: () => false,
        ping() {},
      },
      1,
    );
    expect(resumed).toEqual([250]);
    expect(broadcast.historySize).toBe(2);
  });

  test("#87: live bootstrap skips previous-session lookup when meetingKey is missing or invalid", async () => {
    const raceStart = Date.parse("2026-09-06T13:00:00Z") / 1000;
    const nowMs = (raceStart + 600) * 1000;
    const raceLocations = buildTrackLocationLap(200, driverA.number, raceStart + 100, 80);
    const urls: string[] = [];

    for (const badMeetingKey of [undefined, 0, -1]) {
      urls.length = 0;
      const session = await bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: (async (input: string | URL | Request) => {
          const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          urls.push(raw);
          const url = new URL(raw);
          const ep = url.pathname.replace(/^\/v1\//, "");
          if (ep === "sessions") {
            expect(url.searchParams.has("meeting_key")).toBe(false);
            return jsonResponse([
              {
                session_key: 200,
                ...(badMeetingKey !== undefined ? { meeting_key: badMeetingKey } : {}),
                year: 2026,
                session_name: "Race",
                circuit_short_name: "Monza",
                date_start: new Date(raceStart * 1000).toISOString(),
                date_end: new Date((raceStart + 7200) * 1000).toISOString(),
              },
            ]);
          }
          if (ep === "drivers") {
            return jsonResponse([
              {
                session_key: 200,
                driver_number: driverA.number,
                name_acronym: driverA.id,
                full_name: driverA.name,
                team_colour: "3671C6",
              },
            ]);
          }
          if (ep === "laps") {
            return jsonResponse([
              {
                session_key: 200,
                driver_number: driverA.number,
                lap_number: 2,
                date_start: new Date((raceStart + 100) * 1000).toISOString(),
                lap_duration: 80,
                is_pit_out_lap: false,
              },
            ]);
          }
          if (ep === "location") return jsonResponse(raceLocations);
          if (ep === "position") {
            return jsonResponse([
              { session_key: 200, driver_number: driverA.number, date: new Date((raceStart + 5) * 1000).toISOString(), position: 1 },
            ]);
          }
          return jsonResponse([]);
        }) as typeof fetch,
      });
      expect(session.race.sessionKey).toBe(200);
      expect(urls.some((u) => u.includes("meeting_key"))).toBe(false);
    }
  });

  test("#88: slow client outbox coalesces poses at byte threshold and closes when non-droppable bytes exceed ceiling", () => {
    // 1) Droppable poses coalesce when crossing coalesceBytes (< 5s, < 10,000 msgs) and client stays open.
    const now = 0;
    let busy = true;
    const b1 = new Broadcast(() => now, { coalesceBytes: 500, maxBytes: 4000 });
    const delivered: number[] = [];
    let closed1 = false;
    const c1 = {
      send: (_: string | ArrayBuffer, seq?: number) => delivered.push(seq!),
      close: () => {
        closed1 = true;
      },
      busy: () => busy,
      ping() {},
    };
    b1.subscribe(c1, 0);
    // 10 poses * 108 bytes = 1080 bytes > 500 bytes coalesce threshold.
    for (let i = 1; i <= 10; i++) {
      b1.push(validFix({ seq: i, number: i % 2 ? driverA.number : driverB.number, time: i }));
    }
    expect(closed1).toBe(false);
    busy = false;
    b1.flush(c1);
    expect(delivered).toEqual([9, 10]);

    // 2) Non-droppable event strings crossing real OUTBOX_MAX_BYTES (< 256 msgs, < 5s) close and evict client.
    const b2 = new Broadcast(() => now);
    let closed2 = false;
    const c2 = {
      send() {},
      close: () => {
        closed2 = true;
      },
      busy: () => true,
      ping() {},
    };
    b2.subscribe(c2, 0);
    const bigEvent = "E".repeat(64 * 1024); // 64 KB each -> ~33 events exceed 2 MB well before 256 count!
    for (let i = 0; i < 40 && !closed2; i++) b2.event(bigEvent);
    expect(closed2).toBe(true);
    expect(b2.count).toBe(0);
    expect(OUTBOX_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  test("#89: wire numeric domains are validated before encoding, decoding, and session retention", () => {
    expect(isValidFix(validFix())).toBe(true);
    for (const bad of [
      { position: 2.5 },
      { position: 0 },
      { position: 25 },
      { position: 256 },
      { position: 257 },
      { x: 1e40 },
      { z: -1e40 },
      { y: Number.NaN },
      { number: 0 },
      { number: -1 },
      { number: 1.5 },
      { lap: 0 },
      { distance: -1 },
      { rpm: 100.5 },
      { gear: 200 },
      { seq: -1 },
    ] as Partial<Fix>[]) {
      const candidate = validFix(bad);
      expect(isValidFix(candidate)).toBe(false);
      expect(() => encodeFix(candidate)).toThrow();
    }

    // Corrupt raw binary frame with Int8 position=0 (what 256 used to wrap to) or 25 is rejected on decodeFix.
    const raw = encodeFix(validFix({ position: 1 }));
    expect(raw.byteLength).toBe(fixBytes);
    new DataView(raw).setInt8(16 + 64 + Field.position, 0);
    expect(() => decodeFix(raw)).toThrow();
    new DataView(raw).setInt8(16 + 64 + Field.position, 25);
    expect(() => decodeFix(raw)).toThrow();

    // Session rejects corrupt positions without overwriting valid prior position, and rejects Float32-overflow poses.
    const session = new Session({ dateStart: 1000, sessionKey: 11299 } as Row, [driverA], track, {
      rms: 0,
      point: (p) => ({
        longitude: track.origin.lon + p.x / track.origin.lonMetersPerDeg,
        latitude: track.origin.lat + p.y / track.origin.latMetersPerDeg,
      }),
    });
    const ts = (s: number) => new Date((1000 + s) * 1000).toISOString();
    session.ingest("position", { session_key: 11299, driver_number: driverA.number, date: ts(1), position: 3 });
    session.ingest("position", { session_key: 11299, driver_number: driverA.number, date: ts(2), position: 2.5 });
    session.ingest("position", { session_key: 11299, driver_number: driverA.number, date: ts(3), position: 257 });
    // Overflow coordinate is dropped cleanly.
    expect(
      session.ingest("location", { session_key: 11299, driver_number: driverA.number, date: ts(4), x: 1e40, y: 10 }),
    ).toBeUndefined();
    // Valid coordinate still has prior valid position=3!
    const okFix = session.ingest("location", {
      session_key: 11299,
      driver_number: driverA.number,
      date: ts(5),
      x: 10,
      y: 20,
    }) as Fix;
    expect(okFix).toBeDefined();
    expect(okFix.position).toBe(3);
    expect(decodeFix(encodeFix(okFix)).position).toBe(3);
  });

  test("#90: a valid concurrent viewer retries with its own token instead of inheriting another viewer's REST denial", async () => {
    const nowSec = Date.now() / 1000;
    const session = new Session(
      { dateStart: nowSec - 60, dateEnd: nowSec + 3600, sessionKey: 11299 } as Row,
      [driverA],
      track,
      { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) },
    );
    let rejectFirstBootstrap!: (error: Error) => void;
    let firstStarted!: () => void;
    const firstBootstrapStarted = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const bootstrapTokens: string[] = [];
    let disconnect!: () => void;

    const hub = new LiveRaceHub({}, {} as RelayEnv, {
      authenticate: async () => ({
        subscribe(_next, onClose) {
          disconnect = onClose;
        },
        close() {},
      }),
      trackFor: async () => track,
      bootstrap: async (token) => {
        bootstrapTokens.push(token);
        if (token === "bad-rest-a") {
          firstStarted();
          await new Promise<void>((_, reject) => {
            rejectFirstBootstrap = reject;
          });
        }
        if (token === "bad-rest-c") throw new Denied();
        return session;
      },
      upgrade: () => {
        throw Error("unused");
      },
    });

    const url = "https://stint.test/stint/api/live/v1/stream?circuit=monza";
    const post = (token: string) =>
      hub.fetch(new Request(url, { method: "POST", headers: { Authorization: "Bearer " + token } }));

    // Viewer A starts cold bootstrap; Viewer B joins concurrently while A's bootstrap is in flight.
    const reqA = post("bad-rest-a");
    await firstBootstrapStarted;
    const reqB = post("good-rest-b");
    await new Promise((r) => setTimeout(r, 5));
    // Now Viewer A's REST call fails with Denied!
    rejectFirstBootstrap(new Denied());

    const [resA, resB] = await Promise.all([reqA, reqB]);
    expect(resA.status).toBe(401);
    expect(resB.status).toBe(200);
    expect(bootstrapTokens).toEqual(["bad-rest-a", "good-rest-b"]);

    disconnect();
    await resB.body!.cancel();

    // If a viewer's OWN token fails REST with Denied, it still receives 401 without looping.
    const resC = await post("bad-rest-c");
    expect(resC.status).toBe(401);
    expect(bootstrapTokens).toEqual(["bad-rest-a", "good-rest-b", "bad-rest-c"]);
  });

  test("#104: live calibration filters implausible durations first and iterates past the first three laps until alignment succeeds", async () => {
    const raceStart = Date.parse("2026-09-06T13:00:00Z") / 1000;
    const nowMs = (raceStart + 600) * 1000;
    const goodLocations = buildTrackLocationLap(200, driverB.number, raceStart + 400, 82);
    const queriedDrivers: string[] = [];

    const session = await bootstrap("tok", circuit, track, {
      now: () => nowMs,
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const ep = url.pathname.replace(/^\/v1\//, "");
        if (ep === "sessions") {
          return jsonResponse([
            {
              session_key: 200,
              year: 2026,
              session_name: "Race",
              circuit_short_name: "Monza",
              date_start: new Date(raceStart * 1000).toISOString(),
              date_end: new Date((raceStart + 7200) * 1000).toISOString(),
            },
          ]);
        }
        if (ep === "drivers") {
          return jsonResponse([
            {
              session_key: 200,
              driver_number: driverA.number,
              name_acronym: driverA.id,
              full_name: driverA.name,
              team_colour: "3671C6",
            },
            {
              session_key: 200,
              driver_number: driverB.number,
              name_acronym: driverB.id,
              full_name: driverB.name,
              team_colour: "E80020",
            },
          ]);
        }
        if (ep === "laps") {
          return jsonResponse([
            // 3 corrupt short laps that previously stole all 3 shortlist slots!
            { session_key: 200, driver_number: driverA.number, lap_number: 2, date_start: new Date((raceStart + 10) * 1000).toISOString(), lap_duration: 0.5 },
            { session_key: 200, driver_number: driverA.number, lap_number: 3, date_start: new Date((raceStart + 20) * 1000).toISOString(), lap_duration: 2.0 },
            { session_key: 200, driver_number: driverA.number, lap_number: 4, date_start: new Date((raceStart + 30) * 1000).toISOString(), lap_duration: 5.0 },
            // 3 plausible laps with missing/empty telemetry on driverA (75, 76, 77s)...
            { session_key: 200, driver_number: driverA.number, lap_number: 5, date_start: new Date((raceStart + 100) * 1000).toISOString(), lap_duration: 75 },
            { session_key: 200, driver_number: driverA.number, lap_number: 6, date_start: new Date((raceStart + 200) * 1000).toISOString(), lap_duration: 76 },
            { session_key: 200, driver_number: driverA.number, lap_number: 7, date_start: new Date((raceStart + 300) * 1000).toISOString(), lap_duration: 77 },
            // ...followed by the 4th plausible lap (82s) on driverB with valid full-circuit telemetry!
            { session_key: 200, driver_number: driverB.number, lap_number: 5, date_start: new Date((raceStart + 400) * 1000).toISOString(), lap_duration: 82 },
          ]);
        }
        if (ep === "location") {
          const dn = url.searchParams.get("driver_number")!;
          queriedDrivers.push(dn);
          return jsonResponse(dn === String(driverB.number) ? goodLocations : []);
        }
        if (ep === "position") {
          return jsonResponse([
            { session_key: 200, driver_number: driverA.number, date: new Date((raceStart + 5) * 1000).toISOString(), position: 1 },
            { session_key: 200, driver_number: driverB.number, date: new Date((raceStart + 5) * 1000).toISOString(), position: 2 },
          ]);
        }
        return jsonResponse([]);
      }) as typeof fetch,
    });

    expect(session.race.sessionKey).toBe(200);
    // Corrupt short durations were never queried, and calibration moved past failed fastest laps to succeed!
    expect(queriedDrivers).toContain(String(driverB.number));
    expect(queriedDrivers.length).toBeLessThanOrEqual(4);
  });

  test("#54 (closure): bootstrap query() rejects omitted, null, non-safe-integer, or mismatched session_key and driver_number loudly", async () => {
    const raceStart = Date.parse("2026-09-06T13:00:00Z") / 1000;
    const nowMs = (raceStart + 600) * 1000;
    const goodLocationsA = buildTrackLocationLap(200, driverA.number, raceStart + 100, 80);
    const goodLocationsB = buildTrackLocationLap(200, driverB.number, raceStart + 200, 82);

    const makeFetch = (override: Partial<Record<string, (url: URL) => Response>> = {}): typeof fetch =>
      (async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const ep = url.pathname.replace(/^\/v1\//, "");
        if (override[ep]) return override[ep]!(url);
        if (ep === "sessions") {
          return jsonResponse([
            {
              session_key: 200,
              year: 2026,
              session_name: "Race",
              circuit_short_name: "Monza",
              date_start: new Date(raceStart * 1000).toISOString(),
              date_end: new Date((raceStart + 7200) * 1000).toISOString(),
            },
          ]);
        }
        if (ep === "drivers") {
          return jsonResponse([
            {
              session_key: 200,
              driver_number: driverA.number,
              name_acronym: driverA.id,
              full_name: driverA.name,
              team_colour: "3671C6",
            },
            {
              session_key: 200,
              driver_number: driverB.number,
              name_acronym: driverB.id,
              full_name: driverB.name,
              team_colour: "E80020",
            },
          ]);
        }
        if (ep === "laps") {
          return jsonResponse([
            {
              session_key: 200,
              driver_number: driverA.number,
              lap_number: 2,
              date_start: new Date((raceStart + 100) * 1000).toISOString(),
              lap_duration: 80,
            },
            {
              session_key: 200,
              driver_number: driverB.number,
              lap_number: 2,
              date_start: new Date((raceStart + 200) * 1000).toISOString(),
              lap_duration: 82,
            },
          ]);
        }
        if (ep === "location") {
          return jsonResponse(url.searchParams.get("driver_number") === String(driverA.number) ? goodLocationsA : goodLocationsB);
        }
        if (ep === "position") {
          return jsonResponse([
            { session_key: 200, driver_number: driverA.number, date: new Date((raceStart + 5) * 1000).toISOString(), position: 1 },
          ]);
        }
        if (ep === "race_control") {
          return jsonResponse([
            { session_key: 200, date: new Date(raceStart * 1000).toISOString(), flag: "GREEN", message: "GREEN LIGHT" },
          ]);
        }
        return jsonResponse([]);
      }) as typeof fetch;

    // 1) Omitted session_key on drivers -> throws loudly
    await expect(
      bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: makeFetch({
          drivers: () => jsonResponse([{ driver_number: driverA.number, name_acronym: driverA.id, full_name: driverA.name }]),
        }),
      }),
    ).rejects.toThrow(/session or driver/i);

    // 2) Null / non-safe-integer / string / mismatched session_key on position or race_control -> throws loudly
    for (const badSession of [null, 200.5, "200", 999]) {
      await expect(
        bootstrap("tok", circuit, track, {
          now: () => nowMs,
          fetch: makeFetch({
            race_control: () =>
              jsonResponse([
                {
                  session_key: badSession,
                  date: new Date(raceStart * 1000).toISOString(),
                  flag: "GREEN",
                  message: "GREEN LIGHT",
                },
              ]),
          }),
        }),
      ).rejects.toThrow(/session or driver/i);
    }

    // 3) Semantically empty raw object [{}] or [null] on scoped endpoint -> throws instead of silently dropping
    await expect(
      bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: makeFetch({ race_control: () => jsonResponse([{}]) }),
      }),
    ).rejects.toThrow(/session or driver/i);
    await expect(
      bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: makeFetch({ race_control: () => jsonResponse([null]) }),
      }),
    ).rejects.toThrow(/session or driver/i);

    // 4) Calibration location with omitted, null, non-safe-integer, or mismatched driver_number -> throws loudly
    // even though driverB has a valid second calibration lap!
    for (const mutate of [
      (r: Record<string, unknown>) => {
        const copy = { ...r };
        delete copy.driver_number;
        return copy;
      },
      (r: Record<string, unknown>) => ({ ...r, driver_number: null }),
      (r: Record<string, unknown>) => ({ ...r, driver_number: driverA.number + 0.5 }),
      (r: Record<string, unknown>) => ({ ...r, driver_number: driverB.number }),
    ]) {
      await expect(
        bootstrap("tok", circuit, track, {
          now: () => nowMs,
          fetch: makeFetch({
            location: (url) =>
              jsonResponse(
                url.searchParams.get("driver_number") === String(driverA.number)
                  ? goodLocationsA.map(mutate)
                  : goodLocationsB,
              ),
          }),
        }),
      ).rejects.toThrow(/session or driver/i);
    }

    // 5) Optional scoped endpoint (weather) returning another session's data -> throws loudly instead of silently dropping
    await expect(
      bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: makeFetch({
          weather: () =>
            jsonResponse([
              { session_key: 999, date: new Date(raceStart * 1000).toISOString(), air_temperature: 25, track_temperature: 40 },
            ]),
        }),
      }),
    ).rejects.toThrow(/session or driver/i);
  });

  test("#64 (closure): bootstrap rejects non-OpenF1 404s and non-empty all-malformed required bootstrap endpoints", async () => {
    const raceStart = Date.parse("2026-09-06T13:00:00Z") / 1000;
    const nowMs = (raceStart + 600) * 1000;
    const raceLocations = buildTrackLocationLap(200, driverA.number, raceStart + 100, 80);

    const makeFetch = (override: Partial<Record<string, () => Response>> = {}): typeof fetch => {
      let lapsCalls = 0;
      return (async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const ep = url.pathname.replace(/^\/v1\//, "");
        if (ep === "laps") {
          lapsCalls++;
          // First laps call is for calibration; second laps call is the required race snapshot.
          if (lapsCalls > 1 && override["laps:snapshot"]) return override["laps:snapshot"]!();
        }
        if (override[ep]) return override[ep]!();
        if (ep === "sessions") {
          return jsonResponse([
            {
              session_key: 200,
              year: 2026,
              session_name: "Race",
              circuit_short_name: "Monza",
              date_start: new Date(raceStart * 1000).toISOString(),
              date_end: new Date((raceStart + 7200) * 1000).toISOString(),
            },
          ]);
        }
        if (ep === "drivers") {
          return jsonResponse([
            {
              session_key: 200,
              driver_number: driverA.number,
              name_acronym: driverA.id,
              full_name: driverA.name,
              team_colour: "3671C6",
            },
          ]);
        }
        if (ep === "laps") {
          return jsonResponse([
            {
              session_key: 200,
              driver_number: driverA.number,
              lap_number: 2,
              date_start: new Date((raceStart + 100) * 1000).toISOString(),
              lap_duration: 80,
            },
          ]);
        }
        if (ep === "location") return jsonResponse(raceLocations);
        if (ep === "position") {
          return jsonResponse([
            { session_key: 200, driver_number: driverA.number, date: new Date((raceStart + 5) * 1000).toISOString(), position: 1 },
          ]);
        }
        if (ep === "race_control") {
          return jsonResponse([
            { session_key: 200, date: new Date(raceStart * 1000).toISOString(), flag: "GREEN", message: "GREEN LIGHT" },
          ]);
        }
        return jsonResponse([]);
      }) as typeof fetch;
    };

    // 1) OpenF1's canonical 404 {"detail":"No results found."} (including case-insensitive) IS treated as [].
    const ok404 = await bootstrap("tok", circuit, track, {
      now: () => nowMs,
      fetch: makeFetch({
        "laps:snapshot": () => jsonResponse({ detail: "No results found." }, 404),
        race_control: () => jsonResponse({ detail: "no results found." }, 404),
      }),
    });
    expect(ok404.race.sessionKey).toBe(200);

    // 2) Arbitrary HTTP 404s (wrong detail, HTML, empty body) MUST NOT become [] and MUST throw loudly!
    for (const bad404 of [
      () => jsonResponse({ detail: "Not Found" }, 404),
      () => new Response("<html>404 Not Found</html>", { status: 404, headers: { "Content-Type": "text/html" } }),
      () => new Response("", { status: 404 }),
    ]) {
      await expect(
        bootstrap("tok", circuit, track, {
          now: () => nowMs,
          fetch: makeFetch({ race_control: bad404 }),
        }),
      ).rejects.toThrow();
      await expect(
        bootstrap("tok", circuit, track, {
          now: () => nowMs,
          fetch: makeFetch({ "laps:snapshot": bad404 }),
        }),
      ).rejects.toThrow();
    }

    // 3) Non-empty raw JSON array on required endpoints where ALL rows decode as malformed -> throws loudly!
    await expect(
      bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: makeFetch({
          "laps:snapshot": () => jsonResponse([{ session_key: 200, driver_number: driverA.number, lap_number: 0 }]),
        }),
      }),
    ).rejects.toThrow(/Invalid OpenF1 laps/i);

    await expect(
      bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: makeFetch({
          race_control: () => jsonResponse([{ session_key: 200, date: "not-a-date", flag: "RED", message: "RED FLAG" }]),
        }),
      }),
    ).rejects.toThrow(/Invalid OpenF1 race_control/i);

    await expect(
      bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: makeFetch({
          race_control: () => jsonResponse([{ session_key: 200, date: new Date(raceStart * 1000).toISOString() }]),
        }),
      }),
    ).rejects.toThrow(/Invalid OpenF1 race_control/i);

    await expect(
      bootstrap("tok", circuit, track, {
        now: () => nowMs,
        fetch: makeFetch({
          position: () => jsonResponse([{ session_key: 200, driver_number: driverA.number, date: "bad-date", position: 1 }]),
        }),
      }),
    ).rejects.toThrow(/Invalid OpenF1 position/i);
  });

  test("#70 (closure): .015Z millisecond timestamps with float64 residuals remain reachable at the live edge in MQTT and bootstrap paths", () => {
    // Realistic 2026 epoch start where ISO .015Z subtraction yields 59.015000104904175!
    const raceStart = Date.parse("2026-09-06T13:00:00.000Z") / 1000;
    const fix59Iso = "2026-09-06T13:00:59.015Z";
    const res70Iso = "2026-09-06T13:01:10.015Z";
    expect(Date.parse(fix59Iso) / 1000 - raceStart).not.toBe(59.015);
    expect(Date.parse(res70Iso) / 1000 - raceStart).not.toBe(70.015);

    // Path A: MQTT session_result arriving after a .015Z location fix (both dated after fix and exact at fix).
    const sessionA = new Session({ dateStart: raceStart, sessionKey: 11299 } as Row, [driverA], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    const workerA = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replayA = new LiveReplay(track, workerA, () => {});
    const sendA = (data: unknown) => workerA.onmessage!(new MessageEvent("message", { data }));
    sendA(JSON.parse(sessionA.metadata));
    sendA(JSON.parse(sessionA.eventFrame));

    for (const iso of ["2026-09-06T13:00:01.015Z", "2026-09-06T13:00:30.015Z", fix59Iso]) {
      const f = sessionA.ingest("location", {
        session_key: 11299,
        driver_number: driverA.number,
        date: iso,
        x: 10,
        y: 20,
      }) as Fix;
      sendA({ fix: decodeFix(encodeFix(f)), first: 1.015, delay: 0.25 });
    }
    expect(replayA.duration).toBe(59.015);
    const playerA = new Player(circuit, track, replayA, replayA.sample(59.014999)!);
    playerA.seek(59.015);
    expect(playerA.clock.time).toBe(59.014999);
    expect(raceFinished(replayA, playerA.clock.time)).toBe(false);

    const lateWinA = JSON.parse(
      sessionA.ingest("session_result", {
        session_key: 11299,
        driver_number: driverA.number,
        date: res70Iso,
        position: 1,
        number_of_laps: 53,
        points: 25,
      }) as string,
    );
    expect(lateWinA.strategies[0].results[0].time).toBe(59.014999);
    sendA(lateWinA);
    expect(playerA.clock.time).toBeGreaterThanOrEqual(lateWinA.strategies[0].results[0].time);
    expect(raceFinished(replayA, playerA.clock.time)).toBe(true);
    expect(finalClassification(replayA, playerA.clock.time)[0]).toMatchObject({
      driverID: driverA.id,
      finishPosition: 1,
      points: 25,
    });
    expect(replayA.totalLaps).toBe(53);
    playerA.dispose();

    // Path B: Bootstrap session_result dated .015Z (ingested before any location fix), followed by poses stopping at 59.015Z.
    const sessionB = new Session({ dateStart: raceStart, sessionKey: 11299 } as Row, [driverA], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    sessionB.ingest("session_result", {
      session_key: 11299,
      driver_number: driverA.number,
      date: res70Iso,
      position: 1,
      number_of_laps: 53,
      points: 25,
    });
    const bootstrapFrame = JSON.parse(sessionB.eventFrame);
    expect(bootstrapFrame.strategies[0].results[0].time).toBe(70.015);

    const workerB = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replayB = new LiveReplay(track, workerB, () => {});
    const sendB = (data: unknown) => workerB.onmessage!(new MessageEvent("message", { data }));
    sendB(JSON.parse(sessionB.metadata));
    sendB(bootstrapFrame);
    sendB({ fix: validFix({ seq: 1, time: 1.015 }), first: 1.015, delay: 0.25 });
    sendB({ fix: validFix({ seq: 2, time: 59.015 }), first: 1.015, delay: 0.25 });
    expect(replayB.duration).toBe(70.015001);

    const playerB = new Player(circuit, track, replayB, replayB.sample(59.015)!);
    playerB.seek(999);
    expect(playerB.clock.time).toBe(70.015);
    expect(raceFinished(replayB, playerB.clock.time)).toBe(true);
    expect(finalClassification(replayB, playerB.clock.time)[0]).toMatchObject({ finishPosition: 1, points: 25 });
    expect(replayB.totalLaps).toBe(53);
    playerB.dispose();

    // Path C: Even if an unquantized float64 residual (70.015000104904175) reaches LiveReplay directly,
    // LiveReplay quantizes it to ReplayClock's microsecond grid so Player.seek() still reaches it.
    const workerC = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replayC = new LiveReplay(track, workerC, () => {});
    const sendC = (data: unknown) => workerC.onmessage!(new MessageEvent("message", { data }));
    sendC({ drivers: [driverA], session: 11299, epoch: "e-float" });
    sendC({
      extras: parseExtras({}),
      strategies: [
        {
          driverID: driverA.id,
          pitStops: [],
          stints: [],
          results: [
            {
              driverID: driverA.id,
              status: "finished",
              finishPosition: 1,
              lapsCompleted: 53,
              points: 25,
              time: Date.parse(res70Iso) / 1000 - raceStart,
            },
          ],
        },
      ],
    });
    sendC({ fix: validFix({ seq: 1, time: 1.015 }), first: 1.015, delay: 0.25 });
    sendC({ fix: validFix({ seq: 2, time: 59.015 }), first: 1.015, delay: 0.25 });
    const playerC = new Player(circuit, track, replayC, replayC.sample(59.015)!);
    playerC.seek(999);
    expect(playerC.clock.time).toBe(70.015);
    expect(raceFinished(replayC, playerC.clock.time)).toBe(true);
    expect(finalClassification(replayC, playerC.clock.time)[0]).toMatchObject({ finishPosition: 1, points: 25 });
    playerC.dispose();
  });

  test("#84 (closure): bootstrap preserves upstream external IDs and MQTT reconciles ID-less bootstrap rows in place", async () => {
    const raceStart = Date.parse("2026-09-06T13:00:00Z") / 1000;
    const nowMs = (raceStart + 600) * 1000;
    const raceLocations = buildTrackLocationLap(200, driverA.number, raceStart + 100, 80);
    const ts = (offset: number) => new Date((raceStart + offset) * 1000).toISOString();
    const radioUrlWithId = "https://livetiming.formula1.com/static/radio_with_id.mp3";
    const radioUrlNoId = "https://livetiming.formula1.com/static/radio_no_id.mp3";

    const session = await bootstrap("tok", circuit, track, {
      now: () => nowMs,
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const ep = url.pathname.replace(/^\/v1\//, "");
        if (ep === "sessions") {
          return jsonResponse([
            {
              session_key: 200,
              year: 2026,
              session_name: "Race",
              circuit_short_name: "Monza",
              date_start: ts(0),
              date_end: ts(7200),
            },
          ]);
        }
        if (ep === "drivers") {
          return jsonResponse([
            { session_key: 200, driver_number: driverA.number, name_acronym: driverA.id, full_name: driverA.name, team_colour: "3671C6" },
            { session_key: 200, driver_number: driverB.number, name_acronym: driverB.id, full_name: driverB.name, team_colour: "E80020" },
          ]);
        }
        if (ep === "laps") {
          return jsonResponse([
            { session_key: 200, driver_number: driverA.number, lap_number: 2, date_start: ts(100), lap_duration: 80 },
          ]);
        }
        if (ep === "location") return jsonResponse(raceLocations);
        if (ep === "position") {
          return jsonResponse([
            { session_key: 200, driver_number: driverA.number, date: ts(5), position: 1 },
            { session_key: 200, driver_number: driverB.number, date: ts(5), position: 2 },
          ]);
        }
        if (ep === "race_control") {
          return jsonResponse([
            // Row 1 WITH upstream event_id
            { event_id: "rc-ext-1", session_key: 200, date: ts(10), category: "Flag", flag: "YELLOW", message: "Draft Yellow" },
            // Row 2 WITHOUT upstream ID (natural key only)
            { session_key: 200, date: ts(20), category: "Flag", scope: "Sector", sector: 2, flag: "YELLOW", message: "S2 Yellow" },
          ]);
        }
        if (ep === "overtakes") {
          return jsonResponse([
            // Row 1 WITH overtake_id
            { overtake_id: "ot-ext-1", session_key: 200, date: ts(30), overtaking_driver_number: driverA.number, overtaken_driver_number: driverB.number, position: 4 },
            // Row 2 WITHOUT upstream ID
            { session_key: 200, date: ts(40), overtaking_driver_number: driverB.number, overtaken_driver_number: driverA.number, position: 2 },
          ]);
        }
        if (ep === "team_radio") {
          return jsonResponse([
            // Row 1 WITH radio_id
            { radio_id: "rad-ext-1", session_key: 200, date: ts(50), driver_number: driverA.number, recording_url: radioUrlWithId },
            // Row 2 WITHOUT upstream ID
            { session_key: 200, date: ts(60), driver_number: driverB.number, recording_url: radioUrlNoId },
          ]);
        }
        return jsonResponse([]);
      }) as typeof fetch,
    });

    const worker = { postMessage() {}, terminate() {} } as unknown as Worker;
    const replay = new LiveReplay(track, worker, () => {});
    const send = (data: unknown) => worker.onmessage!(new MessageEvent("message", { data }));
    send(JSON.parse(session.metadata));
    const initialFrame = JSON.parse(session.eventFrame);
    send(initialFrame);

    const bootRcWithId = initialFrame.extras.raceControl[0].id;
    const bootRcNoId = initialFrame.extras.raceControl[1].id;
    const bootOtWithId = initialFrame.extras.overtakes[0].id;
    const bootOtNoId = initialFrame.extras.overtakes[1].id;
    const bootRadWithId = initialFrame.extras.teamRadio[0].id;
    const bootRadNoId = initialFrame.extras.teamRadio[1].id;

    // 1) MQTT updates for bootstrap rows that HAD upstream IDs (even with shifted timestamps!) keep identical IDs.
    const rcUp1 = JSON.parse(
      session.ingest("race_control", {
        event_id: "rc-ext-1",
        session_key: 200,
        date: ts(11),
        category: "Flag",
        flag: "DOUBLE YELLOW",
        message: "Final Double Yellow",
      }) as string,
    );
    expect(rcUp1.delta.raceControl[0].id).toBe(bootRcWithId);
    send(rcUp1);

    const otUp1 = JSON.parse(
      session.ingest("overtakes", {
        overtake_id: "ot-ext-1",
        session_key: 200,
        date: ts(31),
        overtaking_driver_number: driverA.number,
        overtaken_driver_number: driverB.number,
        position: 3,
      }) as string,
    );
    expect(otUp1.delta.overtakes[0].id).toBe(bootOtWithId);
    send(otUp1);

    const radUp1 = JSON.parse(
      session.ingest("team_radio", {
        radio_id: "rad-ext-1",
        session_key: 200,
        date: ts(51),
        driver_number: driverA.number,
        recording_url: radioUrlWithId,
      }) as string,
    );
    expect(radUp1.delta.teamRadio[0].id).toBe(bootRadWithId);
    send(radUp1);

    // 2) MQTT updates carrying NEW upstream IDs whose natural key (or team_radio remoteURL) matches
    // an already-ingested ID-less bootstrap row MUST reconcile in place using the bootstrap wire ID!
    const rcReconciled = JSON.parse(
      session.ingest("race_control", {
        message_id: "fia-200",
        session_key: 200,
        date: ts(20),
        category: "Flag",
        scope: "Sector",
        sector: 2,
        flag: "DOUBLE YELLOW",
        message: "S2 Double Yellow",
      }) as string,
    );
    expect(rcReconciled.delta.raceControl[0].id).toBe(bootRcNoId);
    send(rcReconciled);

    // A subsequent correction with the SAME message_id and a SHIFTED timestamp STILL resolves to bootRcNoId!
    const rcReconciledShifted = JSON.parse(
      session.ingest("race_control", {
        message_id: "fia-200",
        session_key: 200,
        date: ts(21),
        category: "Flag",
        scope: "Sector",
        sector: 2,
        flag: "CLEAR",
        message: "S2 Clear",
      }) as string,
    );
    expect(rcReconciledShifted.delta.raceControl[0].id).toBe(bootRcNoId);
    send(rcReconciledShifted);

    const otReconciled = JSON.parse(
      session.ingest("overtakes", {
        overtake_id: 777,
        session_key: 200,
        date: ts(40),
        overtaking_driver_number: driverB.number,
        overtaken_driver_number: driverA.number,
        position: 1,
      }) as string,
    );
    expect(otReconciled.delta.overtakes[0].id).toBe(bootOtNoId);
    send(otReconciled);

    const radReconciled = JSON.parse(
      session.ingest("team_radio", {
        radio_id: "rad-late-88",
        session_key: 200,
        date: ts(62), // shifted timestamp, same driver_number + remoteURL!
        driver_number: driverB.number,
        recording_url: radioUrlNoId,
      }) as string,
    );
    expect(radReconciled.delta.teamRadio[0].id).toBe(bootRadNoId);
    send(radReconciled);

    // 3) Distinct upstream IDs at the same timestamp are NOT conflated.
    const rcDistinct = JSON.parse(
      session.ingest("race_control", {
        message_id: "fia-distinct",
        session_key: 200,
        date: ts(20),
        category: "Flag",
        scope: "Sector",
        sector: 2,
        flag: "YELLOW",
        message: "Separate Event",
      }) as string,
    );
    expect(rcDistinct.delta.raceControl[0].id).not.toBe(bootRcNoId);
    send(rcDistinct);

    // Verify ZERO duplicates in Session snapshot AND in LiveReplay after mergeEvents().
    const finalSnapshot = JSON.parse(session.eventFrame).extras;
    expect(finalSnapshot.raceControl).toHaveLength(3);
    expect(finalSnapshot.overtakes).toHaveLength(2);
    expect(finalSnapshot.teamRadio).toHaveLength(2);
    expect(finalSnapshot.overtakes.find((o: { id: string }) => o.id === bootOtNoId).position).toBe(1);
    expect(finalSnapshot.raceControl.find((r: { id: string }) => r.id === bootRcNoId).message).toBe("S2 Clear");

    send({ fix: validFix({ seq: 1, time: 100 }), first: 0, delay: 0.25 });
    replay.sample(100);
    expect(replay.extras?.raceControl).toHaveLength(3);
    expect(replay.extras?.overtakes).toHaveLength(2);
    expect(replay.extras?.teamRadio).toHaveLength(2);
    expect(replay.extras?.teamRadio.find((r) => r.id === bootRadNoId)?.time).toBe(62);
    replay.dispose();
  });

  test("#86 (closure): ensureSequenceFloor shares concurrent load, recovers from transient errors, and gates emission behind durable seq blocks", async () => {
    const url = "https://stint.test/stint/api/live/v1/stream?circuit=monza";
    const nowSec = Date.now() / 1000;
    const makeSession = (epochId: string) =>
      new Session(
        { dateStart: nowSec - 60, dateEnd: nowSec + 3600, sessionKey: 100 } as Row,
        [driverA],
        track,
        { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) },
        epochId,
      );

    // 1) Concurrent cold-start callers share ONE storage.get("seq") and neither activates with floor=0.
    let releaseGet!: () => void;
    let getCalls = 0;
    const store1 = new Map<string, unknown>([["seq", 5000]]);
    let pub1!: Publication;
    let close1!: () => void;
    const ws1a = createFakeWs();
    const ws1b = createFakeWs();
    let wsIdx1 = 0;
    const hub1 = new LiveRaceHub(
      {
        storage: {
          async get<T>(key: string) {
            getCalls++;
            await new Promise<void>((resolve) => {
              releaseGet = resolve;
            });
            return store1.get(key) as T | undefined;
          },
          async put(key: string, value: unknown) {
            store1.set(key, value);
          },
        },
      },
      {} as RelayEnv,
      {
        authenticate: async () => ({
          subscribe(next, onClose) {
            pub1 = next;
            close1 = onClose;
          },
          close() {},
        }),
        trackFor: async () => track,
        bootstrap: async () => makeSession("concurrent-1"),
        upgrade: () => ({
          socket: (wsIdx1++ === 0 ? ws1a : ws1b).socket as unknown as WebSocket & { accept(): void },
          response: new Response(null),
        }),
      },
    );
    await hub1.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    await hub1.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    ws1a.socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ token: "a" }) }));
    ws1b.socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ token: "b" }) }));
    await new Promise((r) => setTimeout(r, 10));
    expect(getCalls).toBe(1);
    expect(ws1a.sent).toHaveLength(0);
    expect(ws1b.sent).toHaveLength(0);
    releaseGet();
    await new Promise((r) => setTimeout(r, 10));
    pub1("location", {
      session_key: 100,
      date: new Date((nowSec - 50) * 1000).toISOString(),
      driver_number: driverA.number,
      x: 10,
      y: 20,
    });
    const seq1a = decodeFix(ws1a.sent.find((m): m is ArrayBuffer => m instanceof ArrayBuffer)!).seq;
    const seq1b = decodeFix(ws1b.sent.find((m): m is ArrayBuffer => m instanceof ArrayBuffer)!).seq;
    expect(seq1a).toBe(5001);
    expect(seq1b).toBe(5001);
    close1();

    // 2) Transient storage.get("seq") error clears seqLoading instead of permanently latching floor=0.
    let failOnce = true;
    const store2 = new Map<string, unknown>([["seq", 8000]]);
    let pub2!: Publication;
    let close2!: () => void;
    const hub2 = new LiveRaceHub(
      {
        storage: {
          async get<T>(key: string) {
            if (failOnce) {
              failOnce = false;
              throw Error("transient DO read failure");
            }
            return store2.get(key) as T | undefined;
          },
          async put(key: string, value: unknown) {
            store2.set(key, value);
          },
        },
      },
      {} as RelayEnv,
      {
        authenticate: async () => ({
          subscribe(next, onClose) {
            pub2 = next;
            close2 = onClose;
          },
          close() {},
        }),
        trackFor: async () => track,
        bootstrap: async () => makeSession("retry-1"),
        upgrade: () => {
          throw Error("unused");
        },
      },
    );
    const firstTry = await hub2.fetch(
      new Request(url, { method: "POST", headers: { Authorization: "Bearer tok" } }),
    );
    expect(firstTry.status).toBe(503);
    const secondTry = await hub2.fetch(
      new Request(url, { method: "POST", headers: { Authorization: "Bearer tok" } }),
    );
    expect(secondTry.status).toBe(200);
    pub2("location", {
      session_key: 100,
      date: new Date((nowSec - 50) * 1000).toISOString(),
      driver_number: driverA.number,
      x: 10,
      y: 20,
    });
    const reader2 = secondTry.body!.getReader();
    let sseText = "";
    while (!sseText.includes("id: ")) sseText += new TextDecoder().decode((await reader2.read()).value);
    expect(sseText).toContain("id: 8001");
    close2();
    await reader2.cancel();

    // 3) Proactive block prefetch AND hard durability gate: never emit frames past persistedSeq before put() resolves!
    const store3 = new Map<string, unknown>();
    const putTargets: number[] = [];
    let releaseSecondPut!: () => void;
    let pub3!: Publication;
    let close3!: () => void;
    const ws3 = createFakeWs();
    const hub3 = new LiveRaceHub(
      {
        storage: {
          async get<T>(key: string) {
            return store3.get(key) as T | undefined;
          },
          async put(key: string, value: unknown) {
            putTargets.push(value as number);
            if (putTargets.length === 2) {
              await new Promise<void>((resolve) => {
                releaseSecondPut = resolve;
              });
            }
            store3.set(key, value);
          },
        },
      },
      {} as RelayEnv,
      {
        seqBlockSize: 4,
        authenticate: async () => ({
          subscribe(next, onClose) {
            pub3 = next;
            close3 = onClose;
          },
          close() {},
        }),
        trackFor: async () => track,
        bootstrap: async () => makeSession("block-1"),
        upgrade: () => ({ socket: ws3.socket as unknown as WebSocket & { accept(): void }, response: new Response(null) }),
      },
    );
    await hub3.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    ws3.socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ token: "tok" }) }));
    await new Promise((r) => setTimeout(r, 10));
    expect(putTargets).toEqual([4]);

    // Publish seq 1..4: emitted immediately; prefetch for block [5..8] starts proactively at seq 2!
    for (let i = 1; i <= 4; i++) {
      pub3("location", {
        session_key: 100,
        date: new Date((nowSec - 50 + i) * 1000).toISOString(),
        driver_number: driverA.number,
        x: 10,
        y: 20,
      });
    }
    const emittedSeqs = () => ws3.sent.filter((m): m is ArrayBuffer => m instanceof ArrayBuffer).map((b) => decodeFix(b).seq);
    expect(emittedSeqs()).toEqual([1, 2, 3, 4]);
    expect(putTargets).toEqual([4, 8]); // Prefetched ahead of exhaustion!

    // Publish seq 5 + a causal race_control delta while put(8) is still in flight -> MUST NOT emit past persistedSeq=4!
    pub3("location", {
      session_key: 100,
      date: new Date((nowSec - 45) * 1000).toISOString(),
      driver_number: driverA.number,
      x: 10,
      y: 20,
    });
    pub3("race_control", {
      session_key: 100,
      date: new Date((nowSec - 44) * 1000).toISOString(),
      flag: "YELLOW",
      message: "AFTER SEQ 5",
    });
    expect(emittedSeqs()).toEqual([1, 2, 3, 4]);
    expect(ws3.sent.some((m) => typeof m === "string" && m.includes("AFTER SEQ 5"))).toBe(false);

    // Once put(8) resolves, seq 5 AND the subsequent event flush in exact order!
    releaseSecondPut();
    await new Promise((r) => setTimeout(r, 10));
    expect(emittedSeqs()).toEqual([1, 2, 3, 4, 5]);
    const idxSeq5 = ws3.sent.findIndex((m) => m instanceof ArrayBuffer && decodeFix(m).seq === 5);
    const idxEvent = ws3.sent.findIndex((m) => typeof m === "string" && m.includes("AFTER SEQ 5"));
    expect(idxSeq5).toBeGreaterThan(-1);
    expect(idxEvent).toBeGreaterThan(idxSeq5);
    expect(store3.get("seq")).toBe(8);
    close3();
  });

  test("#88 (closure): acknowledgements=true WebSockets enforce bufferedAmount and unacked string event byte caps", async () => {
    const url = "https://stint.test/stint/api/live/v1/stream?circuit=monza";
    const nowSec = Date.now() / 1000;
    const payload = "X".repeat(8000);

    // Case 1: Slow acknowledgements=true socket whose bufferedAmount grows while < 32 pose frames are unacked.
    let pub1!: Publication;
    let close1!: () => void;
    const sent1: (string | ArrayBuffer)[] = [];
    let closed1 = false;
    const socket1 = Object.assign(new EventTarget(), {
      accept() {},
      bufferedAmount: 0,
      send(this: { bufferedAmount: number }, body: string | ArrayBuffer) {
        sent1.push(body);
        this.bufferedAmount += typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
      },
      close(this: EventTarget) {
        if (closed1) return;
        closed1 = true;
        this.dispatchEvent(new Event("close"));
      },
    });
    const session1 = new Session(
      { dateStart: nowSec - 60, dateEnd: nowSec + 3600, sessionKey: 11299 } as Row,
      [driverA],
      track,
      { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) },
    );
    const hub1 = new LiveRaceHub({}, {} as RelayEnv, {
      authenticate: async () => ({
        subscribe(next, onClose) {
          pub1 = next;
          close1 = onClose;
        },
        close() {},
      }),
      trackFor: async () => track,
      bootstrap: async () => session1,
      upgrade: () => ({ socket: socket1 as unknown as WebSocket & { accept(): void }, response: new Response(null) }),
    });
    await hub1.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    socket1.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ token: "tok", acknowledgements: true }) }),
    );
    await new Promise((r) => setTimeout(r, 10));

    // Only 2 pose frames unacked (<< 32), then flood 350 x ~8KB race_control string deltas.
    for (let i = 1; i <= 2; i++) {
      pub1("location", {
        session_key: 11299,
        date: new Date((nowSec - 50 + i) * 1000).toISOString(),
        driver_number: driverA.number,
        x: 10,
        y: 20,
      });
    }
    for (let i = 0; i < 350 && !closed1; i++) {
      pub1("race_control", {
        id: "flood-buf-" + i,
        session_key: 11299,
        date: new Date((nowSec - 40 + i * 0.01) * 1000).toISOString(),
        message: payload,
      });
    }
    expect(closed1).toBe(true);
    // Socket stopped accepting raw writes once bufferedAmount exceeded backpressure threshold!
    expect(sent1.length).toBeLessThan(20);
    close1();

    // Case 2: Edge runtime where socket.bufferedAmount stays 0 AND acknowledgements=true AND < 32 poses unacked.
    let pub2!: Publication;
    let close2!: () => void;
    const ws2 = createFakeWs(); // bufferedAmount always 0!
    const session2 = new Session(
      { dateStart: nowSec - 60, dateEnd: nowSec + 3600, sessionKey: 11299 } as Row,
      [driverA],
      track,
      { rms: 0, point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }) },
    );
    const hub2 = new LiveRaceHub({}, {} as RelayEnv, {
      authenticate: async () => ({
        subscribe(next, onClose) {
          pub2 = next;
          close2 = onClose;
        },
        close() {},
      }),
      trackFor: async () => track,
      bootstrap: async () => session2,
      upgrade: () => ({ socket: ws2.socket as unknown as WebSocket & { accept(): void }, response: new Response(null) }),
    });
    await hub2.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    ws2.socket.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ token: "tok", acknowledgements: true }) }),
    );
    await new Promise((r) => setTimeout(r, 10));

    // Zero poses unacked, flood 400 x ~8KB race_control string deltas -> triggers OUTBOX_COALESCE_BYTES then closes!
    for (let i = 0; i < 400 && !ws2.isClosed(); i++) {
      pub2("race_control", {
        id: "flood-edge-" + i,
        session_key: 11299,
        date: new Date((nowSec - 40 + i * 0.01) * 1000).toISOString(),
        message: payload,
      });
    }
    expect(ws2.isClosed()).toBe(true);
    // Bounded around OUTBOX_COALESCE_BYTES (~64 x 8KB = 512KB) before queueing + eviction!
    expect(ws2.sent.length).toBeLessThan(80);
    expect(OUTBOX_COALESCE_BYTES).toBe(512 * 1024);
    close2();
  });

  test("#104 (closure): orderCalibrationCandidates excludes dateStart <= 0 laps via isCalibrationLap before sorting", async () => {
    const raceStart = Date.parse("2026-09-06T13:00:00Z") / 1000;
    const nowMs = (raceStart + 600) * 1000;
    const goodLocations = buildTrackLocationLap(200, driverB.number, raceStart + 400, 82);
    const queriedDrivers: string[] = [];

    // 15 corrupt laps with dateStart === 0 (1970 epoch) or < 0 (1969) on 15 distinct fast drivers:
    // without isCalibrationLap's dateStart > 0 check, these 15 laps would burn all 12 MAX_CALIBRATION_PER_SESSION slots!
    const badEpochLaps = Array.from({ length: 15 }, (_, idx) => ({
      session_key: 200,
      driver_number: 50 + idx,
      lap_number: 2,
      date_start: idx % 2 === 0 ? "1970-01-01T00:00:00Z" : "1969-12-31T23:59:59Z",
      lap_duration: 25 + idx,
      is_pit_out_lap: false,
    }));

    const session = await bootstrap("tok", circuit, track, {
      now: () => nowMs,
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const ep = url.pathname.replace(/^\/v1\//, "");
        if (ep === "sessions") {
          return jsonResponse([
            {
              session_key: 200,
              year: 2026,
              session_name: "Race",
              circuit_short_name: "Monza",
              date_start: new Date(raceStart * 1000).toISOString(),
              date_end: new Date((raceStart + 7200) * 1000).toISOString(),
            },
          ]);
        }
        if (ep === "drivers") {
          return jsonResponse([
            { session_key: 200, driver_number: driverA.number, name_acronym: driverA.id, full_name: driverA.name, team_colour: "3671C6" },
            { session_key: 200, driver_number: driverB.number, name_acronym: driverB.id, full_name: driverB.name, team_colour: "E80020" },
          ]);
        }
        if (ep === "laps") {
          return jsonResponse([
            ...badEpochLaps,
            {
              session_key: 200,
              driver_number: driverB.number,
              lap_number: 2,
              date_start: new Date((raceStart + 400) * 1000).toISOString(),
              lap_duration: 82,
              is_pit_out_lap: false,
            },
          ]);
        }
        if (ep === "location") {
          const dn = url.searchParams.get("driver_number")!;
          queriedDrivers.push(dn);
          return jsonResponse(dn === String(driverB.number) ? goodLocations : []);
        }
        if (ep === "position") {
          return jsonResponse([
            { session_key: 200, driver_number: driverB.number, date: new Date((raceStart + 5) * 1000).toISOString(), position: 1 },
          ]);
        }
        return jsonResponse([]);
      }) as typeof fetch,
    });

    expect(session.race.sessionKey).toBe(200);
    // Every dateStart <= 0 lap was excluded before sorting; only driverB's valid lap was queried!
    expect(queriedDrivers).toEqual([String(driverB.number)]);
  });
});
