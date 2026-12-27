import { describe, expect, test } from "bun:test";
import {
  activeRadioAt, eventCount, finalClassification, isStartingRed, parseExtras, speedTrapAt, trackStatusAt, weatherAt,
  type RaceControlEvent, type TeamRadioClip, type WeatherSample,
} from "../events";

const flag = (time: number, flag: string, sector?: number): RaceControlEvent => ({
  id: String(time), time, category: "Flag", flag, message: flag, sector, scope: sector ? "Sector" : "Track",
});
const notice = (time: number, message: string, category = "Other"): RaceControlEvent => ({
  id: String(time), time, category, message,
});

describe("race control", () => {
  test("sector flags clear independently on a stable, seekable timeline", () => {
    const extras = parseExtras({ raceControl: [
      flag(10, "YELLOW", 11), flag(19, "CLEAR", 3), flag(12, "DOUBLE YELLOW", 3),
      flag(28, "CLEAR", 11), flag(10, "YELLOW", 2),
      flag(24, "CLEAR", 2), flag(50, "CHEQUERED"),
    ] });
    expect(trackStatusAt(extras, 50).flag).toBe("chequered");
    expect(trackStatusAt(extras, 13)).toMatchObject({flag: "doubleYellow", sectors: [2, 3, 11]});
    expect(trackStatusAt(extras, 19)).toMatchObject({flag: "yellow", sectors: [2, 11]});
    expect(trackStatusAt(extras, 24)).toMatchObject({flag: "yellow", sectors: [11]});
    expect(trackStatusAt(extras, 28).flag).toBe("green");
    expect(trackStatusAt(extras, 10).latest?.sector).toBe(2);
    expect(trackStatusAt(extras, 9).latest).toBeUndefined();
    expect(trackStatusAt(extras, NaN).latest).toBeUndefined();
    expect(trackStatusAt(extras, 75).latest?.flag).toBe("CHEQUERED");
    expect(trackStatusAt(extras, 75.001).latest).toBeUndefined();
  });

  test("driver notices, steward messages and sector clearances preserve track-wide state", () => {
    const extras = parseExtras({ raceControl: [
      notice(1, "VSC DEPLOYED", "SafetyCar"), flag(2, "YELLOW", 2), notice(3, "VSC ENDING"),
      flag(5, "CLEAR"), notice(6, "SAFETY CAR DEPLOYED"), flag(7, "DOUBLE YELLOW"),
      notice(8, "SAFETY CAR IN THIS LAP"), notice(9, "SAFETY CAR ENDED"),
      notice(10, "RED FLAG - RACE SUSPENDED"), flag(11, "CLEAR", 4),
      { ...flag(12, "GREEN"), scope: "Driver" }, flag(13, "BLUE"), notice(14, "SAFETY CAR INFRINGEMENT NOTED"),
      flag(15, "CLEAR"), notice(16, "FIA STEWARDS: SAFETY CAR INFRINGEMENT"),
    ] });
    expect(trackStatusAt(extras, 3).flag).toBe("virtualSafetyCar");
    expect(trackStatusAt(extras, 5)).toMatchObject({flag: "green", sectors: []});
    expect(trackStatusAt(extras, 8).flag).toBe("safetyCar");
    expect(trackStatusAt(extras, 9).flag).toBe("green");
    expect(trackStatusAt(extras, 14).flag).toBe("red");
    expect(trackStatusAt(extras, 16).flag).toBe("green");
  });

  test("accepts description-only sector flags and prefixed safety car orders", () => {
    const extras = parseExtras({ raceControl: [
      { ...notice(1, "SECTOR 7 - DOUBLE YELLOW", "Flag"), sector: 7 },
      { ...notice(2, "SECTOR 7 CLEAR", "Flag"), sector: 7 },
      { ...flag(3, "BLUE"), message: "YELLOW" },
      notice(4, "RACE CONTROL - VIRTUAL SAFETY CAR DEPLOYED", "Safety_Car"),
      notice(5, "RACE CONTROL - VSC ENDED", "Safety Car"),
    ] });
    expect(trackStatusAt(extras, 1)).toMatchObject({ flag: "doubleYellow", sectors: [7] });
    expect(trackStatusAt(extras, 3)).toMatchObject({ flag: "green", sectors: [] });
    expect(trackStatusAt(extras, 4).flag).toBe("virtualSafetyCar");
    expect(trackStatusAt(extras, 5).flag).toBe("green");
  });

  test("start lights require the exporter's verified hold and release at the exact clock boundary", () => {
    expect(isStartingRed(parseExtras({raceControl: [notice(1, "SESSION STARTED")]}), 0)).toBe(false);
    const extras = parseExtras({ startingRedsUntil: 0.2940000295 });
    expect(isStartingRed(extras, -1)).toBe(false);
    expect(isStartingRed(extras, 0)).toBe(true);
    expect(isStartingRed(extras, 0.293999)).toBe(true);
    expect(isStartingRed(extras, 0.294)).toBe(false);
    expect(() => parseExtras({startingRedsUntil: 83})).toThrow();
  });
});

