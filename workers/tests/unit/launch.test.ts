import { test, expect } from "bun:test";
import { AppLaunchTracker, F1Account } from "../../lib/launch";
import { LAUNCH_LOCK } from "../../lib/offline/lock";

function inject(target: object, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, writable: true, value });
  return () => {
    if (descriptor) Object.defineProperty(target, name, descriptor);
    else Reflect.deleteProperty(target, name);
  };
}

function createFakeLocks() {
  const queues = new Map<string, Promise<void>>();
  const requests: Array<{ name: string; mode: string }> = [];
  let active = 0;
  let maxActive = 0;
  const locks = {
    request<T>(name: string, options: { mode?: string }, callback: () => Promise<T> | T): Promise<T> {
      requests.push({ name, mode: options?.mode ?? "exclusive" });
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      queues.set(name, prev.then(() => gate));
      return prev.then(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise(resolve => setTimeout(resolve, 2));
          return await callback();
        } finally {
          active--;
          release();
        }
      });
    },
  };
  return { locks, requests, maxActive: () => maxActive };
}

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

test("concurrent cross-tab recordLaunchAsync serializes via LAUNCH_LOCK so only one launch is first", async () => {
  const fake = createFakeLocks();
  const restore = inject(navigator, "locks", fake.locks);
  try {
    const map = new Map<string, string>();
    const storage = () => ({
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
    });
    const tabs = Array.from({ length: 4 }, () => new AppLaunchTracker(storage));
    const results = await Promise.all(tabs.map(tab => tab.recordLaunchAsync()));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results[0]).toBe(true);
    expect(results.slice(1)).toEqual([false, false, false]);
    expect(map.get("app-launch-count")).toBe("4");
    expect(tabs[0].launchCount).toBe(4);
    expect(fake.maxActive()).toBe(1);
    expect(fake.requests).toHaveLength(4);
    expect(fake.requests.every(r => r.name === LAUNCH_LOCK && r.mode === "exclusive")).toBe(true);
  } finally {
    restore();
  }
});

test("same-instance concurrent recordLaunchAsync deduplicates and handles blocked storage", async () => {
  const fake = createFakeLocks();
  const restore = inject(navigator, "locks", fake.locks);
  try {
    const map = new Map<string, string>();
    const storage = () => ({
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
    });
    const tracker = new AppLaunchTracker(storage);
    const [a, b] = await Promise.all([tracker.recordLaunchAsync(), tracker.recordLaunchAsync()]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(map.get("app-launch-count")).toBe("1");
    expect(fake.requests).toHaveLength(1);

    const blocked = new AppLaunchTracker(() => { throw new Error("blocked"); });
    expect(await blocked.recordLaunchAsync()).toBe(true);
    await blocked.completeOnboardingAsync();
    expect(blocked.onboardingCompleted).toBe(true);
  } finally {
    restore();
  }
});
