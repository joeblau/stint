import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createDemo } from "@stint/replay-core/demo";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { cellText, columnOrder, defaultOrder, moveColumn, timestamp } from "../../components/hud/format";
import { Provenance } from "../../components/sync/Provenance";
import { Telemetry } from "../../components/hud/Telemetry";
import { EventProvider, RaceEvents } from "../../components/events/EventHub";
import { RaceControlPanel } from "../../components/events/RaceControl";
import { WeatherPanel } from "../../components/events/Weather";
import { WeatherLayer } from "../../components/events/WeatherLayer";
import type { HUDProps } from "../../lib/viewer";
import { defaults } from "../../lib/preferences";

describe("Timing tower", () => {
  const track = buildCatalog().tracks.find(t => t.id === "monza")!;
  const demo = createDemo(track);
  const [leader, car] = demo.sample(0)!.cars;

  test("speed and throttle use independent SVG masks while telemetry stays readable", () => {
    const html = renderToStaticMarkup(createElement(Telemetry, {
      replay: demo, prefs: defaults, reducedMotion: true, onPreferences() {},
      car: { ...car, speedKPH: 180, throttle: .25, rpm: 11450, gear: 6, drs: true },
    }));
    expect(html).toContain('aria-description="180 kilometers per hour. 11450 RPM. Gear 6. BOOST on');
    expect(html).toContain("11,450");
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
    for (const [name, offset] of [["speed", "0.5"], ["gas", "0.75"]]) {
      const id = html.match(new RegExp('<mask id="([^"]+' + name + ')"'))![1];
      expect(html).toContain('mask="url(#' + id + ')"');
      expect(html).toContain('data-ring="' + name + '"');
      expect(html).toContain('stroke-dashoffset="' + offset + '"');
    }
  });

  test("historical provenance shows the verification check only for a verified manifest", () => {
    const render = (manifest?: ReplayManifest) => renderToStaticMarkup(createElement(Provenance, {
      replay: { ...demo, source: "historical", manifest }, time: 0,
    }));
    expect(render()).toContain("HISTORICAL");
    expect(render()).not.toContain("Verified");
    expect(render({ verified: false } as ReplayManifest)).not.toContain("Verified");
    expect(render({ verified: true } as ReplayManifest)).toContain('aria-label="Verified"');
  });

  test("the gauge falls back to the season for undated packs and describes absent channels", () => {
    const html = renderToStaticMarkup(createElement(Telemetry, {
      replay: { ...demo, source: "historical", startDate: undefined, manifest: { year: 2024 } as ReplayManifest },
      prefs: defaults, reducedMotion: true, onPreferences() {},
      car: { ...car, speedKPH: null, rpm: null, drs: false, gear: 0, provenance: { ...car.provenance, rpm: "derived" } },
    }));
    expect(html).toContain("Speed unavailable. RPM unavailable. Gear N. DRS off");
    expect(html).toContain(">Calc<");
  });

  test("the banner displays seven flags and the starting gantry without retaining future flags", () => {
    const banner = (messages: string[], time = 2, startingRedsUntil?: number) => {
      const raceControl = messages.map((message, index) => ({
        message, id: String(index), time: index + 1,
        category: message.includes("SAFETY CAR") ? "SafetyCar" : "Flag",
        sector: message === "YELLOW" ? 3 - index * 2 : undefined,
      }));
      const props = {
        replay: { ...demo, extras: { ...emptyExtras, startingRedsUntil, raceControl } },
        frame: demo.sample(time)!, reducedMotion: true, playing: false,
      } as HUDProps;
      return renderToStaticMarkup(createElement(EventProvider, {
        ...props, children: createElement(RaceEvents), onOpenChange() {},
      }));
    };
    expect(banner(["RED FLAG"], 0)).toBe("");
    expect(banner(["RED FLAG"], 0, 2)).toContain('aria-label="Starting lights red"');
    expect(banner(["YELLOW", "YELLOW"])).toContain("Yellow · Sectors 1, 3");
    expect(banner(["DOUBLE YELLOW"])).toContain('data-flag="doubleYellow"');
    expect(banner(["SAFETY CAR DEPLOYED"])).toContain("<b>SC</b>");
    expect(banner(["VIRTUAL SAFETY CAR DEPLOYED"])).toContain("<b>VSC</b>");
    expect(banner(["RED FLAG"], 2, 2)).toContain("Red flag — Suspended");
    expect(banner(["CHEQUERED FLAG"])).toContain("Chequered flag");
    expect(banner(["TRACK CLEAR"])).toContain('data-flag="green"');
  });

  test("post-race notices stay hidden until the finish and never offer a seek", () => {
    const raceControl = [{ id: "rc", category: "Other", message: "Decision", time: demo.duration + 10 }];
    const panel = (time: number) => renderToStaticMarkup(createElement(RaceControlPanel, {
      replay: { ...demo, source: "historical", extras: { ...emptyExtras, raceControl } },
      frame: demo.sample(time)!, flag: "chequered", prefs: defaults, onSeek() {},
    }));
    expect(panel(demo.duration - 1)).not.toContain("Decision");
    expect(panel(demo.duration)).toMatch(/<button[^>]*disabled[^>]*title="Post-race"/);
    expect(panel(demo.duration)).toContain("<time>Post-race</time>");
  });

  test("distinguishes the leader, numeric gaps, lapped cars and missing times", () => {
    expect(cellText(leader, "gap")).toBe("LEADER");
    expect(cellText(leader, "interval")).toBe("LEADER");
    expect(cellText({ ...car, gap: 3.14159 }, "gap")).toBe("+3.142");
    expect(cellText({ ...car, gap: "+1 LAP" }, "gap")).toBe("+1 LAP");
    expect(cellText({ ...car, interval: null }, "interval")).toBe("—");
    expect(cellText({ ...car, tyre: null }, "tyres")).toBe("—");
    expect(cellText({ ...car, sectors: [32.73, null, 28] }, "sectors")).toBe("32.7, –, 28.0");
  });

  test("uses completed laps, millisecond rounding and pit status", () => {
    expect(cellText(car, "time")).toBe("—");
    expect(cellText({ ...car, lastLap: 119.9999 }, "time")).toBe("2:00.000");
    expect(cellText({ ...car, bestLap: 65.036 }, "best")).toBe("1:05.036");
    expect(cellText(car, "laps")).toBe("0");
    expect(cellText(demo.sample(demo.duration)!.cars[0], "laps")).toBe("3");
    expect(cellText({ ...car, pitStatus: "in" }, "pit")).toBe("IN PIT");
    expect(cellText({ ...car, pitStatus: "out" }, "pit")).toBe("OUT");
    expect(cellText({ ...car, pitStops: 2, lastStop: 2.44 }, "pit")).toBe("2× 2.4s");
  });

  test("position changes require a classified car and known grid slot", () => {
    const starter = { ...car, gridPosition: 7 };
    expect(cellText({ ...starter, position: 0 }, "diff")).toBe("—");
    expect(cellText({ ...car, gridPosition: null }, "diff")).toBe("—");
    expect(cellText({ ...starter, position: 7 }, "diff")).toBe("–");
    expect(cellText({ ...starter, position: 3 }, "diff")).toBe("▲4");
    expect(cellText({ ...starter, position: 9 }, "diff")).toBe("▼2");
  });

  test("restores all nine unique columns without mutating the saved order", () => {
    const saved = columnOrder(["pit", "pit", "gap", "best"]);
    expect(saved).toEqual(["pit", "gap", "best", "interval", "tyres", "time", "sectors", "diff", "laps"]);
    const pinned = moveColumn(saved, 8, 3);
    expect(pinned.slice(0, 4)).toEqual(["pit", "gap", "best", "laps"]);
    expect(saved.at(-1)).toBe("laps");
    expect(moveColumn(saved, 0, -1)).toBe(saved);
    expect(columnOrder("gap")).toEqual(defaultOrder);
    expect(columnOrder(["fake", "pit", "pit"])).toEqual(["pit", ...defaultOrder.filter(key => key !== "pit")]);
    expect(columnOrder([])).toEqual(defaultOrder);
  });
});

