import { describe, expect, test } from "bun:test";
import { circuits, grid } from "@stint/replay-core/catalog";
import { createDemo } from "@stint/replay-core/demo";
import { daylight, raceStart, solarAngles } from "@stint/replay-core/sun";
import type { Film, RaceFrame, Replay, Track } from "@stint/replay-core/types";
import { isValidFilmWindow, planCircuitFilm } from "@stint/scene/venue/film";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { defaultCircuit, parseLink, routePath, cameras } from "../../lib/navigation";
import { Player } from "../../lib/player";
import {
  formatDriverToken,
  resolveDriverToken,
  resolveFilmStart,
  selectSessionDriver,
  sessionLink,
  shouldExitFilm,
} from "../../lib/useSession";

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

describe("Driver route identities (#71)", () => {
  const collisionDrivers = [
    { id: "44", name: "Reserve 44", number: 7, color: "#112233", team: "Haas" },
    { id: "HAM", name: "Lewis Hamilton", number: 44, color: "#E8002D", team: "Ferrari" },
    { id: "LEC", name: "Charles Leclerc", number: 16, color: "#E8002D", team: "Ferrari" },
  ];

  test("new links serialize explicit driver IDs and round-trip without colliding with car numbers", () => {
    const { player } = delayedReplay();
    const replay = { ...player.replay, drivers: collisionDrivers };
    const collisionPlayer = new Player(defaultCircuit, { id: defaultCircuit.id } as Track, replay, at(2));
    try {
      for (const expectedId of ["44", "HAM", "LEC"]) {
        const link = sessionLink({
          year: 2026,
          player: collisionPlayer,
          driver: expectedId,
          camera: "chase",
          follow: false,
          lighting: "raceTime",
          weather: "auto",
          flyoverStart: null,
          overviewReset: 0,
        }, true);
        expect(link.driver).toBe(formatDriverToken(expectedId));
        const parsed = parseLink(routePath(link));
        expect(parsed.driver).toBe(`ID:${expectedId}`);
        expect(resolveDriverToken(collisionDrivers, parsed.driver)?.id).toBe(expectedId);
        expect(selectSessionDriver(collisionDrivers, parsed.driver, undefined, undefined)).toBe(expectedId);
      }
    } finally {
      collisionPlayer.dispose();
      player.dispose();
    }
  });

  test("legacy numeric tokens resolve by number only and explicit ID tokens resolve by ID only", () => {
    // Legacy bare numeric `?driver=44` must resolve to car #44 (HAM), never driver id="44".
    const legacy44 = parseLink("/stint/race/2026/monza?driver=44");
    expect(resolveDriverToken(collisionDrivers, legacy44.driver)?.id).toBe("HAM");
    expect(selectSessionDriver(collisionDrivers, legacy44.driver, undefined, undefined)).toBe("HAM");

    // Legacy bare numeric `?driver=7` resolves to car #7 (id="44").
    expect(resolveDriverToken(collisionDrivers, "7")?.id).toBe("44");

    // Bare numeric token matching only an ID (no car #99) must NEVER match id="99".
    const driversWithId99 = [
      { id: "HAM", name: "Lewis Hamilton", number: 44, color: "#E8002D", team: "Ferrari" },
      { id: "99", name: "Reserve 99", number: 7, color: "#112233", team: "Haas" },
    ];
    expect(resolveDriverToken(driversWithId99, "99")).toBeUndefined();
    expect(selectSessionDriver(driversWithId99, "99", undefined, undefined)).toBe("HAM");

    // Explicit ID token matching only a car number (no id="16") must NEVER match car #16 (LEC).
    expect(resolveDriverToken(collisionDrivers, "ID:16")).toBeUndefined();
    expect(resolveDriverToken(collisionDrivers, "id:16")).toBeUndefined();
    expect(selectSessionDriver(collisionDrivers, "ID:16", undefined, undefined)).toBe("44");

    // Lowercase explicit prefix and bare non-numeric legacy ID still resolve by ID only.
    expect(resolveDriverToken(collisionDrivers, "id:44")?.id).toBe("44");
    expect(resolveDriverToken(collisionDrivers, "lec")?.id).toBe("LEC");

    // Internal filmHero / previousDriver IDs are resolved by ID only (never as legacy car numbers).
    expect(selectSessionDriver(collisionDrivers, undefined, "44", "HAM")).toBe("44");
    expect(selectSessionDriver(collisionDrivers, undefined, undefined, "44")).toBe("44");
  });
});

