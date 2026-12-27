import { expect, test } from "bun:test";
import type { Track } from "@stint/replay-core/types";
import { authorizeLive, claimLive } from "../../lib/sync/access";
import { openLive } from "../../lib/sync/live";
import { OpenF1Client } from "../../lib/sync/client";
import { decode, matches } from "../../lib/sync/schema";
import { circuits } from "@stint/replay-core/catalog";
import { replayKey } from "@stint/replay-core/history/wire";
import { parseLink, routePath } from "../../lib/navigation";

const track = { id: "monza" } as Track;
const circuit = circuits.find((c) => c.id === track.id)!;
const fixture = () => {
  let closed = 0;
  const worker = {
    postMessage() {},
    terminate() {
      closed++;
    },
  } as unknown as Worker;
  const stage = new AbortController();
  const opening = openLive(track, stage.signal, worker);
  const send = worker.onmessage!.bind(worker);
  const error = worker.onerror!.bind(worker);
  const ready = () => {
    send(new MessageEvent("message", { data: { drivers: [{ number: 1 }] } }));
    send(new MessageEvent("message", { data: { fix: { number: 1, time: 10 }, first: 9, delay: 0.25 } }));
  };
  return { stage, opening, worker, ready, error, closed: () => closed };
};
test("only a dedicated worker receives the token before the original synchronous navigation", () => {
  const stage = new AbortController();
  const messages: unknown[] = [];
  let read!: () => Worker;
  let closed = 0;
  const worker = {
    postMessage(message: unknown) { messages.push(message); },
    terminate() { closed++; },
  } as unknown as Worker;
  const create = () => worker;
  authorizeLive("monza", "one", () => {
    expect(messages).toEqual([{ token: "one" }]);
    read = claimLive("monza", stage.signal);
  }, create);
  expect(() => claimLive("monza", stage.signal)).toThrow(/Settings/);
  expect(read()).toBe(worker);
  expect(read).toThrow(/expired/);
  expect(closed).toBe(0);
  authorizeLive("monza", "two", () => {
    read = claimLive("monza", stage.signal);
  }, create);
  stage.abort();
  expect(read).toThrow();
  expect(closed).toBe(1);
  const other = new AbortController();
  authorizeLive("monza", "unused", () => {}, create);
  expect(closed).toBe(2);
  expect(() => claimLive("monza", other.signal)).toThrow(/Settings/);
  authorizeLive("monza", "three", () => expect(() => claimLive("miami", other.signal)).toThrow(/Settings/), create);
  expect(closed).toBe(3);
  expect(() => claimLive("monza", other.signal)).toThrow(/Settings/);
});

test("aborted opening ignores already queued Worker success and error events", async () => {
  const f = fixture();
  f.stage.abort();
  f.ready();
  f.error(new ErrorEvent("error"));
  await expect(f.opening).rejects.toThrow();
  expect(f.closed()).toBe(1);
  expect(f.worker.onmessage).toBeNull();
});

test("navigation between successful opening and installation releases live worker and pending seeks", async () => {
  const f = fixture();
  f.ready();
  const replay = await f.opening;
  let calls = 0;
  replay.onUpdate = () => calls++;
  const seek = replay.ensure(3);
  f.stage.abort();
  f.ready();
  f.error(new ErrorEvent("error"));
  replay.dispose();
  await expect(seek).rejects.toThrow(/disconnected/);
  expect(f.closed()).toBe(1);
  expect(calls).toBe(0);
});

test("historical routes keep independent source and year, including earlier seasons without 2026 weekend dates", () => {
  const [race] = decode("sessions", [
    {
      year: 2025,
      session_key: 123,
      session_name: "Race",
      circuit_short_name: "Monza",
      date_start: "2025-09-07T13:00:00Z",
      date_end: "2025-09-07T15:00:00Z",
    },
  ]);
  expect(matches(race, circuit, 2025)).toBe(true);
  expect(matches({ ...race, year: 2024 }, circuit, 2024)).toBe(false);
  for (const year of [2024, 2025, 2026])
    for (const source of ["preview", "historical"] as const) {
      const route = parseLink(routePath({ kind: "race", circuit, year, source }));
      expect(route.source).toBe(source);
      expect(replayKey(route.circuit.id, route.year)).toBe(year === 2026 ? "monza" : year + "-monza");
    }
});

