import { expect, test } from "bun:test";
import { season } from "../catalog";
import { dateLabel, includesDay, isCompleted, nextRace, racePackEligibility } from "../season";

test("weekends include all local days and the end-of-season boundary", () => {
  const mexico = season.find(race => race.id === "mexicocity")!;
  expect(dateLabel(mexico)).toBe("30 Oct–1 Nov");
  expect(includesDay(mexico, 10, 30)).toBeTrue();
  expect(includesDay(mexico, 11, 1)).toBeTrue();
  expect(includesDay(mexico, 11, 2)).toBeFalse();
  expect(nextRace(Date.parse("2026-01-01"))).toBe(season[0]);
  expect(nextRace(Date.parse("2026-12-31"))).toBeNull();
  const vegas = season.find(race => race.id === "lasvegas")!;
  expect(isCompleted(vegas, Date.parse("2026-11-22T07:59:59Z"))).toBeFalse();
  expect(isCompleted(vegas, Date.parse("2026-11-22T08:00:00Z"))).toBeTrue();
});

test("pack eligibility gives exported replay precedence and otherwise waits thirty minutes", () => {
  const race = season[0];
  const end = Date.parse("2026-03-08T06:00:00Z");
  expect(racePackEligibility(race, end, { [race.id]: "historical" })).toBeTrue();
  expect(racePackEligibility(race, end, {})).toBeFalse();
  expect(racePackEligibility(race, end + 1799999, {}, end)).toBeFalse();
  expect(racePackEligibility(race, end + 1800000, {}, end)).toBeTrue();
  expect(racePackEligibility(race, end + 86400000, {})).toBeTrue();
});