test("elapsed time is stable across minute and hour boundaries", () => {
  expect(timestamp(NaN)).toBe("00:00");
  expect(timestamp(Infinity)).toBe("00:00");
  expect(timestamp(-1)).toBe("00:00");
  expect(timestamp(59.999)).toBe("00:59");
  expect(timestamp(60)).toBe("01:00");
  expect(timestamp(3601)).toBe("1:00:01");
});

import { OverlayVisibility } from "../../lib/overlayVisibility";
import { rollProgress, targetPhase, wheelGlyphs } from "../../components/hud/odometer";
import { retirement } from "../../components/hud/format";
import { appearance, flagDetail, flagTitle, speedBar, streamsFor } from "../../components/events/inspector";
import { bearingLabel, skyState } from "../../components/events/weatherMath";
import { emptyExtras, speedTrapAt, weatherAt } from "@stint/replay-core/events";
import type { ReplayManifest } from "@stint/replay-core/history/wire";

test("monotonic idle boundaries, coordinate deduplication and lock release", () => {
  const clock = new OverlayVisibility();
  clock.move(0, 2, 2);
  expect(clock.update(4.99, false, true)).toBe(true);
  clock.move(4.99, 2, 2);
  expect(clock.update(5, false, true)).toBe(false);
  expect(clock.move(5, 2, 3)).toBe(true);
  expect(clock.update(6.59, false, true, 1.6)).toBe(true);
  expect(clock.update(6.6, false, true, 1.6)).toBe(false);
  for (const enabled of [true, false]) {
    clock.update(10, enabled, enabled);
    expect(clock.update(60, false, true)).toBe(true);
    expect(clock.update(64.99, false, true)).toBe(true);
    expect(clock.update(65, false, true)).toBe(false);
  }
});

