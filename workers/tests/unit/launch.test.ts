import { test, expect } from "bun:test";
import { AppLaunchTracker, F1Account } from "../../lib/launch";

test("one first launch even if the app mounts twice and reloads before completion", () => {
  const map = new Map<string,string>();
  const storage = () => ({ getItem: (k:string) => map.get(k) ?? null, setItem: (k:string,v:string) => {map.set(k,v);} });
  const first = new AppLaunchTracker(storage);
  expect(first.recordLaunch()).toBe(true);
  expect(first.recordLaunch()).toBe(true);
  expect(first.launchCount).toBe(1);
  const second = new AppLaunchTracker(storage);
  expect(second.recordLaunch()).toBe(false);
  expect(second.launchCount).toBe(2);
  second.completeOnboarding();
  expect(new AppLaunchTracker(storage).onboardingCompleted).toBe(true);
  expect(new AppLaunchTracker(storage).recordLaunch("?onboardingCompleted=0&launchCount=1")).toBe(true);
});
test("blocked storage and opt-out", () => {
  const blocked = () => { throw new Error("blocked"); };
  const tracker = new AppLaunchTracker(blocked);
  expect(tracker.recordLaunch()).toBe(true);
  tracker.completeOnboarding();
  expect(tracker.onboardingCompleted).toBe(true);
  expect(new AppLaunchTracker(blocked).recordLaunch("?onboardingCompleted=1")).toBe(false);
  expect(F1Account.loginURL).toBe("https://account.formula1.com/#/en/login");
});
