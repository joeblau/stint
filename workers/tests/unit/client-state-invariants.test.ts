import { describe, expect, test } from "bun:test";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PREFERENCES_KEY,
  PreferencesStore,
  defaults,
  mergePreferences,
  patchPreferences,
  readPreferences,
} from "../../lib/preferences";
import AudioSettings from "../../components/AudioSettings";
import StorageDashboard, { runGuardedRefresh, type StorageSnapshot } from "../../components/StorageDashboard";
import { AppLaunchTracker } from "../../lib/launch";
import { LAUNCH_LOCK, PREFS_LOCK } from "../../lib/offline/lock";
import type { Preferences, PreferencesPatch } from "../../lib/viewer";
import type { Entry } from "../../lib/offline/storage";

function inject(target: object, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, writable: true, value });
  return () => {
    if (descriptor) Object.defineProperty(target, name, descriptor);
    else Reflect.deleteProperty(target, name);
  };
}

function createMemoryStorage(): Storage & { backing: Map<string, string> } {
  const backing = new Map<string, string>();
  return {
    backing,
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.has(key) ? backing.get(key)! : null;
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      backing.set(key, String(value));
    },
  };
}

function createSerializedWebLocks(delayMs = 2) {
  const queues = new Map<string, Promise<void>>();
  const requests: Array<{ name: string; mode: string }> = [];
  const activeByName = new Map<string, number>();
  const maxActiveByName = new Map<string, number>();

  const locks = {
    request<T>(
      name: string,
      options: { mode?: string } | (() => Promise<T> | T),
      maybeCallback?: () => Promise<T> | T,
    ): Promise<T> {
      const mode = typeof options === "function" ? "exclusive" : (options?.mode ?? "exclusive");
      const callback = typeof options === "function" ? options : maybeCallback!;
      requests.push({ name, mode });
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      queues.set(name, prev.then(() => gate));
      return prev.then(async () => {
        const current = (activeByName.get(name) ?? 0) + 1;
        activeByName.set(name, current);
        maxActiveByName.set(name, Math.max(maxActiveByName.get(name) ?? 0, current));
        try {
          if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
          return await callback();
        } finally {
          activeByName.set(name, (activeByName.get(name) ?? 1) - 1);
          release();
        }
      });
    },
  };

  return {
    locks,
    requests,
    maxActive: (name: string) => maxActiveByName.get(name) ?? 0,
  };
}

