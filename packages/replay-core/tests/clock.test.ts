import { expect, test } from "bun:test";
import { ReplayClock, playbackRates } from "../clock";

test("all frame rates converge at the same integer microsecond", () => {
  for (const rate of playbackRates) {
    for (const hz of [24, 30, 60, 90, 120, 144]) {
      const clock = new ReplayClock(7_314);
      clock.setRate(rate);
      clock.play();
      for (let i = 0; i < hz * 180; i++) clock.advance(1 / hz);
      expect(clock.timeUs).toBe(180_000_000 * rate);
    }
  }
});

test("reset RAF timestamps on resume after backgrounding and buffering", () => {
  const clock = new ReplayClock(120);
  clock.play();
  clock.tick(100);
  clock.tick(150);
  expect(clock.timeUs).toBe(50_000);
  clock.setBackground(true);
  clock.setBuffering(true);
  clock.tick(450);
  clock.setBackground(false);
  expect(clock.playing).toBe(true);
  expect(clock.running).toBe(false);
  clock.tick(1_000);
  clock.setBuffering(false);
  clock.tick(60_000);
  expect(clock.timeUs).toBe(50_000);
  clock.tick(60_080);
  expect(clock.timeUs).toBe(130_000);
  clock.pause();
  clock.setBackground(true);
  clock.setBackground(false);
  clock.tick(90_000);
  expect(clock.playing).toBe(false);
  expect(clock.timeUs).toBe(130_000);
});

test("native stall limit, speed changes, end and restart", () => {
  const clock = new ReplayClock(3, 0.5);
  clock.toggle();
  clock.advance(10);
  expect(clock.time).toBe(0.75);
  clock.setRate(4);
  clock.advance(0.125);
  expect(clock.time).toBe(1.25);
  clock.seek(2.75);
  expect(clock.playing).toBe(true);
  clock.advance(0.25);
  expect(clock.time).toBe(3);
  expect(clock.playing).toBe(false);
  clock.toggle();
  expect(clock.time).toBe(0);
  expect(clock.playing).toBe(true);
  expect(clock.step(1 / 30)).toBe(0.033333);
  expect(clock.playing).toBe(false);
  expect(clock.step(-1)).toBe(0);
  expect(clock.seek(10)).toBe(3);
});

test("defensive inputs and stale timestamps do not corrupt time", () => {
  expect(() => new ReplayClock(Infinity)).toThrow();
  expect(() => new ReplayClock(-1)).toThrow();
  const clock = new ReplayClock(20, 2);
  expect(() => clock.setRate(0)).toThrow();
  clock.play();
  clock.tick(100);
  clock.tick(90);
  clock.tick(NaN);
  clock.tick(120);
  clock.advance(-1);
  clock.seek(NaN);
  expect(clock.timeUs).toBe(2_020_000);
  clock.seek(15);
  expect(clock.tick(300)).toBe(15);
  const empty = new ReplayClock(0);
  empty.play();
  expect(empty.playing).toBe(false);
});