describe("weather", () => {
  const base: WeatherSample = { time: 0, airTemperature: 25, trackTemperature: 42, humidity: 45,
    windDirection: 350, windSpeed: 2, pressure: 1014, rainfall: 0 };
  const extras = parseExtras({ weather: [
    { ...base, time: 10, trackTemperature: 28, windDirection: 370, rainfall: 1 }, base,
  ] });

  test("clamps endpoints and crosses true north by the short arc", () => {
    expect(weatherAt(extras, -100)).toEqual(base);
    expect(weatherAt(extras, 5)).toMatchObject({time: 5, trackTemperature: 35, windDirection: 0, rainfall: 0.5});
    expect(weatherAt(extras, 22)).toMatchObject({time: 10, windDirection: 10, rainfall: 1});
    expect(weatherAt(extras, NaN)).toBeNull();
    expect(weatherAt(undefined, 5)).toBeNull();
  });

  test("weather overrides mirror the native presets and leave recorded samples untouched", () => {
    expect(weatherAt(extras, 0, "heavyRain")).toMatchObject({rainfall: 1, windSpeed: 9, humidity: 92, trackTemperature: 27});
    expect(weatherAt(extras, 0, "lightRain")?.rainfall).toBe(0.45);
    expect(weatherAt(extras, 10, "clear")).toMatchObject({rainfall: 0, trackTemperature: 35});
    expect(weatherAt(extras, 0, "overcast")?.humidity).toBe(72);
    expect(weatherAt(undefined, 1, "overcast")?.humidity).toBe(72);
    expect(weatherAt(extras, 0)).toEqual(base);
  });
});

describe("radio and speed trap", () => {
  const clip: TeamRadioClip = {id: "one", time: 10, driverID: "ANT", driverNumber: 12,
    driverName: "Kimi Antonelli", teamColor: "#27F4D2"};
  test("shows only elapsed messages with an active window per driver", () => {
    const extras = parseExtras({ teamRadio: [
      { ...clip, id: "two", driverID: "RUS", time: 11, durationSeconds: 1 }, clip,
    ] });
    expect(eventCount(extras.teamRadio, 9)).toBe(0);
    expect(activeRadioAt(extras, 11)?.id).toBe("two");
    expect(activeRadioAt(extras, 11, "ANT")?.id).toBe("one");
    expect(activeRadioAt(extras, 13)?.id).toBe("one");
    expect(activeRadioAt(extras, 18.1)).toBeUndefined();
    expect(eventCount(extras.teamRadio, 10)).toBe(1);
  });

  test("rejects invalid payloads and does not trust embedded playback URLs", () => {
    const extras = parseExtras({ teamRadio: [
      { ...clip, remoteURL: "https://example.invalid/", audioUrl: "/other", audioFile: { path: "/other" } },
    ] });
    expect(extras.teamRadio[0].audioUrl).toBeUndefined();
    expect(extras.teamRadio[0].audioFile).toBeUndefined();
    expect(extras.teamRadio[0]).not.toHaveProperty("remoteURL");
    expect(() => parseExtras({ teamRadio: [{ ...clip, localAudioFilename: "../other.mp3" }] })).toThrow();
    expect(() => parseExtras({ raceControl: [notice(Infinity, "flag")] })).toThrow();
    expect(() => parseExtras({ weather: null })).toThrow();
    expect(() => parseExtras({ weather: [{}] })).toThrow();
  });

  test("speed trap rankings take each driver's fastest elapsed record and earliest tie", () => {
    const lap = { driverID: "NOR", lapNumber: 1, time: 10, stSpeed: 310, isPitOutLap: false };
    const extras = parseExtras({lapTelemetry: [
      lap, { ...lap, lapNumber: 2, time: 90 }, { ...lap, lapNumber: 3, time: 180, stSpeed: 333 },
      { ...lap, driverID: "VER", time: 12, stSpeed: 322 },
    ]});
    expect(speedTrapAt(extras, 5)).toEqual([]);
    expect(speedTrapAt(extras, 91).map(r => [r.driverID, r.lapNumber])).toEqual([["VER",1],["NOR",1]]);
    expect(speedTrapAt(extras, 180)[0].driverID).toBe("NOR");
  });

  test("classifications stay hidden until the last instant of a full historical race", () => {
    const extras = parseExtras({ classifications: [
      {driverID: "NOR", status: "finished", finishPosition: 2},
      {driverID: "PIA", status: "dnf", lapsCompleted: 39},
      {driverID: "ANT", status: "finished", finishPosition: 1},
    ] });
    const race = { source: "historical" as const, duration: 10, extras };
    expect(finalClassification(race, 9.999999)).toEqual([]);
    expect(finalClassification({ ...race, source: "preview" }, 10)).toEqual([]);
    expect(finalClassification(race, 10).map(r => r.driverID)).toEqual(["ANT", "NOR", "PIA"]);
    expect(finalClassification(race, 5)).toEqual([]);
  });
});