function storageEvent(init: { key: string | null; newValue?: string | null; storageArea?: Storage | null }) {
  return Object.assign(new Event("storage"), {
    key: init.key,
    newValue: init.newValue ?? null,
    storageArea: init.storageArea ?? null,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function collectElements(node: ReactNode, out: Array<ReactElement<Record<string, unknown>>> = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
  } else if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function renderAudioSettingsTree(prefs: Preferences, update: (patch: PreferencesPatch) => void) {
  let tree: ReactNode = null;
  function Capture() {
    tree = AudioSettings({ prefs, update });
    return null;
  }
  renderToStaticMarkup(createElement(Capture));
  return collectElements(tree);
}

describe("#103 cross-tab preferences invariants", () => {
  test("concurrent cross-tab patches to different fields preserve both fields and sync via storage event", async () => {
    const shared = createMemoryStorage();
    const fakeLocks = createSerializedWebLocks(3);
    const restore = [
      inject(navigator, "locks", fakeLocks.locks),
      inject(globalThis, "localStorage", shared),
    ];

    try {
      const winA = new EventTarget();
      const winB = new EventTarget();
      const tabA = new PreferencesStore(() => shared);
      const tabB = new PreferencesStore(() => shared);
      const seenA: Preferences[] = [];
      const seenB: Preferences[] = [];
      const unsubA = tabA.subscribe(next => seenA.push(next), winA);
      const unsubB = tabB.subscribe(next => seenB.push(next), winB);

      // Both tabs start from defaults with stale independent memory.
      tabA.hydrate();
      tabB.hydrate();
      expect(tabA.snapshot.audio).toBe(false);
      expect(tabB.snapshot.satellite).toBe(false);

      // Both tabs concurrently patch unrelated preference keys before seeing each other's writes.
      const writeA = tabA.update({ audio: true });
      const writeB = tabB.update({ satellite: true });

      // Optimistic updates apply immediately for UI responsiveness.
      expect(tabA.snapshot.audio).toBe(true);
      expect(tabB.snapshot.satellite).toBe(true);

      await Promise.all([writeA, writeB]);

      // Persisted state preserves BOTH fields instead of clobbering audio back to false.
      const persisted = readPreferences(() => shared);
      expect(persisted.audio).toBe(true);
      expect(persisted.satellite).toBe(true);

      // Writes were serialized under PREFS_LOCK exclusively.
      expect(fakeLocks.requests).toHaveLength(2);
      expect(fakeLocks.requests.every(r => r.name === PREFS_LOCK && r.mode === "exclusive")).toBe(true);
      expect(fakeLocks.maxActive(PREFS_LOCK)).toBe(1);

      // Browser delivers Tab B's storage event to Tab A -> Tab A converges immediately.
      winA.dispatchEvent(
        storageEvent({
          key: PREFERENCES_KEY,
          newValue: shared.getItem(PREFERENCES_KEY),
          storageArea: shared,
        }),
      );
      expect(tabA.snapshot.audio).toBe(true);
      expect(tabA.snapshot.satellite).toBe(true);
      expect(seenA.at(-1)).toMatchObject({ audio: true, satellite: true });
      expect(tabB.snapshot).toMatchObject({ audio: true, satellite: true });
      expect(seenB.at(-1)).toMatchObject({ audio: true, satellite: true });

      unsubA();
      unsubB();
    } finally {
      for (const undo of restore) undo();
    }
  });

  test("storage events ignore unrelated keys/areas, preserve in-flight local patches, and handle storage clear", async () => {
    const shared = createMemoryStorage();
    const otherArea = createMemoryStorage();
    const hold = deferred<void>();
    const fakeLocks = createSerializedWebLocks(0);
    const restore = [
      inject(navigator, "locks", fakeLocks.locks),
      inject(globalThis, "localStorage", shared),
    ];

    try {
      const win = new EventTarget();
      const store = new PreferencesStore(() => shared);
      const events: Preferences[] = [];
      const unsubscribe = store.subscribe(next => events.push(next), win);
      store.hydrate();

      // Unrelated localStorage key (e.g. lock lease key) does not trigger updates.
      shared.setItem("stint:lock:stint-prefs-v1", '{"mode":"exclusive"}');
      win.dispatchEvent(storageEvent({ key: "stint:lock:stint-prefs-v1", newValue: '{"mode":"exclusive"}', storageArea: shared }));
      expect(events).toHaveLength(0);

      // Events from a different storageArea (e.g. sessionStorage) are ignored.
      win.dispatchEvent(
        storageEvent({
          key: PREFERENCES_KEY,
          newValue: JSON.stringify({ units: "mph" }),
          storageArea: otherArea,
        }),
      );
      expect(events).toHaveLength(0);
      expect(store.snapshot.units).toBe("km/h");

      // Hold PREFS_LOCK so Tab A's patch stays in-flight while Tab B's storage event arrives.
      const lockHolder = fakeLocks.locks.request(PREFS_LOCK, { mode: "exclusive" }, () => hold.promise);
      const pendingTilt = store.update({ tilt: true });
      expect(store.snapshot.tilt).toBe(true);

      // Another tab updates units + volumes and emits storage event.
      const remotePayload = JSON.stringify({
        ...defaults,
        units: "mph",
        quality: "high",
        volumes: { engine: 0.4, radio: 0.7, music: 0.2 },
      });
      shared.setItem(PREFERENCES_KEY, remotePayload);
      win.dispatchEvent(storageEvent({ key: PREFERENCES_KEY, newValue: remotePayload, storageArea: shared }));

      // Tab A sees remote fields immediately WITHOUT losing its still-pending local tilt patch.
      expect(store.snapshot.units).toBe("mph");
      expect(store.snapshot.quality).toBe("high");
      expect(store.snapshot.volumes).toEqual({ engine: 0.4, radio: 0.7, music: 0.2 });
      expect(store.snapshot.tilt).toBe(true);

      // Release lock: pending tilt patch reads fresh storage and commits merged state.
      hold.resolve();
      await Promise.all([lockHolder, pendingTilt]);
      const finalStored = readPreferences(() => shared);
      expect(finalStored.units).toBe("mph");
      expect(finalStored.quality).toBe("high");
      expect(finalStored.volumes).toEqual({ engine: 0.4, radio: 0.7, music: 0.2 });
      expect(finalStored.tilt).toBe(true);

      // Storage clear (key === null) resets to defaults.
      shared.clear();
      win.dispatchEvent(storageEvent({ key: null, newValue: null, storageArea: shared }));
      expect(store.snapshot).toEqual(defaults);

      // Unsubscribe detaches storage listener cleanly.
      const countBefore = events.length;
      unsubscribe();
      const afterPayload = JSON.stringify({ ...defaults, audio: true });
      shared.setItem(PREFERENCES_KEY, afterPayload);
      win.dispatchEvent(storageEvent({ key: PREFERENCES_KEY, newValue: afterPayload, storageArea: shared }));
      expect(events).toHaveLength(countBefore);
    } finally {
      for (const undo of restore) undo();
    }
  });

  test("rapid in-tab patches never flicker and fallback localStorage lease lock serializes concurrent patchPreferences", async () => {
    const shared = createMemoryStorage();
    const restore = [
      inject(navigator, "locks", undefined),
      inject(globalThis, "localStorage", shared),
    ];

    try {
      const store = new PreferencesStore(() => shared);
      const snapshots: Preferences[] = [];
      const unsub = store.subscribe(next => snapshots.push(next), null);
      store.hydrate();

      const p1 = store.update({ audio: true });
      const p2 = store.update({ tilt: true });
      const p3 = store.update({ carScale: 1.5 });
      const idxAfterAllQueued = snapshots.length - 1;

      expect(store.snapshot).toMatchObject({ audio: true, tilt: true, carScale: 1.5 });
      await Promise.all([p1, p2, p3]);

      // None of the snapshots emitted after all three patches were queued reverted any field.
      for (const snap of snapshots.slice(idxAfterAllQueued)) {
        expect(snap.audio).toBe(true);
        expect(snap.tilt).toBe(true);
        expect(snap.carScale).toBe(1.5);
      }

      // Concurrent patchPreferences calls using fallback localStorage lease lock preserve all keys.
      await Promise.all([
        patchPreferences({ units: "mph" }, () => shared),
        patchPreferences({ photorealReplay: true }, () => shared),
        patchPreferences({ volumes: { engine: 0.25 } }, () => shared),
      ]);
      const finalPrefs = readPreferences(() => shared);
      expect(finalPrefs).toMatchObject({
        audio: true,
        tilt: true,
        carScale: 1.5,
        units: "mph",
        photorealReplay: true,
        volumes: { engine: 0.25, radio: 1, music: 1 },
      });
      expect(shared.getItem(`stint:lock:${PREFS_LOCK}`)).toBeNull();

      // Blocked storage keeps session-only updates functional without throwing.
      const blockedStore = new PreferencesStore(() => {
        throw new Error("storage blocked");
      });
      const updated = await blockedStore.update({ reducedMotion: true });
      expect(updated.reducedMotion).toBe(true);
      expect(blockedStore.snapshot.reducedMotion).toBe(true);

      // Quota-exceeded storage (getItem works, setItem throws) preserves prior session-only patches.
      const quotaStore = new PreferencesStore(() => ({
        getItem: () => null,
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      }));
      await quotaStore.update({ audio: true });
      await quotaStore.update({ tilt: true });
      expect(quotaStore.snapshot).toMatchObject({ audio: true, tilt: true });

      unsub();
    } finally {
      for (const undo of restore) undo();
    }
  });

  test("concurrent cross-tab single-channel volume patches preserve all channels without clobbering", async () => {
    const shared = createMemoryStorage();
    const initial: Preferences = {
      ...defaults,
      volumes: { engine: 1, radio: 0.6, music: 1 },
    };
    shared.setItem(PREFERENCES_KEY, JSON.stringify(initial));

    const fakeLocks = createSerializedWebLocks(3);
    const restore = [
      inject(navigator, "locks", fakeLocks.locks),
      inject(globalThis, "localStorage", shared),
    ];

    try {
      const winA = new EventTarget();
      const winB = new EventTarget();
      const tabA = new PreferencesStore(() => shared);
      const tabB = new PreferencesStore(() => shared);
      const unsubA = tabA.subscribe(() => {}, winA);
      const unsubB = tabB.subscribe(() => {}, winB);

      tabA.hydrate();
      tabB.hydrate();

      // Tab A updates engine while Tab B concurrently updates music; radio stays untouched.
      const patchA: PreferencesPatch = { volumes: { engine: 0.25 } };
      const writeA = tabA.update(patchA);
      // Mutating caller's nested patch object after queueing must not corrupt pending state.
      patchA.volumes!.engine = 0.99;
      patchA.volumes!.music = 0.05;

      const writeB = tabB.update({ volumes: { music: 0.8 } });

      expect(tabA.snapshot.volumes).toEqual({ engine: 0.25, radio: 0.6, music: 1 });
      expect(tabB.snapshot.volumes).toEqual({ engine: 1, radio: 0.6, music: 0.8 });

      await Promise.all([writeA, writeB]);

      const persisted = readPreferences(() => shared);
      expect(persisted.volumes).toEqual({ engine: 0.25, radio: 0.6, music: 0.8 });

      // Storage event brings Tab A in sync with Tab B's music update without losing engine.
      winA.dispatchEvent(
        storageEvent({
          key: PREFERENCES_KEY,
          newValue: shared.getItem(PREFERENCES_KEY),
          storageArea: shared,
        }),
      );
      expect(tabA.snapshot.volumes).toEqual({ engine: 0.25, radio: 0.6, music: 0.8 });
      expect(tabB.snapshot.volumes).toEqual({ engine: 0.25, radio: 0.6, music: 0.8 });

      // In-flight single-channel volume patch survives a concurrent storage event on other channels.
      const hold = deferred<void>();
      const lockHolder = fakeLocks.locks.request(PREFS_LOCK, { mode: "exclusive" }, () => hold.promise);
      const pendingEngine = tabA.update({ volumes: { engine: 0.35 } });
      expect(tabA.snapshot.volumes).toEqual({ engine: 0.35, radio: 0.6, music: 0.8 });

      const remotePayload = JSON.stringify({
        ...persisted,
        volumes: { engine: 0.25, radio: 0.4, music: 0.9 },
      });
      shared.setItem(PREFERENCES_KEY, remotePayload);
      winA.dispatchEvent(storageEvent({ key: PREFERENCES_KEY, newValue: remotePayload, storageArea: shared }));

      expect(tabA.snapshot.volumes).toEqual({ engine: 0.35, radio: 0.4, music: 0.9 });

      hold.resolve();
      await Promise.all([lockHolder, pendingEngine]);
      expect(readPreferences(() => shared).volumes).toEqual({ engine: 0.35, radio: 0.4, music: 0.9 });
      expect(tabA.snapshot.volumes).toEqual({ engine: 0.35, radio: 0.4, music: 0.9 });

      // mergePreferences deep-merges only defined finite volume keys onto base.volumes.
      expect(
        mergePreferences(initial, { volumes: { engine: 0, radio: undefined, music: Number.NaN } }).volumes,
      ).toEqual({ engine: 0, radio: 0.6, music: 1 });
      expect(mergePreferences(initial, { volumes: { music: 1.5, engine: -0.2 } }).volumes).toEqual({
        engine: 0,
        radio: 0.6,
        music: 1,
      });

      unsubA();
      unsubB();
    } finally {
      for (const undo of restore) undo();
    }
  });

  test("AudioSettings emits single-channel volume patches so concurrent tab slider drags do not clobber", async () => {
    const initial: Preferences = {
      ...defaults,
      volumes: { engine: 0.9, radio: 0.6, music: 0.7 },
    };

    // 1. Direct inspection of each AudioSettings range input onChange patch.
    const emitted: PreferencesPatch[] = [];
    const elements = renderAudioSettingsTree(initial, patch => emitted.push(patch));
    const slider = (channel: "engine" | "radio" | "music") =>
      elements.find(el => el.type === "input" && el.props["data-testid"] === `audio-volume-${channel}`)!;

    const trigger = (channel: "engine" | "radio" | "music", percent: string) => {
      const onChange = slider(channel).props.onChange as (event: { target: { value: string } }) => void;
      onChange({ target: { value: percent } });
    };

    trigger("engine", "25");
    trigger("radio", "45");
    trigger("music", "80");

    expect(emitted).toEqual([
      { volumes: { engine: 0.25 } },
      { volumes: { radio: 0.45 } },
      { volumes: { music: 0.8 } },
    ]);
    expect(Object.keys(emitted[0].volumes!)).toEqual(["engine"]);
    expect(Object.keys(emitted[1].volumes!)).toEqual(["radio"]);
    expect(Object.keys(emitted[2].volumes!)).toEqual(["music"]);

    // 2. End-to-end cross-tab AudioSettings slider interaction with stale in-memory prefs snapshots.
    const shared = createMemoryStorage();
    shared.setItem(PREFERENCES_KEY, JSON.stringify(initial));
    const fakeLocks = createSerializedWebLocks(3);
    const restore = [
      inject(navigator, "locks", fakeLocks.locks),
      inject(globalThis, "localStorage", shared),
    ];

    try {
      const tabA = new PreferencesStore(() => shared);
      const tabB = new PreferencesStore(() => shared);
      tabA.hydrate();
      tabB.hydrate();

      const writes: Promise<Preferences>[] = [];
      const treeA = renderAudioSettingsTree(tabA.snapshot, patch => {
        writes.push(tabA.update(patch));
      });
      const treeB = renderAudioSettingsTree(tabB.snapshot, patch => {
        writes.push(tabB.update(patch));
      });

      const engineSliderA = treeA.find(el => el.type === "input" && el.props["data-testid"] === "audio-volume-engine")!;
      const musicSliderB = treeB.find(el => el.type === "input" && el.props["data-testid"] === "audio-volume-music")!;

      (engineSliderA.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "25" } });
      (musicSliderB.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "80" } });

      await Promise.all(writes);

      expect(readPreferences(() => shared).volumes).toEqual({
        engine: 0.25,
        radio: 0.6,
        music: 0.8,
      });
    } finally {
      for (const undo of restore) undo();
    }
  });
});

