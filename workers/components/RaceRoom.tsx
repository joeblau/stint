"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import FlyoverControls from "./FlyoverControls";
import { weatherAt } from "@stint/replay-core/events";
import { retainViewport } from "@stint/scene/race-session";
import { daylight, lightingIsDay } from "@stint/replay-core/sun";
import { filmStart } from "@stint/scene/venue/edits";
import { FlyoverClock } from "@stint/scene/map/flight";
import type { Preferences, HUDProps } from "@/lib/viewer";
import type { RaceAudio } from "@/lib/engine";
import { rememberSession, type useSession } from "@/lib/useSession";
import type { Camera } from "@stint/replay-core/types";
import RaceHUD from "./RaceHUD";
import { WeatherLayer } from "./events/WeatherLayer";
import Boundary from "./Boundary";
import styles from "./StintApp.module.css";

const MapView = dynamic(() => import("./MapView"), { ssr: false });
const VenueView = dynamic(() => import("./VenueView"), { ssr: false });

type Controller = ReturnType<typeof useSession>;
type Props = Pick<Controller, "patch" | "onCamera" | "onDriver"> & {
  session: NonNullable<Controller["session"]>;
  prefs: Preferences;
  audio: RaceAudio;
  onPreferences: HUDProps["onPreferences"];
  reducedMotion: boolean;
  controlsVisible: boolean;
  onInteracting(active: boolean): void;
  onSettings(): void;
  onNotice(text: string): void;
  onCalendar(): void;
  suspended: boolean;
  onDay(day: boolean): void;
  onLoading(value: boolean): void;
};

