"use client";

import { useEffect, useRef, useState } from "react";
import { Music2, VolumeX } from "lucide-react";
import type { Preferences, PreferencesPatch } from "@/lib/viewer";
import type { AudioCoordinator } from "@/lib/audio/coordinator";
import { musicFileError } from "@/lib/audio/soundtrack";
import { useAudioControls } from "@/lib/audio/useAudio";
import styles from "./Settings.module.css";
import s from "./AudioSettings.module.css";

export function selectMusicFile(
  file: Pick<File, "name" | "size">,
  audio: Pick<AudioCoordinator, "busy" | "replace"> & { music: { failed: (message: string) => void } },
) {
  const problem = musicFileError(file);
  if (problem) {
    if (!audio.busy) audio.music.failed(problem);
    return false;
  }
  void audio.replace(file as File);
  return true;
}

function MusicFiles({onChoose, menu}: {onChoose?: () => void; menu?: boolean}) {
  const audio = useAudioControls();
  const picker = useRef<HTMLInputElement>(null);
  return <>
    <input type="file" ref={picker} accept="audio/*,.m4a" hidden onChange={event => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (file) selectMusicFile(file, audio);
      onChoose?.();
    }} />
    <button type="button" className={menu ? s.item : styles.row} disabled={audio.busy}
      onClick={() => picker.current?.click()}>{audio.busy ? "Checking file…" : "Choose Music File…"}</button>
    {audio.music.isCustom && <button type="button" className={menu ? s.item : styles.row}
      disabled={audio.busy} onClick={() => { void audio.replace(); onChoose?.(); }}>
      Remove “{audio.music.name}” and restore score
    </button>}
  </>;
}

export function SoundtrackToggle() {
  const audio = useAudioControls();
  const [open,setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  const suppress = useRef(false);
  const clear = () => window.clearTimeout(timer.current);
  useEffect(() => {
    const outside = (e: Event) => { if (!container.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown",outside);
    document.addEventListener("keydown",escape);
    return () => {
      clear();
      document.removeEventListener("pointerdown",outside);
      document.removeEventListener("keydown",escape);
    };
  },[]);
  const {name,playing} = audio.music;
  return <div ref={container} className={s.toolbar}>
    <button type="button" className={s.toggle} aria-label="Calendar music" data-testid="soundtrack-toggle"
      aria-pressed={audio.enabled} aria-description={(audio.enabled ? "On, " : "Off, ")+name}
      title={audio.enabled ? "Stop “"+name+"”" : "Play “"+name+"” until the race"} data-playing={playing}
      onPointerDown={e => {
        suppress.current = false;
        if (e.pointerType === "touch") timer.current = window.setTimeout(() => { suppress.current = true; setOpen(true); },500);
      }}
      onPointerCancel={clear} onPointerLeave={clear} onPointerUp={clear}
      onContextMenu={e => { e.preventDefault(); clear(); setOpen(true); }}
      onClick={() => { if (!suppress.current) { setOpen(false); audio.toggle(); } suppress.current = false; }}>
      {audio.enabled ? <Music2 aria-hidden /> : <VolumeX aria-hidden />}
    </button>
    {open && <div className={s.menu} role="group" aria-label="Calendar soundtrack">
      <MusicFiles menu onChoose={() => setOpen(false)} />
    </div>}
  </div>;
}

export function AudioDialogs() {
  const audio = useAudioControls();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element || !audio.error) return;
    element.showModal();
    return () => element.close();
  },[audio,audio.error]);
  return audio.error ? <dialog className={s.alert} ref={dialog} role="alertdialog" aria-labelledby="audio-title"
    aria-describedby="audio-description" onCancel={audio.dismiss}>
    <h2 id="audio-title">{audio.error.title}</h2>
    <p id="audio-description">{audio.error.message}</p>
    <button type="button" onClick={audio.dismiss}>OK</button>
  </dialog> : null;
}

export default function AudioSettings({prefs,update}: {prefs: Preferences; update(prefs: PreferencesPatch): void}) {
  const audio = useAudioControls();
  return <>
    <h3>Audio</h3>
    {(["engine","radio","music"] as const).map(key => {
      const value = Math.round(100*prefs.volumes[key]);
      const label = { engine: "Engine & ambience", radio: "Team radio", music: "Calendar music" }[key];
      return <label key={key} className={styles.row}>{label}
        <span><input type="range" min="0" max="100" step="5" value={value} aria-label={label}
          data-testid={"audio-volume-"+key} aria-valuetext={value+"%"}
          onChange={e => update({volumes:{[key]:Number(e.target.value)/100}})} />
          <span className={s.value}>{value}%</span></span>
      </label>;
    })}
    <h3>Calendar soundtrack</h3>
    <button type="button" role="switch" aria-label="Calendar soundtrack" aria-checked={prefs.soundtrack}
      className={styles.row} onClick={audio.toggle}>
      <span className={styles.file}>{audio.music.name}</span><span className={styles.switch} />
    </button>
    <MusicFiles />
  </>;
}
