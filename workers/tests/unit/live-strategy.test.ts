import { expect, test } from "bun:test";
import { grid } from "@stint/replay-core/catalog";
import { finalClassification, raceFinished } from "@stint/replay-core/events";
import { encodeFix, decodeFix, type Fix } from "@stint/replay-core/live/timeline";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { Session } from "../../live-relay/session";
import { LiveReplay } from "../../lib/sync/live";
import type { Endpoint, Row } from "../../lib/sync/schema";

test("live pit windows, stint corrections, grid and official results follow replay time across reconnects", () => {
  const track = buildCatalog().tracks.find((t) => t.id === "monza")!;
  const driver = grid[0];
  const session = new Session({ dateStart: 1000, sessionKey: 11299 } as Row, [driver], track, {
    rms: 0,
    point: () => ({ longitude: track.origin.lon, latitude: track.origin.lat }),
  });
  const worker = { postMessage() {}, terminate() {} } as unknown as Worker;
  const replay = new LiveReplay(track, worker, () => {});
  const send = (data: unknown) => worker.onmessage!(new MessageEvent("message", { data }));
  send(JSON.parse(session.metadata));
  send(JSON.parse(session.eventFrame));
  const date = (t: number) => new Date((1000 + t) * 1000).toISOString();
  function publish(key: Endpoint, row: Record<string, unknown>) {
    const update = session.ingest(key, { session_key: 11299, driver_number: driver.number, ...row });
    if (typeof update === "string") send(JSON.parse(update));
    else if (update) send({ fix: decodeFix(encodeFix(update)), first: 0, delay: 0.25 });
  }
  publish("starting_grid", { position: 7 });
  publish("stints", { lap_start: 1, compound: "MEDIUM", tyre_age_at_start: 3 });
  publish("stints", { lap_start: 2, compound: "SOFT" });
  publish("stints", { lap_start: 2, compound: "HARD" });
  publish("laps", { lap_number: 1, date_start: date(0), lap_duration: 30 });
  publish("laps", { lap_number: 2, date_start: date(30) });
  publish("position", { date: date(0), position: 3 });
  publish("intervals", { date: date(5), gap_to_leader: "+2 LAPS", interval: "+1 LAP" });
  for (const t of [1, 10, 15, 25, 30, 31, 40, 43, 49, 55, 59]) publish("location", { date: date(t), x: 10, y: 20 });
  publish("pit", { date: date(14), lap_number: 1, lane_duration: 10, stop_duration: 2.6 });
  publish("pit", { date: date(14), lap_number: 1, lane_duration: 11, stop_duration: 2.4 });
  publish("session_result", { date: date(40), position: 1, number_of_laps: 2, points: 25 });
  publish("session_result", { date: date(55), position: 1, number_of_laps: 2, points: 26 });
  const car = (time: number) => replay.sample(time)!.cars[0];
  expect(car(10)).toMatchObject({ gridPosition: 7, tyre: "M", tyreAge: 4, gap: "+2 LAPS", interval: "+1 LAP", pitStops: 0 });
  expect(car(15)).toMatchObject({ inPit: true, pitStatus: "in", pitStops: 0 });
  expect(car(25)).toMatchObject({ inPit: false, pitStatus: "out", lastStop: 2.4, pitStops: 1, interval: null });
  expect(car(30)).toMatchObject({ lap: 2, tyre: "H", tyreAge: 1, completedLaps: 1, lastLap: 30 });
  expect(finalClassification(replay, 30)).toEqual([]);
  expect(replay.totalLaps).toBeNull();
  car(43);
  expect(finalClassification(replay, 43)[0]).toMatchObject({ gridPosition: 7, finishPosition: 1, points: 25 });
  expect(replay.totalLaps).toBe(2);
  send(JSON.parse(session.eventFrame));
  car(59);
  expect(finalClassification(replay, 59)[0].points).toBe(26);
  publish("session_result", { position: 1, number_of_laps: 2, points: 24 });
  car(59 - 0.000001);
  expect(finalClassification(replay, 59)[0].points).toBe(24);
  car(58);
  expect(finalClassification(replay, 58)[0].points).toBe(26);
  expect(car(12)).toMatchObject({ inPit: false, pitStops: 0, tyre: "M" });
  expect(raceFinished(replay, 12)).toBe(false);
  expect(replay.extras?.classifications).toEqual([]);
  expect(replay.totalLaps).toBeNull();
  replay.dispose();
});

test("the compact live wire preserves lap gaps without treating unsupported labels as zero", () => {
  const gap = (value: string | number) =>
    decodeFix(encodeFix({ seq: 1, number: 1, lap: 2, time: 1, x: 0, y: 0, z: 0, s: 0, yaw: 0, distance: 1, gap: value } as Fix)).gap;
  expect(gap("+1 lap")).toBe("+1 LAP");
  expect(gap(" +12 LAPS ")).toBe("+12 LAPS");
  expect(gap("PIT")).toBeUndefined();
  expect(gap(-1)).toBeUndefined();
  expect(gap(0)).toBe(0);
});