describe("#108 StorageDashboard refresh generation and unmount invariants", () => {
  const sampleEntry = (id: string, totalBytes: number): Entry => ({
    id,
    totalBytes,
    exclusiveBytes: totalBytes,
    source: "historical",
    revision: "rev1234567890",
    state: { status: "saved", bytes: totalBytes, total: totalBytes, source: "historical", revision: "rev1234567890" },
  });

  test("out-of-order async refreshes commit only the latest generation (pre-clear slow A cannot overwrite post-clear B)", async () => {
    const generationRef = { current: 0 };
    const mountedRef = { current: true };
    const preClear = deferred<StorageSnapshot>();
    const postClear = deferred<StorageSnapshot>();
    const committed: StorageSnapshot[] = [];

    const refreshA = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: () => preClear.promise,
      commit: snap => committed.push(snap),
    });
    const refreshB = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: () => postClear.promise,
      commit: snap => committed.push(snap),
    });

    // Post-clear refresh B finishes first with empty storage.
    const emptySnapshot: StorageSnapshot = {
      entries: [],
      usage: { usage: 0, quota: 100_000_000 },
      persistent: false,
      bytes: 0,
      installed: true,
    };
    postClear.resolve(emptySnapshot);
    expect(await refreshB).toBe(true);
    expect(committed).toEqual([emptySnapshot]);

    // Slower pre-clear refresh A finishes later with stale entries and usage -> MUST be dropped.
    preClear.resolve({
      entries: [sampleEntry("monza", 42_000_000)],
      usage: { usage: 42_000_000, quota: 100_000_000 },
      persistent: true,
      bytes: 12_000_000,
      installed: true,
    });
    expect(await refreshA).toBe(false);
    expect(committed).toEqual([emptySnapshot]);
  });

  test("stale refresh rejections are suppressed while current generation errors propagate", async () => {
    const generationRef = { current: 0 };
    const mountedRef = { current: true };
    const stale = deferred<StorageSnapshot>();
    const latest = deferred<StorageSnapshot>();
    const committed: StorageSnapshot[] = [];

    const first = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: () => stale.promise,
      commit: snap => committed.push(snap),
    });
    const second = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: () => latest.promise,
      commit: snap => committed.push(snap),
    });

    const latestSnap: StorageSnapshot = {
      entries: [],
      usage: {},
      persistent: false,
      bytes: 1024,
      installed: false,
    };
    latest.resolve(latestSnap);
    expect(await second).toBe(true);

    // Rejecting superseded refresh A does not throw or overwrite state.
    stale.reject(new Error("stale storage timeout"));
    expect(await first).toBe(false);
    expect(committed).toEqual([latestSnap]);

    // A failure on the active latest generation still rejects so the UI can report it.
    const failing = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: async () => {
        throw new Error("quota read failed");
      },
      commit: snap => committed.push(snap),
    });
    await expect(failing).rejects.toThrow("quota read failed");
  });

  test("unmount and StrictMode remount suppress commits and errors from earlier in-flight refreshes", async () => {
    const generationRef = { current: 0 };
    const mountedRef = { current: true };
    const beforeUnmount = deferred<StorageSnapshot>();
    const committed: StorageSnapshot[] = [];

    const inFlight = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: () => beforeUnmount.promise,
      commit: snap => committed.push(snap),
    });

    // Unmount component (same cleanup sequence as StorageDashboard).
    mountedRef.current = false;
    generationRef.current += 1;

    beforeUnmount.resolve({
      entries: [sampleEntry("spa", 10_000_000)],
      usage: { usage: 10_000_000, quota: 100_000_000 },
      persistent: true,
      bytes: 5_000,
      installed: true,
    });
    expect(await inFlight).toBe(false);
    expect(committed).toHaveLength(0);

    // Post-unmount rejection is also suppressed.
    mountedRef.current = true;
    const rejectAfterUnmount = deferred<StorageSnapshot>();
    const pendingFail = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: () => rejectAfterUnmount.promise,
      commit: snap => committed.push(snap),
    });
    mountedRef.current = false;
    generationRef.current += 1;
    rejectAfterUnmount.reject(new Error("unmounted failure"));
    expect(await pendingFail).toBe(false);

    // StrictMode remount: mount 1 starts refresh 1, cleanup invalidates, mount 2 starts refresh 2.
    mountedRef.current = true;
    const mount1 = deferred<StorageSnapshot>();
    const r1 = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: () => mount1.promise,
      commit: snap => committed.push(snap),
    });
    mountedRef.current = false;
    generationRef.current += 1;
    mountedRef.current = true;

    const mount2 = deferred<StorageSnapshot>();
    const r2 = runGuardedRefresh({
      generationRef,
      mountedRef,
      load: () => mount2.promise,
      commit: snap => committed.push(snap),
    });

    // Even if mount 1 resolves BEFORE mount 2 while mountedRef is true again, generation mismatch drops it.
    mount1.resolve({
      entries: [sampleEntry("stale", 1)],
      usage: {},
      persistent: false,
      bytes: 1,
      installed: false,
    });
    expect(await r1).toBe(false);
    expect(committed).toHaveLength(0);

    const freshSnap: StorageSnapshot = {
      entries: [sampleEntry("monaco", 20_000_000)],
      usage: { usage: 20_000_000, quota: 100_000_000 },
      persistent: true,
      bytes: 2048,
      installed: true,
    };
    mount2.resolve(freshSnap);
    expect(await r2).toBe(true);
    expect(committed).toEqual([freshSnap]);
  });

  test("StorageDashboard renders cleanly on initial pass", () => {
    const html = renderToStaticMarkup(createElement(StorageDashboard, { onOpen() {} }));
    expect(html).toContain("Offline &amp; Storage");
    expect(html).toContain("No saved circuits on this device.");
  });
});

