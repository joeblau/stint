import { describe, expect, test } from "bun:test";
import { circuits, season } from "@stint/replay-core/catalog";
import { findCircuits, monthGrid, weekendDates, weekendStatus } from "../../components/calendar/dates";
import { FlyoverDrag, flyoverTarget } from "../../components/calendar/flyoverInput";

describe("Season calendar", () => {
  test("every local race weekend appears on the right days of a Monday-first calendar", () => {
    const days = Array.from({ length: 12 }, (_, i) => monthGrid(2026, i + 1, season)).flat();
    expect(days.filter(Boolean)).toHaveLength(365);
    for (const race of season) {
      const dates = days.filter(day => day?.race === race).map(day => day!.date);
      expect(dates).toHaveLength(3);
      expect(dates.at(0)).toBe(race.startDate);
      expect(dates.at(-1)).toBe(race.endDate);
    }
    expect(monthGrid(2026, 9, season)[4]?.race?.id).toBe("monza");
    expect(monthGrid(2026, 11, season)[6]?.race?.id).toBe("mexicocity");
    expect(monthGrid(2026, 11, season)[7]?.race).toBeUndefined();
  });

  test("compact dates keep both months and skip unscheduled circuits", () => {
    const dates = (id: string) => weekendDates(circuits.find(c => c.id === id)!);
    expect(dates("monza")).toBe("4–6 Sep");
    expect(dates("mexicocity")).toBe("30 Oct–1 Nov");
    expect(dates("imola")).toBe("");
  });

  test("status switches at midnight where the event happens, including the day after the race", () => {
    const status = (id: string, now: string) =>
      weekendStatus(circuits.find(c => c.id === id)!, Date.parse(now));
    expect(status("suzuka", "2026-03-26T14:59:59Z")).toBe("Upcoming");
    expect(status("suzuka", "2026-03-26T15:00:00Z")).toBe("Race weekend");
    expect(status("lasvegas", "2026-11-22T07:59:59Z")).toBe("Race weekend");
    expect(status("lasvegas", "2026-11-22T08:00:00Z")).toBe("Completed");
    expect(status("imola", "2026-01-01T00:00:00Z")).toBeNull();
  });

  test("search covers the complete archive, country, city and accented track names", () => {
    const ids = (query: string) => findCircuits(circuits, query).map(c => c.id);
    expect(ids("")).toHaveLength(40);
    expect(ids("  sao  PAULO ")).toEqual(["interlagos"]);
    expect(ids("nurburgring")).toEqual(["nurburgring"]);
    expect(ids("Spa Francorchamps")).toEqual(["spafrancorchamps"]);
    expect(ids("Italy")).toEqual(expect.arrayContaining(["monza", "imola", "mugello"]));
    expect(ids("Italy Imola")).toEqual(["imola"]);
    expect(ids("nonexistent track")).toHaveLength(0);
  });
});

describe("Circuit flyover controls", () => {
  test("dragging pauses the clock and restores playback only for the original pointer", () => {
    const clock = {
      playing: true, suspended: false, duration: 300, seconds: 0,
      setPlaying(playing: boolean) { this.playing = playing; },
      seek(seconds: number) { this.seconds = seconds; },
    };
    const drag = new FlyoverDrag(clock);
    const slider = { left: 20, width: 112 };
    expect(drag.begin(1)).toBe(true);
    expect(clock.playing).toBe(false);
    expect(drag.begin(2)).toBe(false);
    drag.move(1, 76, slider);
    expect(clock.seconds).toBe(150);
    drag.move(2, 126, slider);
    drag.finish(2);
    expect(clock.seconds).toBe(150);
    expect(clock.playing).toBe(false);
    drag.move(1, -5, slider);
    expect(clock.seconds).toBe(0);
    drag.move(1, 500, slider);
    expect(clock.seconds).toBe(300);
    drag.finish(1);
    expect(clock.playing).toBe(true);
    expect(drag.active).toBe(false);
    clock.setPlaying(false);
    drag.begin(3);
    drag.finish();
    expect(clock.playing).toBe(false);
    clock.suspended = true;
    expect(drag.begin(4)).toBe(false);
  });

  test("keyboard seeking stays within the pass and ignores unrelated keys", () => {
    expect(flyoverTarget("ArrowLeft", false, 20, 90)).toBe(15);
    expect(flyoverTarget("ArrowRight", true, 20, 90)).toBe(50);
    expect(flyoverTarget("ArrowDown", true, 20, 90)).toBe(0);
    expect(flyoverTarget("ArrowUp", false, 87, 90)).toBe(90);
    expect(flyoverTarget("Home", false, 17, 90)).toBe(0);
    expect(flyoverTarget("End", false, 17, 90)).toBe(90);
    expect(flyoverTarget("Tab", false, 17, 90)).toBeNull();
  });
});