test("stale cached OpenF1 session or driver rows cannot be saved as the requested race", async () => {
  const bytes = (session_key: number, driver_number: number) =>
    new TextEncoder().encode(JSON.stringify([{ session_key, driver_number }])).buffer;
  let invalidated = 0,
    saves = 0;
  const client = new OpenF1Client(new AbortController().signal, {
    read: async () => bytes(333, 16),
    remove: async () => {
      invalidated++;
    },
    write: async () => {
      saves++;
    },
    fetch: async () => new Response(bytes(111, 1)),
  });
  await expect(client.get("drivers", { session_key: "111", driver_number: "16" })).rejects.toThrow(
    /session or driver/,
  );
  expect(invalidated).toBe(1);
  expect(saves).toBe(0);
});

test("downstream parse failure on a proxied response invalidates and retries once with x-stint-refresh", async () => {
  const seenRefresh: boolean[] = [];
  let removed = 0;
  let saved = 0;
  let now = 0;
  const client = new OpenF1Client(new AbortController().signal, {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    read: async () => undefined,
    remove: async () => {
      removed++;
    },
    write: async () => {
      saved++;
    },
    fetch: async (_url, init) => {
      const refresh = new Headers(init.headers).get("x-stint-refresh") === "1";
      seenRefresh.push(refresh);
      return refresh
        ? Response.json([{ session_key: 111, driver_number: 16 }])
        : new Response('[{"session_key":111,"driver_number":16', {
            headers: { "content-type": "application/json" },
          });
    },
  });
  const rows = await client.get("drivers", { session_key: "111", driver_number: "16" });
  expect(rows).toHaveLength(1);
  expect(seenRefresh).toEqual([false, true]);
  expect(removed).toBe(1);
  expect(saved).toBe(1);
});

test("late cache read rejects after the downloader has been cancelled", async () => {
  const stage = new AbortController();
  const client = new OpenF1Client(stage.signal, {
    read: async () => {
      stage.abort();
      return new TextEncoder().encode('[{"driver_number":1}]').buffer;
    },
    fetch: async () => {
      throw Error("unexpected network request");
    },
  });
  await expect(client.get("drivers", { session_key: "1" })).rejects.toThrow(/abort/i);
});

test("an already-closed socket cannot subscribe after delayed authentication or receive a stale callback", async () => {
  const { LiveRaceHub } = await import("../../live-relay");
  const socket = Object.assign(new EventTarget(), {
    accept() {},
    send() {
      sends++;
    },
    close() {
      socket.dispatchEvent(new Event("close"));
    },
    bufferedAmount: 0,
  });
  let sends = 0,
    closed = 0,
    attempts = 0;
  let complete!: () => void;
  const authenticated = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const hub = new LiveRaceHub({}, {} as import("../../live-relay").RelayEnv, {
    authenticate: async () => {
      attempts++;
      await authenticated;
      return {
        subscribe() {
          throw Error("late subscription");
        },
        close() {
          closed++;
        },
      };
    },
    bootstrap: async () => {
      throw Error("no bootstrap after closure");
    },
    trackFor: async () => track,
    upgrade: () => ({ socket: socket as unknown as WebSocket & { accept(): void }, response: new Response(null) }),
  });
  await hub.fetch(new Request("https://stint.test/stint/api/live/v1/stream?circuit=monza"));
  const auth = () =>
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ token: "test-token" }) }));
  auth();
  socket.close();
  complete();
  await new Promise((resolve) => setTimeout(resolve, 0));
  auth();
  expect(attempts).toBe(1);
  expect(closed).toBe(1);
  expect(sends).toBe(0);
});
