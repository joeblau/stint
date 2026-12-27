import { describe, expect, test } from "bun:test";
import {
  activeRadioAt, EVENT_STREAM_LIMITS, eventCount, finalClassification, hasFlagCoverage, isStartingRed,
  MAX_EVENT_MESSAGE, MAX_EVENT_TEXT, parseExtras, retirementsAt, speedTrapAt, trackStatusAt, weatherAt,
  type DriverClassification, type RaceControlEvent, type TeamRadioClip, type WeatherSample,
} from "../events";

const flag = (time: number, flag: string, sector?: number): RaceControlEvent => ({
  id: sector != null ? `${time}-s${sector}` : String(time), time, category: "Flag", flag, message: flag, sector,
  scope: sector ? "Sector" : "Track",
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

  test("tracks flag coverage separately from message-only race control (#72)", () => {
    const messageOnly = parseExtras({
      raceControl: [
        notice(1, "CAR 4 (NOR) - 5 SECOND TIME PENALTY"),
        notice(2, "CAR 1 (VER) TIME 1:21.400 DELETED - TRACK LIMITS"),
        notice(3, "INCIDENT INVOLVING CAR 16 NOTED"),
        { id: "4", time: 4, category: "Flag", flag: "BLUE", scope: "Driver", message: "WAVED BLUE FLAG FOR CAR 18" },
        { id: "5", time: 5, category: "Flag", flag: "BLACK AND WHITE", message: "BLACK AND WHITE FLAG FOR CAR 18" },
      ],
    });
    expect(hasFlagCoverage([])).toBe(false);
    expect(hasFlagCoverage(messageOnly.raceControl)).toBe(false);
    expect(trackStatusAt(undefined, 0).hasFlagFeed).toBe(false);
    expect(trackStatusAt(messageOnly, 5)).toMatchObject({ flag: "green", sectors: [], hasFlagFeed: false });
    expect(trackStatusAt(messageOnly, 5).latest?.id).toBe("5");

    const withFlag = parseExtras({
      raceControl: [
        notice(1, "CAR 4 (NOR) - 5 SECOND TIME PENALTY"),
        flag(20, "YELLOW", 4),
        flag(30, "CLEAR", 4),
      ],
    });
    expect(hasFlagCoverage(withFlag.raceControl)).toBe(true);
    expect(trackStatusAt(withFlag, 0)).toMatchObject({ flag: "green", sectors: [], hasFlagFeed: true });
    expect(trackStatusAt(withFlag, 20)).toMatchObject({ flag: "yellow", sectors: [4], hasFlagFeed: true });

    const withSafetyCar = parseExtras({ raceControl: [notice(10, "SAFETY CAR DEPLOYED", "SafetyCar")] });
    expect(hasFlagCoverage(withSafetyCar.raceControl)).toBe(true);
    expect(trackStatusAt(withSafetyCar, 10).hasFlagFeed).toBe(true);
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

  test("rejects positionless finished classifications and invalid classification bounds (#56, #57)", () => {
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "finished" }] })).toThrow();
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "finished", finishPosition: null }] })).toThrow();
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "finished", finishPosition: 0 }] })).toThrow();
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "finished", finishPosition: -1 }] })).toThrow();
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "finished", finishPosition: 1.5 }] })).toThrow();
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "finished", finishPosition: 1, gridPosition: 0 }] })).toThrow();
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "finished", finishPosition: 1, gridPosition: -2 }] })).toThrow();
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "dnf", finishPosition: 0 }] })).toThrow();
    expect(() => parseExtras({ classifications: [{ driverID: "STR", status: "dnf", lapsCompleted: -1 }] })).toThrow();

    const valid = parseExtras({
      classifications: [
        { driverID: "VER", status: "finished", gridPosition: 1, finishPosition: 1, lapsCompleted: 53, points: 25 },
        { driverID: "LEC", status: "dnf", gridPosition: 2, finishPosition: 15, lapsCompleted: 48, points: 0 },
        { driverID: "PIA", status: "dns", gridPosition: 3, lapsCompleted: 0, points: 0 },
        { driverID: "RUS", status: "dsq", lapsCompleted: 53 },
      ],
    });
    expect(valid.classifications).toHaveLength(4);

    // Defense-in-depth if an unparsed classification reaches helpers directly.
    const unparsedExtras = {
      ...parseExtras({ raceControl: [notice(5, "CAR 1 (VER) HAS RETIRED FROM THE RACE")] }),
      classifications: [
        { driverID: "VER", status: "finished" } as DriverClassification,
        { driverID: "NOR", status: "finished", finishPosition: 1 } as DriverClassification,
      ],
    };
    const race = { source: "historical" as const, duration: 10, extras: unparsedExtras };
    expect(finalClassification(race, 10).map((row) => row.driverID)).toEqual(["NOR"]);
    const statuses = retirementsAt(
      unparsedExtras,
      [{ id: "VER", number: 1, name: "Max Verstappen", team: "Red Bull", color: "#3671C6" }],
      1,
      true,
    );
    expect(statuses.get("VER")).toBe("dnf");
    expect(statuses.get("NOR")).toBe("finished");
  });

  test("enforces unique IDs per stream and stream-specific row/text limits (#83, #92)", () => {
    expect(MAX_EVENT_TEXT).toBe(160);
    expect(MAX_EVENT_MESSAGE).toBe(8192);
    expect(EVENT_STREAM_LIMITS).toEqual({
      raceControl: 4_000,
      weather: 4_000,
      teamRadio: 1_000,
      overtakes: 4_000,
      lapTelemetry: 8_000,
      classifications: 64,
    });

    // Duplicate IDs within any keyed stream must throw.
    expect(() => parseExtras({ raceControl: [notice(1, "A"), { ...notice(2, "B"), id: "1" }] })).toThrow();
    expect(() => parseExtras({ teamRadio: [clip, { ...clip, time: 12 }] })).toThrow();
    expect(() => parseExtras({
      overtakes: [
        { id: "ot-1", time: 1, overtakingDriverID: "VER", overtakenDriverID: "NOR", position: 1 },
        { id: "ot-1", time: 2, overtakingDriverID: "NOR", overtakenDriverID: "VER", position: 1 },
      ],
    })).toThrow();

    // Reusing an ID across different streams is allowed.
    const crossStream = parseExtras({
      raceControl: [{ ...notice(1, "TRACK CLEAR"), id: "shared" }],
      teamRadio: [{ ...clip, id: "shared" }],
      overtakes: [{ id: "shared", time: 3, overtakingDriverID: "VER", overtakenDriverID: "NOR", position: 1 }],
    });
    expect(crossStream.raceControl[0].id).toBe("shared");
    expect(crossStream.teamRadio[0].id).toBe("shared");
    expect(crossStream.overtakes[0].id).toBe("shared");

    // Text and message length limits.
    expect(() => parseExtras({ raceControl: [{ ...notice(1, "ok"), id: "x".repeat(MAX_EVENT_TEXT + 1) }] })).toThrow();
    expect(() => parseExtras({ raceControl: [notice(1, "x".repeat(MAX_EVENT_MESSAGE + 1))] })).toThrow();
    expect(() => parseExtras({ teamRadio: [{ ...clip, transcript: "x".repeat(MAX_EVENT_MESSAGE + 1) }] })).toThrow();

    // Stream-specific row caps enforced at N+1 and accepted at N.
    const makeClassifications = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ driverID: `D${i}`, status: "finished" as const, finishPosition: i + 1 }));
    expect(parseExtras({ classifications: makeClassifications(EVENT_STREAM_LIMITS.classifications) }).classifications)
      .toHaveLength(EVENT_STREAM_LIMITS.classifications);
    expect(() => parseExtras({ classifications: makeClassifications(EVENT_STREAM_LIMITS.classifications + 1) })).toThrow();

    const makeRadio = (n: number) => Array.from({ length: n }, (_, i) => ({ ...clip, id: `r-${i}`, time: i }));
    expect(parseExtras({ teamRadio: makeRadio(EVENT_STREAM_LIMITS.teamRadio) }).teamRadio)
      .toHaveLength(EVENT_STREAM_LIMITS.teamRadio);
    expect(() => parseExtras({ teamRadio: makeRadio(EVENT_STREAM_LIMITS.teamRadio + 1) })).toThrow();

    const makeRc = (n: number) => Array.from({ length: n }, (_, i) => ({ ...notice(i, "NOTICE"), id: `rc-${i}` }));
    expect(parseExtras({ raceControl: makeRc(EVENT_STREAM_LIMITS.raceControl) }).raceControl)
      .toHaveLength(EVENT_STREAM_LIMITS.raceControl);
    expect(() => parseExtras({ raceControl: makeRc(EVENT_STREAM_LIMITS.raceControl + 1) })).toThrow();

    const makeWeather = (n: number): WeatherSample[] => Array.from({ length: n }, (_, i) => ({
      time: i, airTemperature: 20, trackTemperature: 30, humidity: 50, pressure: 1013, windSpeed: 2, windDirection: 0, rainfall: 0,
    }));
    expect(() => parseExtras({ weather: makeWeather(EVENT_STREAM_LIMITS.weather + 1) })).toThrow();

    const makeOvertakes = (n: number) => Array.from({ length: n }, (_, i) => ({
      id: `ot-${i}`, time: i, overtakingDriverID: "VER", overtakenDriverID: "NOR", position: 1,
    }));
    expect(() => parseExtras({ overtakes: makeOvertakes(EVENT_STREAM_LIMITS.overtakes + 1) })).toThrow();

    const makeLaps = (n: number) => Array.from({ length: n }, (_, i) => ({
      time: i, driverID: "VER", lapNumber: i + 1, isPitOutLap: false,
    }));
    expect(() => parseExtras({ lapTelemetry: makeLaps(EVENT_STREAM_LIMITS.lapTelemetry + 1) })).toThrow();
  });
});
