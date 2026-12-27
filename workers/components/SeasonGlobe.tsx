"use client";

import { useEffect, useRef } from "react";
import type { Circuit, Track } from "@stint/replay-core/types";
import { season } from "@stint/replay-core/catalog";
import { daylight } from "@stint/replay-core/sun";
import { DisplayClock } from "@stint/scene/core/clock";
import { drawRoutes, drawSky, flightCenter, seasonRoutes, sizeCanvas } from "@stint/scene/globe/routes";
import { Orbit, localFrame, toCamera } from "@stint/scene/globe/view";
import { clusterDistance } from "@stint/scene/globe/pins";
import { gestures } from "@stint/scene/globe/controls";
import { distanceKm } from "@stint/scene/globe/geodesy";
import { fitTrack } from "@stint/scene/map/camera";
import { bindControls } from "@stint/scene/map/controls";
import type { FlyoverClock } from "@stint/scene/map/flight";
import { trackFlyover } from "@stint/scene/camera/flyover";
import {
  clearMapFlight, currentMapPose, flightOpacity, geoCamera, localView, mapFlight,
  MAP_LIMIT, ORBIT_LIMIT, overview, startMapFlight, TRANSITION_MS, type GeoCamera,
} from "@stint/scene/camera/flight";
import { weekendStatus } from "./calendar/dates";
import { markers } from "./calendar/markers";
import { softwareStage } from "./calendar/localStage";
import styles from "./SeasonGlobe.module.css";

export interface StageProps {
  transitioning?: "race" | "calendar";
  onFlightComplete?: () => void;
  satellite?: boolean;
  tilt?: boolean;
  suspended?: boolean;
  reducedMotion: boolean;
}

interface GlobeProps extends StageProps {
  circuits: Circuit[];
  selected: Circuit | null;
  track?: Track;
  onSelect: (circuit: Circuit) => void;
  onFlyover: (circuit: Circuit) => void;
  tour?: FlyoverClock;
  onEnd: () => void;
  resetKey: number;
  zoomKey: number;
  statusTime: number | null;
}

type Earth = NonNullable<Awaited<ReturnType<typeof import("@stint/scene/globe/earth").createEarth>>>;
type Flight = { from: GeoCamera; to: GeoCamera; began: number; entering: boolean };
const routes = seasonRoutes(season);

