import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createDemo } from "@stint/replay-core/demo";
import { circuits } from "@stint/replay-core/catalog";
import {
  emptyExtras, EVENT_STREAM_LIMITS, parseExtras, type DriverClassification, type RaceControlEvent, type TeamRadioClip,
} from "@stint/replay-core/events";
import type { ReplayManifest } from "@stint/replay-core/history/wire";
import { buildCatalog } from "../../../tools/web-export/catalog";
import { EventControls, EventProvider } from "../../components/events/EventHub";
import { Inventory, RaceControlPanel } from "../../components/events/RaceControl";
import {
  MAX_RADIO_DURATION_SECONDS, RADIO_TOO_LONG_MESSAGE, RadioPanel, validateDecodedRadioDuration, type useRadio,
} from "../../components/events/TeamRadio";
import { computeVirtualWindow, streamsFor } from "../../components/events/inspector";
import { messages } from "../../lib/audio/radio";
import { defaults } from "../../lib/preferences";
import type { HUDProps } from "../../lib/viewer";

const track = buildCatalog().tracks.find((item) => item.id === "monza")!;
const circuit = circuits.find((item) => item.id === "monza")!;
const demo = createDemo(track);

function makeRadioController(overrides: Partial<ReturnType<typeof useRadio>> = {}): ReturnType<typeof useRadio> {
  return {
    current: null,
    error: undefined,
    play: async () => {},
    stop: () => {},
    auto: false,
    setAuto: () => {},
    reducedMotion: true,
    ...overrides,
  };
}

