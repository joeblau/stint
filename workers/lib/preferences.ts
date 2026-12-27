"use client";

import { useCallback, useEffect, useState } from "react";
import type { Preferences, PreferencesPatch } from "./viewer";
import type { StandingColumn } from "@stint/replay-core/types";
import { PREFS_LOCK, withCrossTabLock } from "./offline/lock";

export const PREFERENCES_KEY = "stint:preferences:v1";
const order: StandingColumn[] = ["gap", "interval", "tyres", "time", "sectors", "best", "pit", "diff", "laps"];
export const defaults: Preferences = {
  units: "km/h", quality: "auto", labels: true, followsHeading: true, tilt: false,
  photorealReplay: false, soundtrack: true, volumes: { engine: 1, radio: 1, music: 1 },
  satellite: false, carScale: 1, autoHide: true, audio: false, reducedMotion: false, favorites: order,
};

type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;
type PreferenceListener = (prefs: Preferences) => void;

const booleanKeys = [
  "labels", "followsHeading", "tilt", "satellite", "autoHide",
  "audio", "reducedMotion", "photorealReplay", "soundtrack",
] as const;
const volumeChannels = ["engine", "radio", "music"] as const;

function defaultStorage(): PreferenceStorage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function clonePreferences(prefs: Preferences): Preferences {
  return {
    ...prefs,
    volumes: { ...prefs.volumes },
    favorites: [...prefs.favorites],
  };
}

function preferencesEqual(a: Preferences, b: Preferences): boolean {
  if (
    a.units !== b.units ||
    a.quality !== b.quality ||
    a.carScale !== b.carScale ||
    a.volumes.engine !== b.volumes.engine ||
    a.volumes.radio !== b.volumes.radio ||
    a.volumes.music !== b.volumes.music ||
    a.favorites.length !== b.favorites.length
  ) {
    return false;
  }
  for (const name of booleanKeys) {
    if (a[name] !== b[name]) return false;
  }
  for (let i = 0; i < a.favorites.length; i++) {
    if (a.favorites[i] !== b.favorites[i]) return false;
  }
  return true;
}

function clonePatch(patch: PreferencesPatch): PreferencesPatch {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return {};
  const copy: PreferencesPatch = { ...patch };
  if (patch.volumes && typeof patch.volumes === "object" && !Array.isArray(patch.volumes)) {
    copy.volumes = { ...patch.volumes };
  }
  if (Array.isArray(patch.favorites)) {
    copy.favorites = [...patch.favorites];
  }
  return copy;
}

export function mergePreferences(base: Preferences, patch: PreferencesPatch | null | undefined): Preferences {
  const prefs = clonePreferences(base);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return prefs;
  for (const name of booleanKeys) {
    if (typeof patch[name] === "boolean") prefs[name] = patch[name];
  }
  if (patch.volumes && typeof patch.volumes === "object" && !Array.isArray(patch.volumes)) {
    for (const channel of volumeChannels) {
      if (!Object.prototype.hasOwnProperty.call(patch.volumes, channel)) continue;
      const volume = patch.volumes[channel];
      if (typeof volume === "number" && Number.isFinite(volume)) {
        prefs.volumes[channel] = Math.min(1, Math.max(0, volume));
      }
    }
  }
  if (patch.units === "km/h" || patch.units === "mph") prefs.units = patch.units;
  if (patch.quality === "auto" || patch.quality === "low" || patch.quality === "high") prefs.quality = patch.quality;
  if (typeof patch.carScale === "number" && Number.isFinite(patch.carScale) && patch.carScale >= 0.6 && patch.carScale <= 2) {
    prefs.carScale = patch.carScale;
  }
  if (Array.isArray(patch.favorites)) {
    prefs.favorites = [...new Set([...patch.favorites.filter(c => order.includes(c)), ...order])];
  }
  return prefs;
}

export function parsePreferences(raw: string | null | undefined): Preferences {
  if (!raw) return clonePreferences(defaults);
  try {
    const value = JSON.parse(raw) as PreferencesPatch;
    return mergePreferences(defaults, value);
  } catch {
    return clonePreferences(defaults);
  }
}

function tryReadRaw(storage: () => PreferenceStorage | undefined): string | null | undefined {
  try {
    const store = storage();
    if (!store || typeof store.getItem !== "function") return undefined;
    return store.getItem(PREFERENCES_KEY);
  } catch {
    return undefined;
  }
}

export function readPreferences(storage: () => PreferenceStorage | undefined = defaultStorage): Preferences {
  const raw = tryReadRaw(storage);
  return parsePreferences(raw ?? null);
}

/**
 * Applies a partial preference update against freshly read storage inside a
 * cross-tab lock so concurrent tabs never overwrite each other's unrelated fields.
 */
export async function patchPreferences(
  patch: PreferencesPatch,
  storage: () => PreferenceStorage | undefined = defaultStorage,
): Promise<Preferences> {
  const safePatch = clonePatch(patch);
  let executed = false;
  let result: Preferences | undefined;
  const run = () => {
    executed = true;
    const fresh = readPreferences(storage);
    const next = mergePreferences(fresh, safePatch);
    try {
      storage()?.setItem(PREFERENCES_KEY, JSON.stringify(next));
    } catch {
      /* Session only. */
    }
    result = next;
    return next;
  };
  try {
    return await withCrossTabLock(PREFS_LOCK, run);
  } catch {
    return executed && result ? result : run();
  }
}

interface PendingPatch {
  id: number;
  patch: PreferencesPatch;
}

