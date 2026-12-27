"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Tv, X } from "lucide-react";
import type { Preferences } from "@/lib/viewer";
import { F1Account } from "@/lib/launch";
import type { Circuit, Source } from "@stint/replay-core/types";
import type { Player } from "@/lib/player";
import AudioSettings from "./AudioSettings";
import StorageDashboard from "./StorageDashboard";
import { SyncSettings } from "./sync/SyncSettings";
import Credits from "./Credits";
import styles from "./Settings.module.css";

function Switch({ title, checked, onChange }: { title: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <button className={styles.row} type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)}>
      {title}<span className={styles.switch} />
    </button>
  );
}

export default function Settings({ prefs, update, dismiss, circuit, player, onOpen }: {
  prefs: Preferences;
  update(patch: Partial<Preferences>): void;
  dismiss(): void;
  circuit: Circuit;
  player?: Player;
  onOpen(circuit: Circuit, source: Source, year: number): void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState("Viewer");
  useEffect(() => {
    const element = modal.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog ref={modal} className={styles.modal} aria-labelledby="settings-title"
      onCancel={dismiss} onClick={e => { if (e.target === e.currentTarget) dismiss(); }}>
      <div className={styles.inside}>
        <div className={styles.header}>
          <h2 id="settings-title">Settings</h2>
          <button aria-label="Close settings" onClick={dismiss}><X size={19} /></button>
        </div>
        <div className={styles.tabs}>
          {["Viewer", "Data & Storage", "Controls", "Credits"].map(name => (
            <button key={name} aria-pressed={name === tab} onClick={() => setTab(name)}>{name}</button>
          ))}
        </div>
        <div className={styles.scroll} key={tab}>
          {tab === "Credits" ? <Credits /> : tab === "Data & Storage" ? <>
            <h3>F1 account</h3>
            <p>Open account.formula1.com in your browser. To connect live timing, enter your OpenF1 token separately.</p>
            <button data-testid="settings-login" className={styles.row} onClick={() => F1Account.login()}>
              Log in with F1 account <Tv size={17} />
            </button>
            <SyncSettings circuit={circuit} player={player} onOpen={onOpen} />
            <StorageDashboard onOpen={(circuit, year, source) => onOpen(circuit, source, year)} />
          </> : tab === "Controls" ? (
            <>
              <h3>Keyboard shortcuts</h3>
              {[
                ["Open settings", "⌘, / Ctrl+,"], ["Play or pause", "Space"], ["Jump 5 seconds", "← / →"], ["Jump 30 seconds", "Shift + ← / →"],
                ["Restart replay", "Home"], ["Next camera", "C"], ["Follow driver", "F"],
                ["Back to map", "Esc"], ["Toggle race sound", "M"],
              ].map(([name, keys]) => <div className={styles.row} key={name}>{name}<kbd>{keys}</kbd></div>)}
              <h3>Map</h3>
              <p>Drag to pan, pinch or scroll to zoom and select a car to follow its telemetry. Use Follow to lock the view to your driver.</p>
              <h3>Calendar</h3>
              <p>Select a race from the globe, schedule or calendar. Choose a neighboring round to fly the jet between venues.</p>
              <a className={styles.row} href="/stint/mac">Get Stint for Mac <ArrowUpRight size={15} /></a>
            </>
          ) : (
            <>
              <h3>Race</h3>
              <label className={styles.row}>Speed
                <select value={prefs.units} onChange={e => update({ units: e.target.value as Preferences["units"] })}>
                  <option>km/h</option><option>mph</option>
                </select>
              </label>
              <h3>3D replay</h3>
              <Switch title="Photoreal lighting" checked={prefs.photorealReplay} onChange={photorealReplay => update({ photorealReplay })} />
              <p>Enables up to 2560 × 1440 output and screen-space lighting and reflections on supported WebGPU devices. May lower frame rate. Applies the next time you open a 3D venue.</p>
              <label className={styles.row}>3D quality
                <select value={prefs.quality} onChange={e => update({ quality: e.target.value as Preferences["quality"] })}>
                  <option value="auto">Automatic</option><option value="low">Performance</option><option value="high">High</option>
                </select>
              </label>
              <Switch title="Race sound" checked={prefs.audio} onChange={audio => update({ audio })} />
              <Switch title="Auto-hide controls" checked={prefs.autoHide} onChange={autoHide => update({ autoHide })} />
              <Switch title="Reduce motion" checked={prefs.reducedMotion} onChange={reducedMotion => update({ reducedMotion })} />
              <h3>Circuit map</h3>
              <Switch title="Show driver labels" checked={prefs.labels} onChange={labels => update({ labels })} />
              <Switch title="Tilt map" checked={prefs.tilt} onChange={tilt => update({ tilt })} />
              <Switch title="Rotate with driver" checked={prefs.followsHeading} onChange={followsHeading => update({ followsHeading })} />
              <label className={styles.row}>Car size
                <span><input type="range" min="0.6" max="2" step="0.1" value={prefs.carScale}
                  onChange={e => update({ carScale: Number(e.target.value) })} />{Math.round(prefs.carScale * 100)}%</span>
              </label>
              <AudioSettings prefs={prefs} update={update} />
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