describe("Film window bounds (#101)", () => {
  const film = (start: number): Film => ({
    title: "Monza",
    start,
    hero: "NOR",
    omitted: [],
    firstEye: [0, 5, 0],
    secondEye: [10, 8, 10],
    longLens: 12,
    broadcast: true,
    ceiling: 40,
    orbit: 0.7,
  });

  test("defensive film helpers reject windows before firstPlaybackTime or extending past duration", () => {
    const valid = { firstPlaybackTime: 10, duration: 60, film: film(30) };
    expect(resolveFilmStart(valid, "monza")).toBe(30);
    expect(shouldExitFilm(valid, "monza", 30, false, false)).toBe(false);
    expect(shouldExitFilm(valid, "monza", 59.999, false, false)).toBe(false);
    expect(shouldExitFilm(valid, "monza", 60, false, false)).toBe(true);
    expect(shouldExitFilm(valid, "monza", 29.999, false, false)).toBe(true);
    expect(shouldExitFilm(valid, "monza", 29.999, false, true)).toBe(false);
    expect(shouldExitFilm(valid, "monza", 35, true, false)).toBe(true);

    // Truncated published film (issue #101: 60s replay with film.start=45).
    const truncated = { firstPlaybackTime: 0, duration: 60, film: film(45) };
    expect(resolveFilmStart(truncated, "monza")).toBeUndefined();
    expect(shouldExitFilm(truncated, "monza", 45, false, false)).toBe(true);
    expect(shouldExitFilm(truncated, "monza", 45, false, true)).toBe(true);

    // Published film starting before firstPlaybackTime.
    const early = { firstPlaybackTime: 20, duration: 90, film: film(14) };
    expect(resolveFilmStart(early, "spafrancorchamps")).toBeUndefined();
    expect(shouldExitFilm(early, "spafrancorchamps", 20, false, false)).toBe(true);

    // Fallback default filmStart("monza") = 34 must also respect playable bounds.
    expect(resolveFilmStart({ firstPlaybackTime: 0, duration: 90 }, "monza")).toBe(34);
    expect(resolveFilmStart({ firstPlaybackTime: 40, duration: 90 }, "monza")).toBeUndefined();
    expect(resolveFilmStart({ firstPlaybackTime: 0, duration: 60 }, "monza")).toBeUndefined();
    expect(shouldExitFilm({ firstPlaybackTime: 0, duration: 60 }, "monza", 34, false, false)).toBe(true);
  });

  test("planCircuitFilm returns undefined when no 30-second window fits or an existing film is out of bounds", async () => {
    expect(isValidFilmWindow(14, 0, 44)).toBe(true);
    expect(isValidFilmWindow(14, 15, 90)).toBe(false);
    expect(isValidFilmWindow(45, 0, 60)).toBe(false);

    const spaTrack = { id: "spafrancorchamps" } as Track;
    const baseReplay: Replay = {
      source: "historical",
      duration: 60,
      firstPlaybackTime: 0,
      totalLaps: 1,
      drivers: grid.slice(0, 2),
      sample: () => null,
      ensure: async () => {},
      dispose() {},
    };

    // Out-of-bounds pre-populated replay.film must not be returned.
    expect(await planCircuitFilm(spaTrack, { ...baseReplay, film: film(45) })).toBeUndefined();
    expect(await planCircuitFilm(spaTrack, { ...baseReplay, firstPlaybackTime: 20, film: film(14) })).toBeUndefined();

    // Playable span < 30s returns undefined even on Spa with NOR present.
    expect(await planCircuitFilm(spaTrack, { ...baseReplay, firstPlaybackTime: 20, duration: 49 })).toBeUndefined();
    expect(await planCircuitFilm(spaTrack, { ...baseReplay, firstPlaybackTime: 0, duration: 29.5 })).toBeUndefined();

    // Real Spa replay with firstPlaybackTime > 14 must skip the hardcoded start=14 pilot film
    // and only ever return a window satisfying firstPlaybackTime <= start and start + 30 <= duration.
    const realSpa = buildCatalog().tracks.find(t => t.id === "spafrancorchamps")!;
    const spaDemo = createDemo(realSpa);
    try {
      const delayedSpa = await planCircuitFilm(realSpa, { ...spaDemo, firstPlaybackTime: 20, duration: 90 });
      if (delayedSpa) {
        expect(delayedSpa.start).toBeGreaterThanOrEqual(20);
        expect(delayedSpa.start + 30).toBeLessThanOrEqual(90);
      }
      expect(delayedSpa?.start).not.toBe(14);
    } finally {
      spaDemo.dispose();
    }
  });
});
