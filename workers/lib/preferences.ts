"use client";

import { useCallback, useEffect, useState } from "react";
import type { Preferences } from "./viewer";
import type { StandingColumn } from "@stint/replay-core/types";

const key = "stint:preferences:v1";
const order: StandingColumn[] = ["gap", "interval", "tyres", "time", "sectors", "best", "pit", "diff", "laps"];
export const defaults: Preferences = {
  units: "km/h", quality: "auto", labels: true, followsHeading: true, tilt: false,
  photorealReplay: false, soundtrack: true, volumes: { engine: 1, radio: 1, music: 1 },
  satellite: false, carScale: 1, autoHide: true, audio: false, reducedMotion: false, favorites: order,
};

function storedPreferences(): Preferences {
  try {
    const value: Partial<Preferences> = JSON.parse(localStorage.getItem(key) || "{}");
    const prefs = { ...defaults };
    for (const name of ["labels", "followsHeading", "tilt", "satellite", "autoHide", "audio", "reducedMotion", "photorealReplay", "soundtrack"] as const) {
      if (typeof value[name] === "boolean") prefs[name] = value[name];
    }
    prefs.volumes = { ...defaults.volumes };
    for (const channel of ["engine", "radio", "music"] as const) {
      const volume = value.volumes?.[channel];
      if (typeof volume === "number" && Number.isFinite(volume)) prefs.volumes[channel] = Math.min(1, Math.max(0, volume));
    }
    if (value.units === "mph") prefs.units = "mph";
    if (value.quality === "low" || value.quality === "high") prefs.quality = value.quality;
    if (typeof value.carScale === "number" && value.carScale >= 0.6 && value.carScale <= 2) prefs.carScale = value.carScale;
    if (Array.isArray(value.favorites)) {
      prefs.favorites = [...new Set([...value.favorites.filter(c => order.includes(c)), ...order])];
    }
    return prefs;
  } catch {
    return defaults;
  }
}

export function usePreferences() {
  const [prefs, setPrefs] = useState(defaults);
  const [systemMotion, setSystemMotion] = useState(false);
  useEffect(() => {
    setPrefs(storedPreferences());
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setSystemMotion(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const update = useCallback((patch: Partial<Preferences>) => {
    setPrefs(current => {
      const next = { ...current, ...patch };
      try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Session only. */ }
      return next;
    });
  }, []);
  return { prefs, update, reducedMotion: systemMotion || prefs.reducedMotion };
}