test("digit place rollover, reverse, interrupted animation and reduced motion", () => {
  expect(targetPhase(9, 0, true, true)).toBe(10);
  expect(targetPhase(1, 2, true, true)).toBe(2);
  expect(targetPhase(10, 9, false, true)).toBe(9);
  expect(targetPhase(2, 8, false, true)).toBe(-2);
  expect(targetPhase(10.2, 2, true, true)).toBe(12);
  expect(targetPhase(11, 2, true, false)).toBe(2);
  expect(wheelGlyphs(10.5)).toEqual([9, 0, 1]);
  expect(wheelGlyphs(-.1)).toEqual([8, 9, 0]);
  expect(rollProgress(0)).toBe(0);
  expect(rollProgress(180)).toBe(1);
  expect(rollProgress(90)).toBeLessThan(1);
  expect(["dnf", "dns", "dsq", "finished"].map(retirement)).toEqual(["DNF", "DNS", "DSQ", undefined]);
});

test("FIA classifier priorities and alert redundancy", () => {
  const event = (message: string) => ({ message, id: "a", category: "Flag", time: 1 });
  for (const [input, label] of [
    ["CHEQUERED RED FLAG", "CHEQUERED"], ["RED FLAG VSC", "RED FLAG"], ["VIRTUAL SAFETY CAR", "VSC"],
    ["VSC CLEAR", "VSC ENDED"], ["SAFETY CAR ENDED", "SC ENDED"], ["SAFETY CAR", "SAFETY CAR"],
    ["PENALTY TRACK LIMITS", "PENALTY"], ["DELETED NOTED", "TRACK LIMITS"], ["NOTED", "STEWARDS"],
    ["DOUBLE YELLOW", "DOUBLE YELLOW"], ["YELLOW", "YELLOW"], ["BLUE FLAG", "BLUE FLAG"],
    ["TRACK CLEAR", "GREEN"], ["DRS DISABLED", "DRS"], ["PIT LANE OPEN", "FIA"],
  ]) expect(appearance(event(input)).label).toBe(label);
  expect(flagDetail("safetyCar", event("SAFETY CAR IN THIS LAP"))).toBe("SAFETY CAR IN THIS LAP");
  expect(flagDetail("safetyCar", event("SAFETY CAR DEPLOYED"))).toBe("");
  expect(flagDetail("virtualSafetyCar", event("VIRTUAL SAFETY CAR DEPLOYED"))).toBe("");
  expect(flagDetail("yellow", event("YELLOW IN TRACK SECTOR 1"))).toBe("");
  expect(flagDetail("doubleYellow", event("DOUBLE YELLOW IN TRACK SECTOR 1"))).toBe("");
  expect(flagDetail("red", {...event("PENALTY"), scope:"DRIVER"})).toBe("");
  expect(flagDetail("red", event("RED"))).toBe("");
  expect(flagDetail("chequered", event("CHEQUERED FLAG"))).toBe("");
  expect(flagTitle("yellow", [3, 1])).toBe("Yellow · Sectors 1, 3");
  expect(flagTitle("red", [])).toBe("Red flag — Suspended");
});