export default function RaceRoom({
  session, patch, prefs, audio, onDriver, onCamera, onPreferences, reducedMotion, controlsVisible,
  onInteracting, onSettings, onNotice, onCalendar, suspended, onDay, onLoading,
}: Props) {
  const { player, driver, follow, camera, lighting, weather, flyoverStart, overviewReset } = session;
  const { replay, circuit, track, clock } = player;
  const [loaded, setLoaded] = useState({ map: false, venue: false });
  const [, refresh] = useReducer(v => v + 1, 0);
  const map = camera === "map";
  const ready = map ? loaded.map : loaded.venue;
  // A new camera may need assets, but once playback starts it belongs to the
  // race. Let the clock and audio continue through a map/venue handoff.
  const started = loaded.map || loaded.venue;
  const inputs = useRef({ enabled: prefs.audio, driver, camera, follow, weather });
  inputs.current = { enabled: prefs.audio, driver, camera, follow, weather };
  const flight = useMemo(() => flyoverStart === null ? null : new FlyoverClock(track, flyoverStart), [track, flyoverStart]);
  const frame = player.getFrame();
  const day = lightingIsDay(circuit, frame.time, lighting, replay.startDate);
  useEffect(() => onDay(day), [onDay, day]);
  useEffect(() => onLoading(!started), [started, onLoading]);
  useEffect(() => retainViewport(replay), [replay]);
  const setFollow = useCallback((value: boolean) => {
    if (value) onPreferences({ tilt: true, followsHeading: true });
    patch({ follow: value, flyoverStart: null });
  }, [onPreferences, patch]);
  const finishFlight = useCallback(() => {
    patch({ flyoverStart: null, follow: false, overviewReset: overviewReset + 1 });
  }, [overviewReset, patch]);
  const release = useCallback(() => patch({ follow: false, flyoverStart: null }), [patch]);
  const onError = useCallback((message: string) => {
    if (!map) onCamera("map");
    setLoaded(previous => ({ ...previous, [map ? "map" : "venue"]: false }));
    onNotice(message);
  }, [map, onCamera, onNotice]);
  const onReady = useCallback(() => setLoaded(previous => ({ ...previous, [map ? "map" : "venue"]: true })), [map]);

  // Write only deliberate changes. Rendering the field must never grow history.
  const locationKey = [camera, driver, follow, flyoverStart, clock.playing, clock.rate, player.seekRevision].join("/");
  const previousKey = useRef(locationKey);
  useEffect(() => {
    if (suspended || player.scrubbing || locationKey === previousKey.current) return;
    previousKey.current = locationKey;
    rememberSession(session);
  }, [locationKey, suspended, player.scrubbing, session]);

  useEffect(() => {
    let token = 0;
    const schedule = () => {
      if (!token && clock.running) token = requestAnimationFrame(animate);
    };
    const animate = (now: number) => {
      token = 0;
      player.tick(now);
      const { enabled, driver, camera, follow, weather } = inputs.current;
      if (clock.running && enabled && !flight && !player.scrubbing && !player.buffering) {
        const next = player.getFrame();
        audio.update(next, driver, camera, { track, follow, replay, seekRevision: player.seekRevision,
          weather: weatherAt(replay.extras, next.time, weather) });
      }
      schedule();
    };
    player.notify = () => { refresh(); schedule(); };
    const visibility = () => {
      clock.setBackground(suspended || document.hidden || !started);
      flight?.setSuspended(suspended || document.hidden || !started);
      if (clock.suspended) audio.silence();
      player.notify();
    };
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      audio.silence();
      player.notify = () => {};
      cancelAnimationFrame(token);
      document.removeEventListener("visibilitychange", visibility);
      clock.setBackground(true);
      flight?.setSuspended(true);
    };
  }, [player, audio, clock, started, suspended, flight, track, replay]);
  useEffect(() => {
    if (!clock.running || !prefs.audio) audio.silence();
  }, [audio, clock, clock.running, prefs.audio, player.seekRevision]);

  useEffect(() => {
    if (camera !== "film") return;
    const start = replay.film?.start ?? filmStart(circuit.id);
    if (reducedMotion || (frame.time < start || frame.time >= start + 30) && !player.buffering) onCamera("chase");
  }, [camera, circuit.id, frame.time, player.buffering, onCamera, reducedMotion, replay.film]);

  useEffect(() => {
    if (reducedMotion && flyoverStart !== null) finishFlight();
  }, [reducedMotion, flyoverStart, finishFlight]);

  useEffect(() => {
    const keyDown = (e: KeyboardEvent) => {
      if (flight || suspended || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey ||
          (e.target as Element | null)?.closest("input, select, textarea, [contenteditable], [role=slider], dialog") ||
          document.querySelector("dialog[open]")) return;
      switch (e.code) {
        case "Space":
          if (e.target instanceof HTMLButtonElement && e.target.matches(":focus-visible")) return;
          if (!e.repeat) player.toggle();
          break;
        case "ArrowLeft": case "ArrowRight":
          player.seek(clock.time + (e.code === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 30 : 5));
          break;
        case "Home": player.seek(replay.firstPlaybackTime); break;
        case "KeyF": if (!e.repeat) setFollow(!follow); break;
        case "KeyC": {
          if (!circuit.venue || e.repeat) return;
          const modes: Camera[] = ["map", "chase", "onboard", "trackside", "aerial", "rearQuarter"];
          onCamera(camera === "film" ? "chase" : modes[(modes.indexOf(camera) + 1) % modes.length]);
          break;
        }
        case "Escape":
          if (document.querySelector('[role="dialog"], [role="menu"]')) return;
          if (!map) onCamera("map");
          else return;
          break;
        default: return;
      }
      e.preventDefault();
    };
    document.addEventListener("keydown", keyDown);
    return () => document.removeEventListener("keydown", keyDown);
  }, [player, clock, map, camera, follow, patch, flight, onCamera, suspended, replay, circuit.venue, setFollow]);

  const props: HUDProps = {
    circuit, track, replay, frame, getFrame: player.getFrame, selectedDriverId: driver, onSelectDriver: onDriver,
    active: !suspended, camera, playing: clock.playing && !suspended, rate: clock.rate, follow, prefs, lighting,
    daylight: daylight(circuit, frame.time, lighting, replay.startDate),
    weather: weatherAt(replay.extras, frame.time, weather), weatherOverride: weather,
    controlsVisible, reducedMotion, flyoverStart, flight, overviewReset, onManualMove: release,
    onFlyoverEnd: finishFlight, onError, onReady, buffering: player.buffering,
    onTogglePlay: player.toggle, onSeek: player.seek, seekRevision: player.seekRevision,
    onScrub: player.scrub, onRate: player.rate, onCamera, onPreferences, onSettings, onInteracting,
    onFollow: setFollow,
    onOverview: finishFlight,
    onLighting: value => patch({ lighting: value }), onWeather: value => patch({ weather: value }),
  };

  return (
    <>
      <Boundary key={map ? "map" : "venue"} onError={onError}
        fallback={<div className={styles.center}><button onClick={onCalendar}>Return to calendar</button></div>}>
        {map ? <><MapView {...props} /><WeatherLayer {...props} /></> : <VenueView {...props} />}
      </Boundary>
      {!ready && <div className={styles.sceneLoad} role="status">Loading {map ? "circuit" : "venue"}…</div>}
      {flight ? <FlyoverControls clock={flight} onEnd={finishFlight} /> : <RaceHUD {...props} />}
      {player.error && <div role="alert" className={styles.problem}>
        <span>{player.error}</span>
        <button onClick={() => player.seek(clock.time)}>Retry</button>
        <button onClick={() => player.seek(frame.time)}>Go back</button>
      </div>}
    </>
  );
}
