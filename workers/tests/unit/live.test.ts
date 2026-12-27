import { describe, expect, test } from "bun:test";
import { circuits, grid } from "@stint/replay-core/catalog";
import {
  backoff,
  decodeFix,
  encodeFix,
  Jitter,
  LiveRing,
  manualDelay,
  opacity,
  teleport,
  type Fix,
} from "@stint/replay-core/live/timeline";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { Broadcast, LiveRaceHub, routeLive, type RelayEnv } from "../../live-relay";
import { Denied, PacketReader, type Publication } from "../../live-relay/mqtt";
import { Session } from "../../live-relay/session";
import { Player } from "../../lib/player";
import type { Row } from "../../lib/sync/schema";
import { mergeEvents, type LiveReplay } from "../../lib/sync/live";

const track = buildCatalog().tracks.find((t) => t.id === "monza")!;
const circuit = circuits.find((c) => c.id === "monza")!;
const driver = grid[0];
const fix = (time: number, x = time * 10): Fix => ({
  time,
  x,
  seq: Math.round(100 * time),
  number: driver.number,
  y: 0,
  z: 10,
  yaw: 0,
  lap: 1,
  distance: time * 10,
  s: time * 10,
  speedKPH: 36,
  gear: 2,
  rpm: 4100,
  drs: false,
});
describe("Display clock", () => {
  for (const hz of [60, 120])
    test(hz + " Hz rendering publishes ten HUD samples per second and flushes deliberate controls", () => {
      const sample = (time: number) => ({ time, lap: 1, cars: [] });
      const replay = {
        source: "demo" as const,
        duration: 10,
        firstPlaybackTime: 0,
        sample,
        totalLaps: null,
        drivers: [driver],
        ensure: async () => {},
        dispose() {},
      };
      const player = new Player(circuit, track, replay, sample(0));
      const hud: number[] = [];
      player.notify = () => hud.push(player.getFrame().time);
      player.clock.play();
      for (let i = 0; i <= hz; i++) player.tick((i * 1000) / hz);
      expect(hud).toHaveLength(10);
      player.tick(1050);
      expect(player.getFrame().time).toBe(1.05);
      expect(hud.at(-1)).toBe(1);
      player.toggle();
      expect(hud.at(-1)).toBe(1.05);
      player.seek(3);
      expect(hud.at(-1)).toBe(3);
      player.rate(4);
      expect(hud).toHaveLength(13);
      player.toggle();
      player.tick(2000);
      player.tick(5000);
      expect(player.getFrame().time).toBe(4);
      player.dispose();
    });
});

describe("Live timing", () => {
  test("wire-v1 pose and telemetry round trip", () => {
    const data = encodeFix(fix(1.5));
    expect(data.byteLength).toBe(16 + 64 + 28);
    expect(new DataView(data).getFloat64(16 + 64, true)).toBe(1_500_000);
    expect(decodeFix(data)).toMatchObject(fix(1.5));
    expect(() => decodeFix(data.slice(0, 12))).toThrow();
  });
  test("frame-accurate rewind, stale hold, opacity and teleport safety", () => {
    const ring = new LiveRing();
    for (let i = 0; i <= 1000; i++) ring.push(fix(i));
    expect(ring.first).toBe(100);
    const at = (t: number) => ring.sample(t, [driver], track)!.cars[0];
    expect(at(100.5).x).toBeCloseTo(1005, 5);
    expect(ring.window(101.1)[0].time).toBe(101);
    expect(teleport(fix(1000), fix(1001, 0))).toBeTrue();
    ring.push(fix(1001, 0));
    expect(at(1000.8).x).toBe(10000);
    expect(at(1003).opacity).toBe(1);
    expect(at(1009).opacity).toBeCloseTo(0.35, 5);
    expect(opacity(5)).toBeCloseTo(0.675, 5);
  });
  test("30 s jitter, half-second delay resolution and exponential retry", () => {
    const jitter = new Jitter();
    jitter.record(1, 1);
    expect(jitter.delay).toBe(0.25);
    for (let i = 2; i <= 20; i++) jitter.record(i, 1 + (i - 1) * 1.3);
    expect(jitter.delay).toBeCloseTo(0.6, 5);
    jitter.record(21, 29);
    jitter.record(22, 32);
    expect(jitter.delay).toBe(1.5);
    for (let i = 23; i <= 60; i++) jitter.record(i, i + 10);
    expect(jitter.delay).toBe(0.25);
    expect([-1, 0.6, 1.3, 122].map(manualDelay)).toEqual([0, 0.5, 1.5, 120]);
    expect([0, 1, 2, 3, 4, 5, 6].map((i) => backoff(i, () => 0.5))).toEqual([
      500, 1000, 2000, 4000, 8000, 15000, 15000,
    ]);
  });
  test("live feed stalls suspend and resume the dual clock without losing play intent", () => {
    const replay = {
      source: "live",
      drivers: [driver],
      duration: 150,
      firstPlaybackTime: 0,
      delay: 0.25,
      stalled: false,
      sample: (time: number) => ({ time, lap: 1, cars: [] }),
      setDelay(this: { delay: number }, value: number) {
        this.delay = value;
      },
      dispose() {},
    } as unknown as LiveReplay;
    const player = new Player(circuit, track, replay, replay.sample(149.75)!);
    player.clock.play();
    player.tick(0);
    player.tick(100);
    expect(player.getFrame().time).toBeCloseTo(149.85, 5);
    replay.stalled = true;
    replay.onUpdate!();
    expect(player.buffering).toBeTrue();
    expect(player.clock.running).toBeFalse();
    replay.stalled = false;
    Object.assign(replay, { duration: 151 });
    replay.onUpdate!();
    expect(player.clock.running).toBeTrue();
    expect(player.clock.duration).toBe(151);
    player.syncLive(35);
    expect(player.clock.time).toBe(116);
    player.dispose();
  });
});