export class PreferencesStore {
  private committed: Preferences = clonePreferences(defaults);
  private current: Preferences = clonePreferences(defaults);
  private pending: PendingPatch[] = [];
  private nextPatchId = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private sessionOnly = false;
  private listeners = new Set<PreferenceListener>();
  private targetRefs = new Map<EventTarget, { count: number; handler: (event: Event) => void }>();

  constructor(private readonly storage: () => PreferenceStorage | undefined = defaultStorage) {}

  get snapshot(): Preferences {
    return this.current;
  }

  private recompute(): Preferences {
    let next = this.committed;
    for (const entry of this.pending) {
      next = mergePreferences(next, entry.patch);
    }
    if (!preferencesEqual(this.current, next)) {
      this.current = next;
      for (const listener of this.listeners) listener(this.current);
    }
    return this.current;
  }

  hydrate(): Preferences {
    const raw = tryReadRaw(this.storage);
    if (raw !== undefined && !this.sessionOnly) {
      this.committed = parsePreferences(raw);
    }
    return this.recompute();
  }

  handleStorageEvent(event: Pick<StorageEvent, "key" | "newValue" | "storageArea">): void {
    if (event.key !== null && event.key !== PREFERENCES_KEY) return;
    let activeStorage: PreferenceStorage | undefined;
    try {
      activeStorage = this.storage();
    } catch {
      activeStorage = undefined;
    }
    if (event.storageArea != null && activeStorage != null && event.storageArea !== activeStorage) return;

    const raw = tryReadRaw(this.storage);
    this.sessionOnly = false;
    if (event.key === null) {
      this.committed = raw !== undefined ? parsePreferences(raw) : clonePreferences(defaults);
    } else if (raw !== undefined) {
      this.committed =
        raw !== null
          ? parsePreferences(raw)
          : typeof event.newValue === "string"
            ? parsePreferences(event.newValue)
            : clonePreferences(defaults);
    } else {
      this.committed =
        typeof event.newValue === "string" ? parsePreferences(event.newValue) : clonePreferences(defaults);
    }
    this.recompute();
  }

  subscribe(listener: PreferenceListener, target?: EventTarget | null): () => void {
    this.listeners.add(listener);
    const eventTarget =
      target === undefined ? (typeof window !== "undefined" ? window : null) : target;
    if (eventTarget && typeof eventTarget.addEventListener === "function") {
      const existing = this.targetRefs.get(eventTarget);
      if (existing) {
        existing.count++;
      } else {
        const handler = (event: Event) => {
          this.handleStorageEvent(event as StorageEvent);
        };
        this.targetRefs.set(eventTarget, { count: 1, handler });
        eventTarget.addEventListener("storage", handler);
      }
    }
    return () => {
      this.listeners.delete(listener);
      if (!eventTarget) return;
      const existing = this.targetRefs.get(eventTarget);
      if (!existing) return;
      existing.count--;
      if (existing.count === 0) {
        eventTarget.removeEventListener("storage", existing.handler);
        this.targetRefs.delete(eventTarget);
      }
    };
  }

  update(patch: PreferencesPatch): Promise<Preferences> {
    const entry: PendingPatch = { id: ++this.nextPatchId, patch: clonePatch(patch) };
    this.pending.push(entry);
    this.recompute();

    const persist = async (): Promise<Preferences> => {
      let executed = false;
      let wroteToStorage = false;
      let next: Preferences | undefined;
      const run = () => {
        executed = true;
        const raw = tryReadRaw(this.storage);
        const base = raw !== undefined && !this.sessionOnly ? parsePreferences(raw) : this.committed;
        next = mergePreferences(base, entry.patch);
        try {
          const store = this.storage();
          if (store && typeof store.setItem === "function") {
            store.setItem(PREFERENCES_KEY, JSON.stringify(next));
            wroteToStorage = true;
            this.sessionOnly = false;
          } else {
            this.sessionOnly = true;
          }
        } catch {
          /* Session only. */
          this.sessionOnly = true;
        }
        return next;
      };
      try {
        const written = await withCrossTabLock(PREFS_LOCK, run);
        if (wroteToStorage) {
          const latestRaw = tryReadRaw(this.storage);
          this.committed = latestRaw !== undefined ? parsePreferences(latestRaw) : written;
        } else {
          this.committed = written;
        }
        return this.committed;
      } catch {
        const fallback = executed && next ? next : run();
        this.committed = fallback;
        return fallback;
      } finally {
        const index = this.pending.indexOf(entry);
        if (index !== -1) this.pending.splice(index, 1);
        this.recompute();
      }
    };

    const task = this.writeChain.then(persist, persist);
    this.writeChain = task.then(() => undefined, () => undefined);
    return task;
  }
}

const sharedStore = new PreferencesStore();

export function usePreferences() {
  const [prefs, setPrefs] = useState(defaults);
  const [systemMotion, setSystemMotion] = useState(false);
  useEffect(() => {
    const unsubscribe = sharedStore.subscribe(setPrefs);
    setPrefs(sharedStore.hydrate());
    if (typeof matchMedia !== "function") return unsubscribe;
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const updateMotion = () => setSystemMotion(media.matches);
    updateMotion();
    media.addEventListener("change", updateMotion);
    return () => {
      unsubscribe();
      media.removeEventListener("change", updateMotion);
    };
  }, []);
  const update = useCallback((patch: PreferencesPatch) => {
    void sharedStore.update(patch);
  }, []);
  return { prefs, update, reducedMotion: systemMotion || prefs.reducedMotion };
}
