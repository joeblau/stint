"use client";

import dynamic from "next/dynamic";
import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle, CalendarDays, Flag, Link as LinkIcon, Maximize, Minimize,
  Settings2, Volume2, VolumeX, X,
} from "lucide-react";
import type { Circuit, Source } from "@stint/replay-core/types";
import { disposeWorld } from "@stint/scene/world-session";
import { useAudio } from "@/lib/audio/useAudio";
import { AudioDialogs } from "./AudioSettings";
import { useBenchmark } from "@/lib/bench";
import { useOverlayVisibility } from "@/lib/overlayVisibility";
import { launch } from "@/lib/launch";
import { registerOffline } from "@/lib/offline";
import WelcomeHero from "./WelcomeHero";
import { routePath } from "@/lib/navigation";
import { usePreferences } from "@/lib/preferences";
import { sessionLink, useSession } from "@/lib/useSession";
import type { Preferences } from "@/lib/viewer";
import Boundary from "./Boundary";
import styles from "./StintApp.module.css";

function LoadingView() {
  return <div className={styles.center} role="status" aria-label="Loading"><span className={styles.loader} /></div>;
}
const RaceRoom = dynamic(() => import("./RaceRoom"), { ssr: false, loading: LoadingView });
const CalendarView = dynamic(() => import("./CalendarView"), { ssr: false, loading: LoadingView });
const Settings = dynamic(() => import("./Settings"), { ssr: false });