describe("#109 cross-tab atomic first-launch invariants", () => {
  test("concurrent first-launch invocations with Web Locks increment count accurately and elect exactly one first launch", async () => {
    const shared = createMemoryStorage();
    const fakeLocks = createSerializedWebLocks(2);
    const restore = [
      inject(navigator, "locks", fakeLocks.locks),
      inject(globalThis, "localStorage", shared),
    ];

    try {
      const trackers = Array.from({ length: 5 }, () => new AppLaunchTracker(() => shared));
      const outcomes = await Promise.all(trackers.map(t => t.recordLaunchAsync()));

      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(outcomes).toEqual([true, false, false, false, false]);
      expect(shared.getItem("app-launch-count")).toBe("5");
      expect(trackers.every(t => t.launchCount === 5)).toBe(true);
      expect(fakeLocks.maxActive(LAUNCH_LOCK)).toBe(1);
      expect(fakeLocks.requests).toHaveLength(5);
      expect(fakeLocks.requests.every(r => r.name === LAUNCH_LOCK && r.mode === "exclusive")).toBe(true);

      // Completing onboarding prevents subsequent concurrent launches from showing onboarding,
      // while query overrides continue to work as designed.
      await trackers[0].completeOnboardingAsync();
      const laterA = new AppLaunchTracker(() => shared);
      const laterB = new AppLaunchTracker(() => shared);
      expect(await Promise.all([laterA.recordLaunchAsync(), laterB.recordLaunchAsync()])).toEqual([false, false]);
      expect(shared.getItem("app-launch-count")).toBe("7");
      expect(laterA.onboardingCompleted).toBe(true);

      const overrideTab = new AppLaunchTracker(() => shared);
      expect(await overrideTab.recordLaunchAsync("?onboardingCompleted=0&launchCount=1")).toBe(true);
      expect(shared.getItem("app-launch-count")).toBe("8");
    } finally {
      for (const undo of restore) undo();
    }
  });

  test("concurrent first-launch invocations serialize under fallback localStorage lease when Web Locks is unavailable", async () => {
    const shared = createMemoryStorage();
    const restore = [
      inject(navigator, "locks", undefined),
      inject(globalThis, "localStorage", shared),
    ];

    try {
      const trackers = Array.from({ length: 4 }, () => new AppLaunchTracker(() => shared));
      const outcomes = await Promise.all(trackers.map(t => t.recordLaunchAsync()));

      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(shared.getItem("app-launch-count")).toBe("4");
      expect(shared.getItem(`stint:lock:${LAUNCH_LOCK}`)).toBeNull();
    } finally {
      for (const undo of restore) undo();
    }
  });
});