function mount(viewport: HTMLDivElement, initial: GlobeProps) {
  const sky = viewport.querySelector<HTMLCanvasElement>("[data-sky]")!;
  const surface = viewport.querySelector<HTMLDivElement>("[data-surface]")!;
  const overlay = viewport.querySelector<HTMLCanvasElement>("[data-routes]")!;
  const jet = viewport.querySelector<HTMLDivElement>("[data-jet]")!;
  const app = viewport.closest("main")!;
  const orbit = new Orbit(initial.selected);
  const completed = new Set<string>();
  const ctx = overlay.getContext("2d")!;
  const pins = markers(viewport, ctx);
  const life = new AbortController();
  const { signal } = life;
  const forced = new URLSearchParams(location.search).get("forceFlight") === "1" ||
    !!(window as Window & { __STINT_FORCE_FLIGHT__?: boolean }).__STINT_FORCE_FLIGHT__;
  let props = initial;
  let light = props.selected ? daylight(props.selected, 0, "raceTime") : 1;
  let current = orbit.frame(viewport.clientWidth, viewport.clientHeight, performance.now());
  let pinSelection: string | undefined;
  let gpu: Earth | undefined;
  let fallback: ReturnType<typeof softwareStage> | undefined;
  let pendingJet = 0;
  let camera = toCamera(orbit.view);
  let transition: Flight | undefined;
  let lastTime = 0;
  let start = camera;
  let manual = false;
  let stopTour: (() => void) | undefined;
  let mapControls = false;
  let previousTrack: Track | undefined;
  let ready: Promise<void>;
  const scheduler = new DisplayClock(render, signal);
  const { invalidate } = scheduler;

  function interrupt() {
    pendingJet++;
    manual = false;
    if (props.tour) props.onEnd();
  }
  const controls = gestures(viewport, orbit, () => current, () => props.reducedMotion,
    invalidate, () => mapControls, interrupt, () => !!props.tour);
  const map = bindControls(overlay, {
    getSize: () => current,
    getView: () => localView(previousTrack!, current.height, camera),
    hit: () => null,
    select: () => {},
    move(view) {
      if (!previousTrack || !mapControls) return;
      interrupt();
      manual = true;
      camera = geoCamera(previousTrack, current.height, view);
      orbit.setCamera(camera);
      invalidate();
    },
  }, signal);

  function status() {
    completed.clear();
    for (const c of props.circuits) if (weekendStatus(c, props.statusTime ?? Date.now()) === "Completed") completed.add(c.id);
    invalidate();
  }

  function fade(progress: number) {
    const entering = props.transitioning === "race";
    const { calendar, race } = flightOpacity(progress, entering);
    app.style.setProperty("--calendar-opacity", String(calendar));
    app.style.setProperty("--race-opacity", String(race));
    viewport.style.opacity = String(entering ? 1 - race : 1 - Math.max(0, 1 - progress / .2));
  }

  function stage(now: number, width: number, height: number) {
    // Stage the incoming map before revealing it on a return from race view.
    if (props.transitioning && !transition && !gpu && !fallback) return false;
    if (props.transitioning && !transition && props.selected) {
      const pitch = props.tilt ? 48 : 0;
      const target = props.track ? currentMapPose(viewport, props.track)?.camera ??
        geoCamera(props.track, height, fitTrack(props.track, { width, height }, pitch))
        : { ...overview, lat: props.selected.lat, lon: props.selected.lon, distance: 3500, pitch };
      const entering = props.transitioning === "race";
      transition = { from: entering ? camera : target, to: entering ? target : overview, began: now, entering };
      if (entering && props.track && !props.reducedMotion) startMapFlight(viewport, props.track, camera, now);
      controls.stop();
      pendingJet++;
    }
    if (transition) {
      if (transition.entering && props.track) {
        transition.to = currentMapPose(viewport, props.track)?.camera ?? transition.to;
      }
      const t = props.reducedMotion ? 1 : Math.max(0, Math.min(1, (now - transition.began) / TRANSITION_MS));
      camera = mapFlight(transition.from, transition.to, t);
      orbit.setCamera(camera);
      fade(t);
      if (t >= 1) props.onFlightComplete?.();
      return t < 1;
    }
    if (props.tour && props.track && !manual) {
      const pass = trackFlyover(props.track);
      const time = props.tour.time(now);
      if (props.tour.loop && lastTime > pass.duration - 1 && time < 1) start = pass.final;
      lastTime = time;
      const snap = props.reducedMotion && !forced;
      // Preserve the same allowed scale as the first manual orbit frame.
      camera = snap ? { ...pass.overview, pitch: 0, heading: 0 } : pass.at(time, start, height * 1.5 / 10 > 35);
      orbit.setCamera(camera);
      if (snap || time >= pass.duration) {
        manual = true;
        props.onEnd();
        return false;
      }
      return props.tour.playing && !props.tour.suspended;
    }
    return false;
  }

  function render(now: number) {
    const width = viewport.clientWidth, height = viewport.clientHeight;
    if (!width || !height || signal.aborted) return;
    const inertia = controls.tick(now);
    const running = stage(now, width, height);
    current = orbit.frame(width, height, now);
    if (!transition && !props.tour && !manual) camera = toCamera(orbit.view);
    const moving = running || inertia || orbit.moving || !!viewport.dataset.drag;
    const track = props.track;
    // A jet may fly lower than the orbital cutoff. Keep its globe and trail in view.
    const near = track && props.selected && !orbit.flying && !orbit.trail && current.distance < ORBIT_LIMIT &&
      (transition || props.tour || manual || distanceKm(props.selected, current) * 1000 < current.distance);
    const local = near ? localFrame(current, track, camera) : undefined;
    const blend = local?.blend ?? 0;
    const pose = transition && track ? currentMapPose(viewport, track) : undefined;
    const display = local ? {
      width, height, view: local.view, satellite: pose?.satellite ?? !!props.satellite,
      daylight: pose?.daylight ?? light, wetness: pose?.wetness ?? 0,
      pixelRatio: Math.min(devicePixelRatio || 1, 2, Math.sqrt(4_000_000 / (width * height))),
    } : undefined;
    mapControls = !!display && current.distance <= (manual || props.tour ? MAP_LIMIT : 10_000) && !transition;
    overlay.style.pointerEvents = mapControls ? "auto" : "none";
    const { ctx } = sizeCanvas(overlay, width, height);
    ctx.clearRect(0, 0, width, height);
    if (gpu) {
      try {
        if (!transition?.entering) gpu.setPaused(false);
        gpu.setFlownTrail(orbit.trail, orbit.progress);
        gpu.draw(current, props.selected, completed, display, blend);
        // The race now continues this flight on the same canvas under the fading snapshot.
        if (transition?.entering && now - transition.began >= .8 * TRANSITION_MS) gpu.setPaused(true);
        if (viewport.dataset.backend !== gpu.backend) viewport.dataset.backend = gpu.backend;
      } catch { useFallback(); }
    }
    if (fallback) {
      surface.style.setProperty("--cx", current.cx + "px");
      surface.style.setProperty("--cy", current.cy + "px");
      surface.style.setProperty("--diameter", current.radius * 2 + "px");
      fallback.draw(current, moving, overlay, routes, props.selected, completed, orbit, display, blend);
    } else if (!gpu) drawRoutes(overlay, current, routes, props.selected, completed, orbit.trail, orbit.progress);
    if (jet.hidden === !!current.jet) jet.hidden = !current.jet;
    pins.update(current, props.circuits, props.selected, completed, !!props.tour);
    if (running || inertia || orbit.moving) invalidate();
  }

  function select(id: string) {
    const pin = pins.get(id);
    if (!pin || props.transitioning) return;
    controls.stop();
    const { races } = pin;
    if (races.length > 1) {
      interrupt();
      orbit.focus(flightCenter(races), overview.distance / clusterDistance(current.distance),
        performance.now(), props.reducedMotion);
      invalidate();
    } else if (id === props.selected?.id) {
      if (!orbit.flying) props.onFlyover(races[0]);
    } else {
      pinSelection = id;
      props.onSelect(races[0]);
    }
  }

  function changeSelection(previous: GlobeProps) {
    const origin = previous.selected, selected = props.selected;
    light = selected ? daylight(selected, 0, "raceTime") : 1;
    const byJet = selected && pinSelection !== selected.id;
    pinSelection = undefined;
    const generation = ++pendingJet;
    controls.stop();
    manual = false;
    if (!selected) return orbit.reset(performance.now(), props.reducedMotion);
    if (origin?.round && selected.round && Math.abs(selected.round - origin.round) === 1 &&
        byJet && (!props.reducedMotion || forced) && !props.suspended && !props.transitioning) {
      void ready.then(() => gpu?.prepareJet()).then(() => {
        if (signal.aborted || generation !== pendingJet) return;
        orbit.fly(origin, selected, performance.now());
        invalidate();
      });
    } else {
      const distance = !origin || (byJet && props.reducedMotion) ? 4_000_000 : byJet ? 6_000 : 300_000;
      orbit.focus(selected, overview.distance / distance, performance.now(), props.reducedMotion);
    }
  }

  function update(next: GlobeProps) {
    const previous = props;
    props = next;
    if (props.track !== previousTrack) {
      previousTrack = props.track;
      gpu?.setTrack(props.track);
      fallback?.setTrack(props.track);
    }
    if (props.statusTime !== previous.statusTime || props.circuits !== previous.circuits) status();
    if (props.transitioning !== previous.transitioning) {
      clearMapFlight(viewport);
      transition = undefined;
      if (props.transitioning) fade(0);
      else clearFade();
    }
    if (props.tour !== previous.tour) {
      stopTour?.();
      controls.stop();
      pendingJet++;
      lastTime = 0;
      if (props.tour) {
        manual = false;
        start = camera;
        stopTour = props.tour.subscribe(invalidate);
      }
    }
    if (props.selected?.id !== previous.selected?.id || props.resetKey !== previous.resetKey) changeSelection(previous);
    else if (props.zoomKey !== previous.zoomKey) {
      controls.stop();
      const factor = Math.pow(1.5, props.zoomKey - previous.zoomKey);
      if (mapControls) map.zoom(factor);
      else {
        interrupt();
        orbit.zoomBy(factor, performance.now(), props.reducedMotion);
      }
    } else if ((props.reducedMotion && !previous.reducedMotion && !forced) || props.suspended && !previous.suspended) {
      controls.stop();
      pendingJet++;
      if (props.selected && orbit.moving) orbit.focus(props.selected, 10, performance.now(), true);
    } else if (props.track === previous.track && props.transitioning === previous.transitioning &&
               props.tour === previous.tour && props.satellite === previous.satellite) return;
    invalidate();
  }

  function useFallback() {
    if (signal.aborted) return;
    gpu?.dispose();
    gpu = undefined;
    fallback?.dispose();
    fallback = softwareStage(surface, invalidate);
    fallback.setTrack(props.track);
    surface.dataset.renderer = viewport.dataset.backend = "canvas2d";
    invalidate();
  }
  async function initialize(attempt = 0) {
    gpu?.dispose();
    gpu = undefined;
    surface.replaceChildren();
    const { createEarth } = await import("@stint/scene/globe/earth");
    if (signal.aborted) return;
    const next = await createEarth(surface, season, invalidate, signal, () => initialize(1), useFallback, attempt);
    if (signal.aborted) return next?.dispose();
    if (!next) return useFallback();
    gpu = next;
    gpu.setTrack(props.track);
    surface.dataset.renderer = gpu.backend;
    invalidate();
  }

  function clearFade() {
    clearMapFlight(viewport);
    app.style.removeProperty("--calendar-opacity");
    app.style.removeProperty("--race-opacity");
    viewport.style.removeProperty("opacity");
  }
  function visibility() {
    if (document.hidden) {
      pendingJet++;
      controls.stop();
      orbit.interrupt();
    }
  }
  document.addEventListener("visibilitychange", visibility, { signal });
  const observer = new ResizeObserver(() => {
    if (!viewport.clientWidth || !viewport.clientHeight) return;
    drawSky(sky, viewport.clientWidth, viewport.clientHeight);
    invalidate();
  });
  observer.observe(viewport);
  void document.fonts.ready.then(() => { pins.refresh(); invalidate(); });
  previousTrack = props.track;
  ready = initialize().catch(useFallback);
  if (initial.transitioning) fade(0);
  status();

  return {
    update, select,
    dispose() {
      if (signal.aborted) return;
      clearFade();
      stopTour?.();
      observer.disconnect();
      controls.dispose();
      gpu?.dispose();
      fallback?.dispose();
      life.abort();
      surface.replaceChildren();
    },
  };
}