export default function StintApp({ children }: { children: React.ReactNode }) {
  const world = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = world.current;
    return () => { if (root) disposeWorld(root); };
  }, []);
  const { prefs, update, reducedMotion } = usePreferences();
  const { ready, racing, calendarOpened, selected, select, session, pending, failure, available, navigate,
    cancel, onDriver, onCamera, patch } = useSession(reducedMotion);
  const [sourceOverride, setSourceOverride] = useState<Record<string, Source>>({});
  const last = session?.year === 2026 && selected.id === session.player.circuit.id ? session.player.replay.source : undefined;
  const source = sourceOverride[selected.id] ?? last ?? available[selected.id] ?? "demo";
  const [welcome, setWelcome] = useState<boolean | null>(null);
  const [interacting, setInteracting] = useState(false);
  const [day, setDay] = useState(false);
  const [loadingScene, setLoadingScene] = useState(false);
  const [transitioning, setTransition] = useState<"race" | "calendar">();
  const flightComplete = useCallback(() => setTransition(undefined), []);
  const intent = useRef(false);
  useEffect(() => {
    let active = true;
    void launch.recordLaunchAsync(location.search).then(first => { if (active) setWelcome(first); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (failure || reducedMotion) { intent.current = false; setTransition(undefined); }
    else if (intent.current && racing && !pending) {
      intent.current = false;
      setTransition("race");
    }
    if (!racing) setInteracting(false);
  }, [failure, racing, pending, reducedMotion]);
  useEffect(() => {
    if (!transitioning) return;
    const id = window.setTimeout(flightComplete, 6000);
    return () => window.clearTimeout(id);
  }, [transitioning, flightComplete]);
  const [settings, setSettings] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [canExpand, setCanExpand] = useState(false);
  const [toast, setToast] = useState("");
  const toastTimer = useRef(0);
  const errorDialog = useRef<HTMLDialogElement>(null);
  const suspended = settings || welcome !== false || !!pending || !!failure || !!transitioning;
  const visible = useOverlayVisibility(racing && !interacting && !suspended && prefs.autoHide,
    racing && session?.camera === "film", !!transitioning || !!session?.flyoverStart);
  const changePrefs = update;
  const audio = useAudio(prefs, update, {
    musicScreen: !racing || !!pending || !!transitioning || !!welcome || loadingScene || !!session?.flyoverStart,
    suspended: settings || !!failure,
  });
  useBenchmark({ session, navigate, patch, onCamera, audio, changePrefs, prefs });
  const notice = useCallback((message: string) => {
    setToast(message);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 4100);
  }, []);
  const openSettings = useCallback(() => setSettings(true), []);
  useEffect(() => {
    const element = errorDialog.current;
    if (!element || !failure || welcome !== false) return;
    element.showModal();
    return () => element.close();
  }, [failure, welcome]);
  const openRace = useCallback((circuit: Circuit, source?: Source, year?: number) => {
    intent.current = !racing && !settings && !reducedMotion;
    setSettings(false);
    setTransition(undefined);
    void navigate({ kind: "race", circuit, source, year: year ?? 2026 });
  }, [navigate, racing, settings, reducedMotion]);
  const calendar = useCallback(() => {
    if (racing) {
      intent.current = false;
      setTransition(reducedMotion ? undefined : "calendar");
      void navigate({ circuit: selected, kind: "calendar" });
    }
  }, [navigate, selected, racing, reducedMotion]);

  useEffect(() => {
    const updateFullscreen = () => setFullscreen(!!document.fullscreenElement);
    setCanExpand(document.fullscreenEnabled);
    document.addEventListener("fullscreenchange", updateFullscreen);
    void registerOffline();
    window.addEventListener("online", registerOffline);
    return () => {
      window.clearTimeout(toastTimer.current);
      document.removeEventListener("fullscreenchange", updateFullscreen);
      window.removeEventListener("online", registerOffline);
    };
  }, []);

  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (welcome !== false || failure || pending || e.repeat || e.key !== "," || !(e.metaKey || e.ctrlKey) ||
        (e.target as Element | null)?.closest("input, textarea, select, [contenteditable], dialog")) return;
      e.preventDefault();
      openSettings();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [welcome, failure, pending, openSettings]);

  useEffect(() => {
    if (!racing || suspended) return;
    const mute = (e: KeyboardEvent) => {
      if (e.code === "KeyM" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.repeat &&
          !(e.target as Element | null)?.closest("input, textarea, [contenteditable], dialog")) {
        changePrefs({ audio: !prefs.audio });
      }
    };
    window.addEventListener("keydown", mute);
    return () => window.removeEventListener("keydown", mute);
  }, [racing, prefs.audio, suspended, changePrefs]);

  const share = async () => {
    if (!session) return;
    const link = new URL(routePath(sessionLink(session, true)), location.href).href;
    try {
      await navigator.clipboard.writeText(link);
      notice("Replay link copied");
    } catch { window.prompt("Copy this replay link", link); }
  };
  const toggleScreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { notice("Full screen is unavailable in this browser."); }
  };

  return (
    <main ref={world} data-stint-world="" className={styles.app} data-reduced={reducedMotion} data-mode={racing ? "race" : "calendar"}
      data-hud-theme={racing && day && !welcome ? "light" : "dark"}>
      <div className={styles.viewport} inert={!!welcome} aria-hidden={welcome || undefined}>
      {children}
      {ready && calendarOpened && <Boundary fallback={<div className={styles.center}>
        <button onClick={() => location.reload()}>Reload calendar</button></div>}>
        <CalendarView raceTrack={session?.player.track} selected={selected} source={source} onSource={source => setSourceOverride(current => ({ ...current, [selected.id]: source }))} onSelect={select} available={available} reducedMotion={reducedMotion}
          onOpen={openRace} active={!racing || intent.current} suspended={settings || !!welcome} transitioning={transitioning}
          satellite={prefs.satellite} tilt={prefs.tilt} onFlightComplete={flightComplete} />
      </Boundary>}
      {(racing || transitioning === "calendar") && session && <div className={styles.race} inert={!!transitioning}><Boundary key={session.player.circuit.id} onError={notice}
        fallback={<div className={styles.center}><button onClick={calendar}>Return to calendar</button></div>}>
        <RaceRoom key={session.player.circuit.id + session.player.replay.source + session.year + session.player.replay.revision}
          session={session} audio={audio} prefs={prefs} onPreferences={changePrefs}
          patch={patch} onCamera={onCamera} onDriver={onDriver} controlsVisible={visible}
          onInteracting={setInteracting} onSettings={openSettings} onNotice={notice} onCalendar={calendar}
          reducedMotion={reducedMotion} suspended={suspended} onDay={setDay} onLoading={setLoadingScene} />
      </Boundary></div>}
      <header className={styles.header} data-show={visible} aria-hidden={!visible} inert={!visible || !ready || !!failure || !!pending}>
        <button className={styles.brand} aria-label="Stint calendar" onClick={calendar}>
          <Image alt="Stint" src="/stint/wordmark.svg" width={115} height={20} priority />
        </button>
        <nav className={styles.modes} aria-label="Viewer">
          <button aria-pressed={!racing} onClick={calendar}><CalendarDays />Calendar</button>
          <button aria-pressed={racing} onClick={() => {
            if (racing) return;
            openRace(selected, source);
          }}><Flag />Race</button>
        </nav>
        <div className={styles.tools}>
          {racing && <button aria-label="Copy replay link" title="Copy replay link" onClick={share}><LinkIcon /></button>}
          {racing && <button aria-label="Race sound" aria-pressed={prefs.audio} title={prefs.audio ? "Mute race sound (M)" : "Enable race sound (M)"}
            onClick={() => changePrefs({ audio: !prefs.audio })}>{prefs.audio ? <Volume2 /> : <VolumeX />}</button>
          }
          {canExpand && <button className={styles.expand} aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            title="Full screen" onClick={toggleScreen}>{fullscreen ? <Minimize /> : <Maximize />}</button>}
          <button title="Settings" aria-label="Settings" onClick={openSettings}><Settings2 /></button>
        </div>
      </header>
      {(!ready || pending) && <div className={styles.center} role="status">
        <span className={styles.loader} />
        <b>{pending ? pending.circuit.title : "Stint"}</b>
        <span>{pending ? "Preparing replay…" : "Loading the season…"}</span>
        {pending && <button onClick={() => { intent.current = false; cancel(); }}>Cancel</button>}
      </div>}
      {failure && <dialog ref={errorDialog} role="alertdialog" aria-label="Replay unavailable" onCancel={cancel} className={styles.center}>
        <AlertCircle size={28} />
        <b>Replay unavailable</b>
        <span>{failure.message}</span>
        <div className={styles.row}>
          <button onClick={() => void navigate(failure.route)}>Retry</button>
          {failure.route.source !== "demo" && <button onClick={() => void navigate({
            circuit: failure.route.circuit, kind: "race", source: "demo",
          })}>Open simulation</button>}
          <button onClick={cancel}>Close</button>
        </div>
      </dialog>}
      </div>
      {welcome && <WelcomeHero reduced={reducedMotion} dismiss={() => setWelcome(false)} />}
      {settings && <Settings prefs={prefs} update={changePrefs} dismiss={() => setSettings(false)}
        circuit={selected} player={racing ? session?.player : undefined} onOpen={openRace} />}
      <AudioDialogs />
      {toast && <div role="status" className={styles.toast}>
        {toast}<button aria-label="Dismiss" onClick={() => setToast("")}><X size={14} /></button>
      </div>}
    </main>
  );
}