describe("Events UI invariants (#56, #57, #72, #82, #83, #92)", () => {
  test("message-only race control is never presented as a green flag or Flags-included stream (#72)", () => {
    const raceControl: RaceControlEvent[] = [
      { id: "rc-1", time: 5, category: "Other", message: "CAR 4 (NOR) - 5 SECOND TIME PENALTY" },
      { id: "rc-2", time: 10, category: "Other", message: "CAR 1 (VER) TIME 1:21.300 DELETED - TRACK LIMITS" },
      { id: "rc-3", time: 15, category: "Flag", flag: "BLUE", scope: "Driver", message: "WAVED BLUE FLAG FOR CAR 18" },
    ];
    const extras = parseExtras({ raceControl });
    const manifest = { audio: [], streams: ["race_control"] } as unknown as ReplayManifest;

    expect(streamsFor({ manifest, extras }).Flags).toBe(false);
    expect(streamsFor({ manifest: { audio: [], streams: ["flags"] } as unknown as ReplayManifest, extras }).Flags).toBe(false);
    expect(streamsFor({ manifest: { audio: [], streams: ["race_control"] } as unknown as ReplayManifest }).Flags).toBe(false);
    expect(streamsFor({ manifest: { audio: [], streams: ["flags"] } as unknown as ReplayManifest }).Flags).toBe(true);

    const panelHtml = renderToStaticMarkup(createElement(RaceControlPanel, {
      replay: { ...demo, extras },
      frame: demo.sample(20)!,
      flag: "green",
      prefs: defaults,
      onSeek() {},
    }));
    expect(panelHtml).toContain("No flag feed");
    expect(panelHtml).toContain('aria-label="Track status: No flag feed"');
    expect(panelHtml).not.toContain('data-flag="green"');
    expect(panelHtml).not.toContain("Green flag");

    const controlsHtml = renderToStaticMarkup(createElement(EventProvider, {
      replay: { ...demo, extras },
      circuit,
      lighting: "day",
      frame: demo.sample(20)!,
      prefs: defaults,
      reducedMotion: true,
      playing: false,
      buffering: false,
      seekRevision: 0,
      weather: null,
      weatherOverride: "auto",
      onWeather() {},
      onSeek() {},
      onSelectDriver() {},
      onOpenChange() {},
      children: createElement(EventControls),
    } as unknown as HUDProps & { children: ReturnType<typeof createElement>; onOpenChange: (open: boolean) => void }));
    expect(controlsHtml).toContain('aria-description="No flag feed"');
    expect(controlsHtml).not.toContain('aria-description="Green flag');

    const withFlag = parseExtras({
      raceControl: [...raceControl, { id: "rc-4", time: 20, category: "Flag", flag: "GREEN", message: "TRACK CLEAR" }],
    });
    expect(streamsFor({ manifest, extras: withFlag }).Flags).toBe(true);
    const flaggedPanelHtml = renderToStaticMarkup(createElement(RaceControlPanel, {
      replay: { ...demo, extras: withFlag },
      frame: demo.sample(20)!,
      flag: "green",
      prefs: defaults,
      onSeek() {},
    }));
    expect(flaggedPanelHtml).toContain('data-flag="green"');
    expect(flaggedPanelHtml).toContain("Green flag");
  });

  test("Inventory never renders incomplete positionless finished rows as classified positions (#56, #57)", () => {
    const rawExtras = {
      ...emptyExtras,
      classifications: [
        { driverID: "STR", status: "finished", lapsCompleted: 43 } as DriverClassification,
        { driverID: "VER", status: "finished", finishPosition: 1, lapsCompleted: 53, points: 25 } as DriverClassification,
        { driverID: "PIA", status: "dnf", lapsCompleted: 12, points: 0 } as DriverClassification,
      ],
    };
    const html = renderToStaticMarkup(createElement(Inventory, {
      replay: { ...demo, source: "historical", extras: rawExtras },
      frame: demo.sample(demo.duration)!,
      prefs: defaults,
      onSeek() {},
    }));
    expect(html).toContain("Final classification");
    expect(html).toContain("VER");
    expect(html).toContain("PIA");
    expect(html).not.toContain("STR");

    const onlyBroken = {
      ...emptyExtras,
      classifications: [{ driverID: "STR", status: "finished" } as DriverClassification],
    };
    expect(streamsFor({ extras: onlyBroken }).Results).toBe(false);
    const brokenHtml = renderToStaticMarkup(createElement(Inventory, {
      replay: { ...demo, source: "historical", extras: onlyBroken },
      frame: demo.sample(demo.duration)!,
      prefs: defaults,
      onSeek() {},
    }));
    expect(brokenHtml).not.toContain("Final classification");
  });

  test("computeVirtualWindow bounds DOM rows and clamps edge scroll positions (#83)", () => {
    expect(computeVirtualWindow({ total: 0, scrollTop: 0, viewportHeight: 320, rowHeight: 72 })).toEqual({
      start: 0, end: 0, paddingTop: 0, paddingBottom: 0, virtualized: false,
    });
    expect(computeVirtualWindow({ total: 87, scrollTop: 0, viewportHeight: 320, rowHeight: 44, eagerLimit: 100 })).toEqual({
      start: 0, end: 87, paddingTop: 0, paddingBottom: 0, virtualized: false,
    });

    const top = computeVirtualWindow({ total: 4_000, scrollTop: 0, viewportHeight: 320, rowHeight: 72 });
    expect(top.virtualized).toBe(true);
    expect(top.start).toBe(0);
    expect(top.end).toBeLessThanOrEqual(25);
    expect(top.paddingTop).toBe(0);
    expect(top.paddingBottom).toBe((4_000 - top.end) * 72);

    const mid = computeVirtualWindow({ total: 4_000, scrollTop: 72_000, viewportHeight: 320, rowHeight: 72 });
    expect(mid.virtualized).toBe(true);
    expect(mid.end - mid.start).toBeLessThanOrEqual(30);
    expect(mid.start).toBeGreaterThan(980);
    expect(mid.end).toBeLessThan(1020);

    const bottom = computeVirtualWindow({ total: 1_000, scrollTop: Infinity, viewportHeight: 320, rowHeight: 120, eagerLimit: 40 });
    expect(bottom.virtualized).toBe(true);
    expect(bottom.end).toBe(1_000);
    expect(bottom.end - bottom.start).toBeLessThanOrEqual(20);
    expect(bottom.paddingBottom).toBe(0);
    expect(bottom.paddingTop).toBe(bottom.start * 120);
  });

  test("RaceControlPanel and RadioPanel virtualize maximum-size timestamp-zero prefixes (#83)", () => {
    const raceControl: RaceControlEvent[] = Array.from({ length: EVENT_STREAM_LIMITS.raceControl }, (_, i) => ({
      id: `rc-${i}`,
      time: 0,
      category: i === 0 ? "Flag" : "Other",
      flag: i === 0 ? "GREEN" : undefined,
      message: `Event ${i}`,
    }));
    const rcHtml = renderToStaticMarkup(createElement(RaceControlPanel, {
      replay: { ...demo, extras: parseExtras({ raceControl }) },
      frame: demo.sample(0)!,
      flag: "green",
      prefs: defaults,
      onSeek() {},
    }));
    expect(rcHtml).toContain('data-virtualized="true"');
    expect(rcHtml).toContain(`data-total-count="${EVENT_STREAM_LIMITS.raceControl}"`);
    const rcRows = rcHtml.match(/title="Jump to 00:00"/g) ?? [];
    expect(rcRows.length).toBeGreaterThan(0);
    expect(rcRows.length).toBeLessThanOrEqual(30);
    // Newest event (reverse order) is rendered at the top of the initial window.
    expect(rcHtml).toContain(`Event ${EVENT_STREAM_LIMITS.raceControl - 1}`);
    expect(rcHtml).not.toContain("Event 0");

    const teamRadio: TeamRadioClip[] = Array.from({ length: EVENT_STREAM_LIMITS.teamRadio }, (_, i) => ({
      id: `clip-${i}`,
      time: 0,
      driverID: "NOR",
      driverNumber: 4,
      driverName: "Lando Norris",
      teamColor: "#FF8000",
      transcript: `Call ${i}`,
    }));
    const radioHtml = renderToStaticMarkup(createElement(RadioPanel, {
      replay: { ...demo, extras: parseExtras({ teamRadio }) },
      frame: demo.sample(0)!,
      selectedDriverId: "",
      onSeek() {},
      onSelectDriver() {},
      radio: makeRadioController(),
    }));
    expect(radioHtml).toContain('data-virtualized="true"');
    expect(radioHtml).toContain(`data-total-count="${EVENT_STREAM_LIMITS.teamRadio}"`);
    const radioArticles = radioHtml.match(/<article\b/g) ?? [];
    expect(radioArticles.length).toBeGreaterThan(0);
    expect(radioArticles.length).toBeLessThanOrEqual(30);
    // Bottom-pinned window renders the newest radio calls first.
    expect(radioHtml).toContain(`Call ${EVENT_STREAM_LIMITS.teamRadio - 1}`);
    expect(radioHtml).not.toContain("Call 0");
  });

  test("RadioPanel handles duplicate unparsed clip IDs with unique keys and isolated active state (#92)", () => {
    const dupClips: TeamRadioClip[] = [
      { id: "dup", time: 1, driverID: "NOR", driverNumber: 4, driverName: "Lando Norris", teamColor: "#FF8000", transcript: "First" },
      { id: "dup", time: 2, driverID: "NOR", driverNumber: 4, driverName: "Lando Norris", teamColor: "#FF8000", transcript: "Second" },
    ];
    const html = renderToStaticMarkup(createElement(RadioPanel, {
      replay: { ...demo, extras: { ...emptyExtras, teamRadio: dupClips } },
      frame: demo.sample(5)!,
      selectedDriverId: "",
      onSeek() {},
      onSelectDriver() {},
      radio: makeRadioController({
        current: { id: "dup", key: "dup#1", elapsed: 1, duration: 5, loading: false, local: true },
      }),
    }));
    expect(html).toContain('data-testid="radio-play-dup"');
    expect(html).toContain('data-testid="radio-play-dup#1"');
    expect(html).toMatch(/data-testid="radio-play-dup" data-playing="false"/);
    expect(html).toMatch(/data-testid="radio-play-dup#1" data-playing="true"/);
  });

  test("validateDecodedRadioDuration bounds decoded PCM duration safely (#82)", () => {
    expect(MAX_RADIO_DURATION_SECONDS).toBe(180);
    expect(validateDecodedRadioDuration({ duration: 0.25 })).toBe(0.25);
    expect(validateDecodedRadioDuration({ duration: 42 })).toBe(42);
    expect(validateDecodedRadioDuration({ duration: MAX_RADIO_DURATION_SECONDS })).toBe(MAX_RADIO_DURATION_SECONDS);

    for (const invalid of [0, -1, NaN, Infinity, -Infinity]) {
      expect(() => validateDecodedRadioDuration({ duration: invalid })).toThrow(messages.decode);
    }
    expect(() => validateDecodedRadioDuration({ duration: MAX_RADIO_DURATION_SECONDS + 0.001 }))
      .toThrow(RADIO_TOO_LONG_MESSAGE);
    expect(() => validateDecodedRadioDuration({ duration: 3600 }))
      .toThrow(RADIO_TOO_LONG_MESSAGE);
    // Oversized decoded PCM footprint (e.g. high channel count / frame count) is also rejected.
    expect(() => validateDecodedRadioDuration({ duration: 10, length: 48_000 * 100, numberOfChannels: 8, sampleRate: 48_000 }))
      .toThrow(RADIO_TOO_LONG_MESSAGE);
  });
});