export default function SeasonGlobe(props: GlobeProps) {
  const wrapper = useRef<HTMLDivElement>(null);
  const session = useRef<ReturnType<typeof mount> | null>(null);
  const initial = useRef(props);
  useEffect(() => {
    const globe = mount(wrapper.current!, initial.current);
    session.current = globe;
    return () => { session.current = null; globe.dispose(); };
  }, []);
  useEffect(() => { session.current?.update(props); }, [props]);
  const { selected, circuits } = props;
  const ordered = selected ? [selected, ...circuits.filter(c => c.id !== selected.id)] : circuits;

  return (
    <div ref={wrapper} className={styles.viewport} tabIndex={0} role="region" data-testid="season-globe"
      aria-label="Season globe" aria-description="Drag or use arrow keys to rotate. Plus and minus zoom. Home resets the globe.">
      <canvas data-sky aria-hidden="true" />
      <div data-surface className={styles.surface} aria-hidden="true" />
      <canvas data-routes aria-hidden="true" />
      <div data-jet data-testid="calendar-jet" role="img" aria-label="Gulfstream G650 in flight" hidden />
      <div className={styles.pins}>
        {ordered.map(c => (
          <button key={c.id} type="button" data-circuit={c.id} hidden className={styles.pin}
            aria-label={c.city} onClick={() => session.current?.select(c.id)}>
            <span className={styles.mark} />
            <span className={styles.caption} />
          </button>
        ))}
      </div>
    </div>
  );
}