describe("Live relay", () => {
  test("only forwards same-origin requests to a configured hub", async () => {
    const env = {} as RelayEnv;
    const url = "https://stint.test/stint/api/live/v1/stream?circuit=monza";
    expect((await routeLive(new Request(url), env)).status).toBe(403);
    const headers = { Origin: "https://stint.test" };
    expect((await routeLive(new Request(url + "&token=invalid", { headers, method: "POST" }), env)).status).toBe(400);
    expect((await routeLive(new Request(url, { headers, method: "POST" }), env)).status).toBe(503);
  });
  test("parses split and coalesced MQTT packets", () => {
    const reader = new PacketReader(),
      messages: number[] = [];
    const emit = (code: number, body: Uint8Array) => messages.push(code, body.length);
    for (const part of [[32], [2, 0], [0, 48, 129], [1, ...new Array(129).fill(0), 208, 0]])
      reader.read(Uint8Array.from(part), emit);
    expect(messages).toEqual([32, 2, 48, 129, 208, 0]);
  });
  test("WebSocket and SSE share one subscription and resume at Last-Event-ID after per-user validation", async () => {
    const out: (string | ArrayBuffer)[] = [];
    const socket = Object.assign(new EventTarget(), {
      accept() {},
      send(body: string | ArrayBuffer) {
        out.push(body);
      },
      close(this: EventTarget) {
        this.dispatchEvent(new Event("close"));
      },
      bufferedAmount: 0,
    });
    let nextSocket = socket;
    let publish!: Publication,
      disconnect!: () => void,
      subscriptions = 0,
      verifications = 0;
    const race = { dateStart: 1000, dateEnd: Date.now() / 1000 + 60, sessionKey: 11299 } as Row;
    const session = new Session(race, [driver], track, {
      rms: 0,
      point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
    });
    const events = JSON.parse(session.eventFrame).extras;
    for (const sec of [1003, 1001]) {
      const value = session.ingest("race_control", {
        session_key: 11299,
        date: new Date(sec * 1000).toISOString(),
        flag: sec === 1001 ? "YELLOW" : "GREEN",
      });
      mergeEvents(events, JSON.parse(value as string).delta);
    }
    expect(events.raceControl.map((v: Row) => v.flag)).toEqual(["YELLOW", "GREEN"]);
    const hub = new LiveRaceHub({}, {} as RelayEnv, {
      authenticate: async (token) => {
        verifications++;
        if (token !== "access") throw new Denied();
        return {
          subscribe(next, close) {
            subscriptions++;
            publish = next;
            disconnect = close;
          },
          close() {},
        };
      },
      trackFor: async () => track,
      bootstrap: async () => session,
      upgrade: () => ({ socket: nextSocket as unknown as WebSocket & { accept(): void }, response: new Response(null) }),
    });
    const url = "https://stint.test/stint/api/live/v1/stream?circuit=monza";
    await hub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ token: "access", acknowledgements: true }) }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const second of [1001, 1002])
      publish("location", {
        session_key: 11299,
        date: new Date(second * 1000).toISOString(),
        driver_number: driver.number,
        x: 10,
        y: 20,
      });
    const frames = out.filter((x): x is ArrayBuffer => typeof x !== "string").map(decodeFix);
    expect(frames.map((f) => f.time)).toEqual([1, 2]);
    const post = (token: string) =>
      hub.fetch(
        new Request(url, {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Last-Event-ID": String(frames[0].seq) },
        }),
      );
    expect((await post("wrong")).status).toBe(401);
    const response = await post("access"),
      reader = response.body!.getReader();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    let text = "";
    while (!text.includes("id: ")) text += new TextDecoder().decode((await reader.read()).value);
    expect(text).not.toContain("access");
    expect(text).not.toContain("id: " + frames[0].seq);
    expect(text).toContain("id: " + frames[1].seq);
    // Hold the WebSocket acknowledgement while an SSE viewer drains
    // independently. No further publications are needed to unblock either.
    for (let second = 3; second <= 40; second++)
      publish("location", {
        session_key: 11299,
        date: new Date((1000 + second) * 1000).toISOString(),
        driver_number: driver.number,
        x: 10,
        y: 20,
      });
    const ws = () => out.filter((x): x is ArrayBuffer => typeof x !== "string").map(decodeFix);
    expect(ws()).toHaveLength(32);
    const ack = (seq: number) => socket.dispatchEvent(new MessageEvent("message", { data: "ack:" + seq }));
    ack(0);
    expect(ws()).toHaveLength(32);
    ack(ws()[7].seq);
    expect(ws()).toHaveLength(40);
    const expected = ws().map((f) => f.seq).slice(1);
    while (text.split("id: ").length - 1 < expected.length) {
      const item = await reader.read();
      expect(item.done).toBe(false);
      text += new TextDecoder().decode(item.value);
    }
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
    expect(ids).toEqual(expected);
    const poses = [...text.matchAll(/^data: ([A-Za-z0-9+/=]+)$/gm)].map((match) => {
      const data = Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0));
      return decodeFix(data.buffer).seq;
    });
    expect(poses).toEqual(ids);
    expect(text).not.toContain("access");

    // A WebSocket replacing the fallback stream resumes at the same cursor.
    const resumed: number[] = [];
    nextSocket = Object.assign(new EventTarget(), {
      accept() {}, bufferedAmount: 0,
      close() {},
      send(body: string | ArrayBuffer) {
        if (body instanceof ArrayBuffer) resumed.push(decodeFix(body).seq);
      },
    });
    await hub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
    nextSocket.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ token: "access", lastEventId: ids.at(-4), acknowledgements: true }),
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resumed).toEqual(ids.slice(-3));
    expect(subscriptions).toBe(1);
    expect(verifications).toBe(4);
    disconnect();
    await reader.cancel();
  });
  test("short backpressure and a fast reconnect retain every missing frame through five seconds", () => {
    let now = 0, busy = true;
    const fanout = new Broadcast(() => now);
    for (let i = 1; i <= 60; i++) fanout.push(fix(i));
    const ids: number[] = [];
    const client = { send: (_: unknown, seq?: number) => ids.push(seq!), ping() {}, close() {}, busy: () => busy };
    fanout.subscribe(client, 200);
    now = 5000;
    busy = false;
    fanout.flush(client);
    expect(ids).toEqual(Array.from({ length: 58 }, (_, i) => (i + 3) * 100));
    fanout.flush(client);
    expect(ids).toHaveLength(58);
  });

  test("over five seconds of pressure coalesces poses per driver and retains events in order", () => {
    let now = 0, busy = true;
    const fanout = new Broadcast(() => now);
    const out: (number | string)[] = [], fast: (number | string)[] = [];
    const viewer = (messages: (number | string)[], blocked: () => boolean) => ({
      send: (body: string | ArrayBuffer, seq?: number) => messages.push(seq ?? String(body)),
      ping() {}, close() {}, busy: blocked,
    });
    const slow = viewer(out, () => busy);
    fanout.subscribe(slow, 0);
    fanout.subscribe(viewer(fast, () => false), 0);
    fanout.push(fix(1));
    fanout.event("yellow");
    fanout.push({ ...fix(2), number: 99 });
    fanout.push(fix(3));
    now = 5001;
    fanout.event("green");
    fanout.push(fix(4));
    expect(out).toEqual([]);
    expect(fast).toEqual([100, "yellow", 200, 300, "green", 400]);
    busy = false;
    fanout.flush(slow);
    expect(out).toEqual(["yellow", 200, "green", 400]);
    fanout.push(fix(5));
    expect(out.at(-1)).toBe(500);
    fanout.remove(slow);
    fanout.push(fix(6));
    expect(out.at(-1)).toBe(500);
  });
});