test("speed trap ignores invalid records, caps at five and applies the visual floor", () => {
  const lap = { driverID: "NOR", lapNumber: 1, time: 10, stSpeed: 310, isPitOutLap: false };
  const extras = { ...emptyExtras, lapTelemetry: [
    { ...lap, time: NaN }, { ...lap, stSpeed: Infinity }, lap, { ...lap, time: 8 },
    ...Array.from("ABCDEF", driverID => ({ ...lap, driverID })),
  ] };
  expect(speedTrapAt(extras, NaN)).toEqual([]);
  expect(speedTrapAt(extras, 10).map(v => v.driverID)).toEqual(["NOR", "A", "B", "C", "D"]);
  expect(speedBar(200, 200, 350)).toBe(.22);
  expect(speedBar(350, 200, 350)).toBe(1);
  const manifest = { audio: [], streams: ["motion"] } as unknown as ReplayManifest;
  expect(streamsFor({manifest}).Motion).toBe(false);
  manifest.motionSHA256 = "a".repeat(64);
  expect(streamsFor({manifest}).Motion).toBe(true);
  expect(Object.keys(streamsFor({manifest}))).toHaveLength(9);
  manifest.streams = [];
  expect(streamsFor({manifest}).Motion).toBe(false);
});

test("weather bearing wraps at north and clear mild readings skip the overlay", () => {
  expect(bearingLabel(359.9)).toBe("N · 0°");
  expect(bearingLabel(-45)).toBe("NW · 315°");
  expect(bearingLabel(NaN)).toBe("No bearing");
  const clear = weatherAt(undefined, 0, "clear")!;
  expect(skyState(clear, true)).toMatchObject({ hot: false, cloudy: false, wet: false });
  expect(skyState({ ...clear, trackTemperature: 43 }, true).hot).toBe(true);
  expect(skyState({ ...clear, trackTemperature: 43 }, false).hot).toBe(false);
  expect(skyState({ ...clear, humidity: NaN, rainfall: Infinity }, true).cloudy).toBe(false);
});

test("weather readings omit non-finite wind and the hot-track canvas follows the selected lighting", () => {
  const weather = { ...weatherAt(undefined, 0, "clear")!, trackTemperature: 43, windDirection: NaN, windSpeed: -Infinity };
  const render = (day: boolean) => renderToStaticMarkup(createElement(WeatherPanel, {
    day, weather, weatherOverride: "auto", hasFeed: true, onWeather() {},
  }));
  expect(render(true)).toContain("Wind, —, No bearing");
  expect(render(true)).toContain("Hot &amp; Clear");
  expect(render(false)).toContain("Clear Night");
  const overlay = (lighting: "day" | "night") => renderToStaticMarkup(createElement(WeatherLayer, {
    lighting, weather, replay: {}, frame: { time: 0 }, circuit: {},
  } as HUDProps));
  expect(overlay("day")).toContain('data-testid="weather-overlay"');
  expect(overlay("night")).toBe("");
});

import { eventCount, parseExtras, raceFinished, retirementsAt } from "@stint/replay-core/events";
import { grid } from "@stint/replay-core/catalog";

test("retirements require unambiguous timed FIA decisions and rewind without leaking final results", () => {
  const driver = grid[0];
  const other = grid[1];
  const car = "CAR " + driver.number + " (" + driver.id + ")";
  const announcement = (time: number, message: string, driverNumber?: number) => ({
    time, message, driverNumber, id: String(time), category: "Other",
  });
  const extras = parseExtras({
    raceControl: [
      announcement(1, car + " STOPPED ON TRACK"),
      announcement(2, "INCIDENT NOTED - " + car + " RETIRED"),
      announcement(3, "DRIVER MAY BE DISQUALIFIED", driver.number),
      announcement(4, car + " RETIRED", other.number),
      announcement(5, "DNS"),
      announcement(6, car + " HAS RETIRED FROM THE RACE"),
      announcement(7, "DNS", other.number),
      announcement(8, "FIA STEWARDS - " + car + " - DISQUALIFIED"),
      announcement(9, car + " REINSTATED"),
    ],
    classifications: [{ driverID: driver.id, status: "finished", finishPosition: 1 }, { driverID: other.id, status: "dsq" }],
  });
  const status = (time: number, source: "historical" | "live" = "historical") =>
    retirementsAt(extras, grid, eventCount(extras.raceControl, time), raceFinished({source, duration: 10}, time));
  expect(status(5.999).size).toBe(0);
  expect(status(6).get(driver.id)).toBe("dnf");
  expect(status(7).get(other.id)).toBe("dns");
  expect(status(8).get(driver.id)).toBe("dsq");
  expect(status(9).has(driver.id)).toBe(false);
  expect(status(10).get(driver.id)).toBe("finished");
  expect(status(10).get(other.id)).toBe("dsq");
  expect(status(10, "live").get(other.id)).toBe("dns");
  expect(status(6).get(driver.id)).toBe("dnf");
  expect(status(6).has(other.id)).toBe(false);
});
