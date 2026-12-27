import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { dataUrl } from "../assets";
import { circuits, grid, loadTrack, outlines, season, trackHashes } from "../catalog";
import { sha256 } from "../hash";

// Rebuild entirely from tracked sources. No ignored asset folders, network,
// Apple frameworks or Unreal installation are needed for this test.
const { catalog, tracks } = buildCatalog();
const get = (id: string) => tracks.find(t => t.id === id)!;

test("generated catalog, grid, local dates and thumbnails match the checked-in app data", () => {
  expect(catalog).toEqual({ circuits, grid, outlines, trackHashes });
  expect(circuits).toHaveLength(40);
  expect(season.map(c => c.round)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
  expect(season[12]).toMatchObject({ id: "monza", startDate: "2026-09-04", endDate: "2026-09-06", startHour: 15 });
  expect(season[15]).toMatchObject({ id: "sepang", startHour: null, code: "MY" });
  expect(season[18]).toMatchObject({ id: "mexicocity", startDate: "2026-10-30", endDate: "2026-11-01", startHour: 14 });
  expect(season[20]).toMatchObject({ id: "lasvegas", startHour: 20, timeZone: "America/Los_Angeles" });
  expect(new Set(grid.map(d => d.team)).size).toBe(11);
  expect(new Set(grid.map(d => d.number)).size).toBe(22);
  for (const c of circuits) {
    expect(c.code).toMatch(/^[A-Z]{2}$/);
    expect(c.venue).toBe(Boolean(c.round));
    expect(c.length).toBe(get(c.id).length);
    expect(outlines[c.id]).toMatch(/^M[\d., ]+Z$/);
    const points = outlines[c.id].slice(1, -1).split(" ").map(pair => pair.split(",").map(Number));
    expect(points.length).toBeGreaterThan(40);
    expect(points.every(([x, y]) => x >= 5 && x <= 235 && y >= 5 && y <= 135)).toBeTrue();
    expect(() => new Intl.DateTimeFormat("en", { timeZone: c.timeZone })).not.toThrow();
  }
});

test("all 40 circuits have a continuous closed loop and map kerbs within one lap", () => {
  for (const track of tracks) {
    const { points, length, origin } = track;
    expect(origin.latMetersPerDeg).toBeGreaterThan(100_000);
    expect(origin.lonMetersPerDeg).toBeGreaterThan(60_000);
    expect(points.every((p, i) => {
      const next = points[(i + 1) % points.length];
      const delta = Math.hypot(next.x - p.x, next.z - p.z);
      const step = (next.s || length) - p.s;
      return delta > 1 && delta < 3 && Math.abs(delta - step) < 0.02 &&
        p.halfWidth > 3.5 && p.halfWidth <= 12.1 && Math.abs(p.line) <= p.halfWidth - 1.29;
    })).toBeTrue();
    for (const s of [track.gridS, track.timingS, track.gantryS]) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThan(length);
    }
    expect(track.kerbs!.every(k => k.from >= 0 && k.from < k.to && k.to <= length)).toBeTrue();
    if (!track.roadSHA256) {
      expect(points.every(p => !p.y && !p.bank && !p.line && !p.speed)).toBeTrue();
      expect(track.pit).toHaveLength(0);
      expect(track.cameras).toHaveLength(0);
    }
  }
});

test("all 23 surveys preserve millimeter contact, banking, racing lines, pits and cameras", () => {
  const content = resolve(import.meta.dir, "../../../unreal/StintUE5/Content");
  for (const { id } of season) {
    const track = get(id);
    const stem = resolve(content, id === "spafrancorchamps" ? "SpaSurvey" : "FilmRoads", id[0].toUpperCase() + id.slice(1));
    const road = readFileSync(stem + "Road.bin"), line = readFileSync(stem + "Line.bin");
    const bank = readFileSync(stem + "Bank.bin"), pit = readFileSync(stem + "Pit.bin");
    expect(track.points.length).toBe(road.byteLength / 20);
    expect(track.points.every((p, i) => {
      const near = (a: number, b: number) => Math.abs(a - b) <= 0.00051;
      const r = i * 20;
      return near(p.x, (road.readFloatLE(r) + road.readFloatLE(r + 8)) / 2) &&
        near(p.z, (road.readFloatLE(r + 4) + road.readFloatLE(r + 12)) / 2) &&
        near(p.y, road.readFloatLE(r + 16)) &&
        near(p.line, line.readFloatLE(r)) && near(p.speed, line.readFloatLE(r + 12)) &&
        near(p.leftY!, bank.readFloatLE(i * 12)) && near(p.rightY!, bank.readFloatLE(i * 12 + 4)) &&
        Math.abs(p.bank - bank.readFloatLE(i * 12 + 8)) < 0.00000051;
    })).toBeTrue();
    expect(track.roadSHA256).toMatch(/^[a-f0-9]{64}$/);
    expect(track.lineSHA256).toMatch(/^[a-f0-9]{64}$/);
    expect(track.pit.length).toBe(pit.byteLength / 16);
    expect(track.pit.every((xyz, i) =>
      xyz.every((v, j) => Math.abs(v - pit.readFloatLE(i * 16 + j * 4)) < 0.00051))).toBeTrue();
    expect(track.kerbs!.length).toBeGreaterThan(0);
    expect(track.gridSlots).toHaveLength(22);
    expect(track.gridSlots!.every(({ s, lateralM }) => s >= 0 && s < track.length && Math.abs(lateralM) < 5)).toBeTrue();
    expect(track.cameras).toHaveLength(18);
    expect(track.cameras.every((cam, i) => cam.position.every(Number.isFinite) && cam.fov > 0 &&
      cam.from === (i ? track.cameras[i - 1].to : 0) && cam.to > cam.from)).toBeTrue();
    expect(track.cameras.at(-1)!.to).toBeCloseTo(track.length, 1);
  }
  expect(get("monaco").tunnels?.[0].from).toBeGreaterThan(1_400);
  expect(get("suzuka").decks?.[0].lower).toBeGreaterThan(2_500);
  expect(Math.max(...get("spafrancorchamps").points.map(p => p.y))).toBeGreaterThan(100);
  expect(get("monza").timingS).toBeCloseTo(5487.336, 2);
});

test("track loading checks IDs, cancellation, response failures and stale assets", async () => {
  const request = spyOn(globalThis, "fetch");
  try {
    await expect(loadTrack("../monza")).rejects.toThrow("Unknown circuit");
    await expect(loadTrack("monza", AbortSignal.abort())).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    const text = JSON.stringify(get("monza"));
    request.mockResolvedValueOnce(new Response(text));
    expect(await loadTrack("monza", signal)).toEqual(JSON.parse(text));
    expect(request).toHaveBeenCalledWith(dataUrl("tracks/monza.json"), { signal });
    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(loadTrack("monza")).rejects.toThrow("404");
    request.mockResolvedValueOnce(new Response(text.replace('"s":0,', '"s":1,')));
    await expect(loadTrack("monza")).rejects.toThrow("out of date");
  } finally {
    request.mockRestore();
  }
});

test("track digests still match on HTTP devices without SubtleCrypto", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
  const bytes = new TextEncoder().encode(" " + JSON.stringify(get("monza")) + " ");
  try {
    Object.defineProperty(globalThis, "crypto", { value: {} });
    expect(await sha256(bytes.subarray(1, -1))).toBe(trackHashes.monza);
    expect(await sha256(bytes)).not.toBe(trackHashes.monza);
  } finally {
    Object.defineProperty(globalThis, "crypto", descriptor);
  }
});
