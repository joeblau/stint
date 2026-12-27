import { describe, expect, test } from "bun:test";
import { circuits, grid } from "@stint/replay-core/catalog";
import { daylight, raceStart, solarAngles } from "@stint/replay-core/sun";
import type { RaceFrame, Replay, Track } from "@stint/replay-core/types";
import { defaultCircuit, parseLink, routePath, cameras } from "../../lib/navigation";
import { Player } from "../../lib/player";

const at = (time: number): RaceFrame => ({ time, lap: 1, cars: [] });

/** The test controls exactly when each independent segment arrives. */
function delayedReplay() {
  const pending = new Map<number, { succeed(): void; fail(): void }>();
  const ready = new Set([2, 2.1, 90]);
  let closed = false;
  const replay: Replay = {
    source: "preview", duration: 90, firstPlaybackTime: 2, totalLaps: null, drivers: grid,
    sample: time => ready.has(time) ? at(time) : null,
    ensure: time => new Promise<void>((resolve, reject) => {
      pending.set(time, {
        succeed() { ready.add(time); resolve(); },
        fail() { reject(new Error("missing segment")); },
      });
    }),
    dispose: () => { closed = true; },
  };
  const player = new Player(defaultCircuit, { id: defaultCircuit.id } as Track, replay, at(2));
  return { player, pending, closed: () => closed };
}

describe("Race room", () => {
  test("a slow or failed seek cannot overwrite a newer frame", async () => {
    const { player, pending } = delayedReplay();
    player.toggle();
    player.seek(30);
    player.seek(60);
    expect(player.buffering).toBe(true);
    expect(player.clock.running).toBe(false);
    expect(player.getFrame().time).toBe(2);
    pending.get(60)!.succeed();
    await Promise.resolve();
    expect(player.getFrame().time).toBe(60);
    expect(player.clock.running).toBe(true);
    pending.get(30)!.fail();
    await Promise.resolve();
    await Promise.resolve();
    expect(player.getFrame().time).toBe(60);
    expect(player.error).toBeNull();
    player.seek(42);
    player.seek(2);
    pending.get(42)!.succeed();
    await Promise.resolve();
    expect(player.getFrame().time).toBe(2);
    expect(player.buffering).toBe(false);
  });

  test("a failed segment can be retried at the original timestamp", async () => {
    const { player, pending } = delayedReplay();
    player.toggle();
    player.seek(31.125);
    pending.get(31.125)!.fail();
    await Promise.resolve();
    await Promise.resolve();
    expect(player.error).toBe("missing segment");
    expect(player.clock.playing).toBe(false);
    expect(player.getFrame().time).toBe(2);
    player.seek(player.clock.time);
    pending.get(31.125)!.succeed();
    await Promise.resolve();
    expect(player.error).toBeNull();
    expect(player.clock.playing).toBe(false);
    expect(player.getFrame().time).toBe(31.125);
  });

  test("scrubbing and backgrounding preserve play intent and discard background time", () => {
    const { player } = delayedReplay();
    player.scrub(true);
    player.scrub(false);
    expect(player.clock.playing).toBe(false);
    player.toggle();
    player.tick(500);
    player.scrub(true);
    expect(player.clock.playing).toBe(false);
    player.scrub(false);
    player.tick(5_000);
    expect(player.clock.time).toBe(2);
    player.clock.setBackground(true);
    player.tick(60_000);
    player.clock.setBackground(false);
    player.tick(90_000);
    player.tick(90_100);
    expect(player.getFrame().time).toBe(2.1);
    player.seek(101);
    expect(player.getFrame().time).toBe(90);
    expect(player.clock.playing).toBe(false);
    player.toggle();
    expect(player.getFrame().time).toBe(2);
    expect(player.clock.running).toBe(true);
    player.seek(-50);
    expect(player.clock.time).toBe(2);
  });

  test("disposing a buffering session cancels notifications and releases data", async () => {
    const { player, pending, closed } = delayedReplay();
    let paints = 0;
    player.notify = () => paints++;
    player.seek(32);
    player.dispose();
    pending.get(32)!.succeed();
    await Promise.resolve();
    expect(closed()).toBe(true);
    expect(player.getFrame().time).toBe(2);
    expect(paints).toBe(1);
  });
});

