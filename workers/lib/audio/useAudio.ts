"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { Preferences } from "../viewer";
import { audio, type AudioState, type Update } from "./coordinator";

export function useAudio(prefs: Preferences, update: Update, {musicScreen,suspended}: Pick<AudioState,"musicScreen"|"suspended">) {
  useEffect(() => audio.mount(),[]);
  useEffect(() => {
    audio.update = update;
    audio.sync({prefs,musicScreen,suspended,hidden:document.hidden});
  },[prefs,musicScreen,suspended,update]);
  return audio.race;
}

export function useAudioControls() {
  useSyncExternalStore(audio.subscribe,audio.snapshot,() => 0);
  return audio;
}