describe("Shareable links", () => {
  test("every catalog route resolves, including archived map-only circuits", () => {
    for (const circuit of circuits) {
      const calendar = routePath({ kind: "calendar", circuit });
      expect(parseLink(calendar)).toEqual({ kind: "calendar", circuit });
      for (const camera of cameras) {
        const path = routePath({ kind: "race", circuit, camera, driver: "16", rate: 0.5, paused: true,
          time: 61.123456, source: "demo", follow: true });
        expect(parseLink(path)).toMatchObject({ kind: "race", circuit, camera: circuit.venue ? camera : "map",
          driver: "16", rate: 0.5, time: 61.123456, paused: true, source: "demo", follow: true });
      }
    }
  });

  test("invalid input cannot choose a foreign circuit, data source, or frame", () => {
    expect(parseLink("/stint/race/2026/unknown").kind).toBe("calendar");
    const route = parseLink("/stint/race/2026/monza?camera=free&driver=lec&t=Infinity&rate=50&source=external");
    expect(route.camera).toBe("map");
    expect(route.driver).toBe("LEC");
    expect(route.source).toBeUndefined();
    expect(route.time).toBeUndefined();
    expect(route.rate).toBeUndefined();
  });
});

test("daylight follows local race times, explicit timestamps and manual overrides", () => {
  for (const circuit of circuits) {
    const start = raceStart(circuit);
    expect(Number.isFinite(start)).toBe(true);
    const angles = solarAngles(circuit, 600);
    expect(angles.azimuth).toBeGreaterThanOrEqual(0);
    expect(angles.azimuth).toBeLessThan(360);
    expect(angles).toEqual(solarAngles(circuit, 0, new Date(start + 600000).toISOString()));
    expect(daylight(circuit, 0, "day")).toBe(1);
    expect(daylight(circuit, 0, "night")).toBe(0);
  }
  expect(daylight(defaultCircuit, 0, "raceTime")).toBe(1);
  expect(daylight(defaultCircuit, 0, "raceTime", "2026-09-06T00:00:00Z")).toBe(0);
});

test("multi-season links, startup overrides, orbit, films and live", () => {
  for (const year of [1950,2024,2025,2026,2100]) {
    const route = {kind:"race",circuit:defaultCircuit,year,camera:"orbit",source:"live",time:32,paused:true} as const;
    expect(parseLink(routePath(route))).toMatchObject(route);
  }
  for (const year of ["1949","2101","0","nope"]) expect(parseLink("/stint/race/"+year+"/monza").kind).toBe("calendar");
  expect(parseLink("/stint?circuit=%20MONZA%20&film=1")).toMatchObject({kind:"race",camera:"film",circuit:{id:"monza"}});
  expect(parseLink("/stint/calendar?circuit=monza").kind).toBe("calendar");
});

test("session metadata resolves reserve drivers against the complete grid and preserves delayed starts", () => {
  const { player } = delayedReplay();
  const reserve = { ...grid[0], team: "Scuderia Ferrari", id: "SUB" };
  const replay = { ...player.replay, drivers: [reserve, { ...grid[1], team: "Unknown", id: "NEW" }],
    delayedStarters: { SUB: 7.25 } };
  const loaded = new Player(player.circuit, player.track, replay, at(2));
  expect(loaded.unitsByDriver).toEqual({ SUB: "ferrari", NEW: "mercedes" });
  expect(loaded.modelAliases.SUB).toBe(grid.find(driver => driver.team === "Ferrari")!.id);
  expect(loaded.delayedStarters.SUB).toBe(7.25);
  loaded.dispose();
  player.dispose();
});
