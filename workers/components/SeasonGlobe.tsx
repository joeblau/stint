"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Circuit, Track } from "@stint/replay-core/types";
import { season } from "@stint/replay-core/catalog";
import { daylight } from "@stint/replay-core/sun";
import { DisplayClock } from "@stint/scene/core/clock";
import { drawRoutes, drawSky, flightCenter, seasonRoutes, sizeCanvas } from "@stint/scene/globe/routes";
import { Orbit, localFrame, toCamera } from "@stint/scene/globe/view";
import { cityName, clusterDistance } from "@stint/scene/globe/pins";
import { gestures } from "@stint/scene/globe/controls";
import { distanceKm, durationLabel } from "@stint/scene/globe/geodesy";
import { fitTrack } from "@stint/scene/map/camera";
import { bindControls } from "@stint/scene/map/controls";
import type { FlyoverClock } from "@stint/scene/map/flight";
import { trackFlyover } from "@stint/scene/camera/flyover";
import {
  clearMapFlight, currentMapPose, flightOpacity, geoCamera, localView, mapFlight,
  MAP_LIMIT, ORBIT_LIMIT, overview, startMapFlight, TRANSITION_MS, type GeoCamera,
} from "@stint/scene/camera/flight";
import { weekendDates, weekendStatus } from "./calendar/dates";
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

export interface GlobeProps extends StageProps {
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

export interface CalendarFallbackProps {
  circuits: Circuit[];
  selected: Circuit | null;
  statusTime: number | null;
  onSelect: (circuit: Circuit) => void;
}

type Earth = NonNullable<Awaited<ReturnType<typeof import("@stint/scene/globe/earth").createEarth>>>;
type Flight = { from: GeoCamera; to: GeoCamera; began: number; entering: boolean };
const routes = seasonRoutes(season);

export function canUse2DCanvas(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const ok = typeof probe.getContext === "function" && probe.getContext("2d") !== null;
    probe.width = 0;
    probe.height = 0;
    return ok;
  } catch {
    return false;
  }
}

function fallbackMarkerContext(): CanvasRenderingContext2D {
  const noop = () => {};
  return {
    font: "",
    strokeStyle: "",
    lineWidth: 1,
    measureText: (text: string) => ({ width: text.length * 6.5 }) as TextMetrics,
    setLineDash: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    stroke: noop,
  } as unknown as CanvasRenderingContext2D;
}

export function CalendarFallback({ circuits, selected, statusTime, onSelect }: CalendarFallbackProps) {
  const ordered = [...circuits].sort((a, b) => {
    if (a.round > 0 && b.round > 0) return a.round - b.round;
    if (a.round > 0) return -1;
    if (b.round > 0) return 1;
    return a.title.localeCompare(b.title, "en");
  });
  const selectedIndex = selected ? ordered.findIndex(c => c.id === selected.id) : -1;
  const previous = selectedIndex > 0 ? ordered[selectedIndex - 1] : undefined;
  const next = selectedIndex >= 0 ? ordered[selectedIndex + 1] : ordered[0];
  const origin = selected && selected.round > 1
    ? ordered.find(c => c.round === selected.round - 1)
    : undefined;
  const legKm = selected && origin ? distanceKm(origin, selected) : null;
  const selectedStatus = selected && selected.round > 0 && statusTime !== null
    ? weekendStatus(selected, statusTime)
    : null;

  function handleListKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let target = -1;
    switch (event.key) {
      case "ArrowUp":
      case "ArrowLeft":
        target = Math.max(0, index - 1);
        break;
      case "ArrowDown":
      case "ArrowRight":
        target = Math.min(ordered.length - 1, index + 1);
        break;
      case "Home":
        target = 0;
        break;
      case "End":
        target = ordered.length - 1;
        break;
      default:
        return;
    }
    if (target === index || target < 0) return;
    event.preventDefault();
    event.currentTarget.closest("ul")?.children[target]?.querySelector<HTMLButtonElement>("button")?.focus();
  }

  return (
    <div
      data-testid="calendar-dom-fallback"
      style={{
        width: "min(520px, calc(100% - 32px))",
        margin: "0 auto",
        padding: "78px 0 96px",
        color: "#f5f5f5",
        fontFamily: "var(--font-sans)",
        display: "grid",
        gap: "14px",
      }}
    >
      <div
        style={{
          border: "1px solid rgb(255 255 255 / 12%)",
          borderRadius: "18px",
          background: "linear-gradient(135deg, rgb(24 26 31 / 92%), rgb(13 14 18 / 90%))",
          padding: "16px 18px",
          display: "grid",
          gap: "12px",
        }}
      >
        <p
          role="status"
          style={{
            margin: 0,
            fontSize: "11px",
            letterSpacing: "0.06em",
            textTransform: "uppercase",
            color: "#a7aab1",
            fontFamily: "var(--font-mono)",
          }}
        >
          Interactive globe unavailable · Calendar list view
        </p>
        {selected ? (
          <div style={{ display: "grid", gap: "6px" }}>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px",
                alignItems: "center",
                fontSize: "11px",
                color: "#c2c5ca",
                fontFamily: "var(--font-mono)",
                textTransform: "uppercase",
              }}
            >
              <span>{selected.round > 0 ? `Round ${String(selected.round).padStart(2, "0")}` : "Archive"}</span>
              {selectedStatus && <span style={{ color: "#ff534e" }}>{selectedStatus}</span>}
              {selected.round > 0 && weekendDates(selected) && (
                <span>{weekendDates(selected)} {selected.startDate.slice(0, 4)}</span>
              )}
            </div>
            <h2
              style={{
                margin: 0,
                fontSize: "26px",
                lineHeight: 1.05,
                fontFamily: "var(--font-display)",
                textTransform: "uppercase",
              }}
            >
              {selected.title}
            </h2>
            <p style={{ margin: 0, fontSize: "13px", color: "#a7aab1" }}>
              {selected.subtitle} · {cityName(selected)}, {selected.country}
            </p>
            <dl
              style={{
                margin: "4px 0 0",
                display: "flex",
                flexWrap: "wrap",
                gap: "12px 24px",
                fontSize: "12px",
              }}
            >
              <div>
                <dt style={{ color: "#90949e", fontSize: "10px", textTransform: "uppercase", fontFamily: "var(--font-mono)" }}>
                  Lap length
                </dt>
                <dd style={{ margin: "2px 0 0", fontFamily: "var(--font-mono)" }}>
                  {(selected.length / 1_000).toFixed(3)} km
                </dd>
              </div>
              {legKm !== null && origin && (
                <div>
                  <dt style={{ color: "#90949e", fontSize: "10px", textTransform: "uppercase", fontFamily: "var(--font-mono)" }}>
                    From {cityName(origin)}
                  </dt>
                  <dd style={{ margin: "2px 0 0", fontFamily: "var(--font-mono)" }}>
                    {Math.round(legKm).toLocaleString("en-US")} km · {durationLabel(legKm)}
                  </dd>
                </div>
              )}
            </dl>
          </div>
        ) : (
          <div style={{ display: "grid", gap: "4px" }}>
            <h2 style={{ margin: 0, fontSize: "24px", fontFamily: "var(--font-display)", textTransform: "uppercase" }}>
              Season Calendar
            </h2>
            <p style={{ margin: 0, fontSize: "13px", color: "#a7aab1" }}>
              {ordered.length} {ordered.length === 1 ? "circuit" : "circuits"} available. Select a race to inspect.
            </p>
          </div>
        )}
        <div
          role="group"
          aria-label="Race navigation"
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}
        >
          <button
            type="button"
            aria-label="Previous race"
            disabled={!previous}
            onClick={() => previous && onSelect(previous)}
            style={{
              padding: "8px 12px",
              borderRadius: "8px",
              border: "1px solid rgb(255 255 255 / 12%)",
              background: "rgb(255 255 255 / 7%)",
              color: "#f5f5f5",
              fontSize: "12px",
              fontWeight: 600,
              cursor: previous ? "pointer" : "default",
              opacity: previous ? 1 : 0.35,
            }}
          >
            Previous
          </button>
          <span style={{ fontSize: "11px", color: "#90949e", fontFamily: "var(--font-mono)" }}>
            {selectedIndex >= 0 ? `${selectedIndex + 1} / ${ordered.length}` : `${ordered.length} venues`}
          </span>
          <button
            type="button"
            aria-label="Next race"
            disabled={!next}
            onClick={() => next && onSelect(next)}
            style={{
              padding: "8px 12px",
              borderRadius: "8px",
              border: "1px solid rgb(255 255 255 / 12%)",
              background: "rgb(255 255 255 / 7%)",
              color: "#f5f5f5",
              fontSize: "12px",
              fontWeight: 600,
              cursor: next ? "pointer" : "default",
              opacity: next ? 1 : 0.35,
            }}
          >
            Next
          </button>
        </div>
      </div>

      <nav
        aria-label="Calendar venues"
        style={{
          border: "1px solid rgb(255 255 255 / 12%)",
          borderRadius: "18px",
          background: "linear-gradient(135deg, rgb(24 26 31 / 92%), rgb(13 14 18 / 90%))",
          overflow: "hidden",
        }}
      >
        <ul
          style={{
            listStyle: "none",
            margin: 0,
            padding: "6px",
            display: "grid",
            gap: "4px",
          }}
        >
          {ordered.map((circuit, index) => {
            const active = circuit.id === selected?.id;
            const status = circuit.round > 0 && statusTime !== null ? weekendStatus(circuit, statusTime) : null;
            const dates = weekendDates(circuit);
            const roundLabel = circuit.round > 0 ? String(circuit.round).padStart(2, "0") : "•";
            const detail = circuit.round > 0
              ? [cityName(circuit), dates].filter(Boolean).join(" · ")
              : `${circuit.country} · ${(circuit.length / 1_000).toFixed(3)} km`;
            const label = [
              circuit.round > 0 ? `Round ${circuit.round}` : "Archive",
              circuit.title,
              detail,
              status,
            ].filter(Boolean).join(", ");
            return (
              <li key={circuit.id}>
                <button
                  type="button"
                  data-circuit={circuit.id}
                  data-testid={`venue-${circuit.id}`}
                  data-active={active ? "" : undefined}
                  aria-current={active ? "location" : undefined}
                  aria-label={label}
                  onClick={() => onSelect(circuit)}
                  onKeyDown={event => handleListKeyDown(event, index)}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    gap: "12px",
                    textAlign: "left",
                    padding: "10px 12px",
                    borderRadius: "10px",
                    border: active ? "1px solid rgb(225 6 0 / 60%)" : "1px solid transparent",
                    background: active ? "rgb(225 6 0 / 22%)" : "transparent",
                    color: "#f5f5f5",
                    cursor: "pointer",
                  }}
                >
                  <span
                    style={{
                      minWidth: "24px",
                      fontSize: "11px",
                      fontFamily: "var(--font-mono)",
                      color: active ? "#ff534e" : "#90949e",
                      fontWeight: 600,
                    }}
                  >
                    {roundLabel}
                  </span>
                  <span style={{ flex: 1, minWidth: 0, display: "grid", gap: "2px" }}>
                    <strong style={{ fontSize: "13px", fontWeight: 600 }}>{circuit.title}</strong>
                    <span style={{ fontSize: "11px", color: "#a7aab1" }}>{detail}</span>
                  </span>
                  {(status || !circuit.round) && (
                    <span
                      style={{
                        fontSize: "10px",
                        fontFamily: "var(--font-mono)",
                        textTransform: "uppercase",
                        color: status === "Completed" ? "#f5f5f5" : "#90949e",
                      }}
                    >
                      {status ?? "Archive"}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
          {ordered.length === 0 && (
            <li style={{ padding: "16px", textAlign: "center", color: "#a7aab1", fontSize: "13px" }}>
              No circuits available.
            </li>
          )}
        </ul>
      </nav>
    </div>
  );
}

export function mountGlobe(viewport: HTMLDivElement, initial: GlobeProps, onUnavailable: () => void) {
  const skyEl = viewport.querySelector<HTMLCanvasElement>("[data-sky]");
  const surfaceEl = viewport.querySelector<HTMLDivElement>("[data-surface]");
  const overlayEl = viewport.querySelector<HTMLCanvasElement>("[data-routes]");
  const jetEl = viewport.querySelector<HTMLDivElement>("[data-jet]");
  if (!skyEl || !surfaceEl || !overlayEl || !jetEl) {
    viewport.dataset.backend = "dom";
    onUnavailable();
    return {
      unavailable: true,
      ready: Promise.resolve(),
      update() {},
      select() {},
      dispose() {},
    };
  }
  const sky = skyEl;
  const surface = surfaceEl;
  const overlay = overlayEl;
  const jet = jetEl;
  const app = viewport.closest("main");
  const orbit = new Orbit(initial.selected);
  const completed = new Set<string>();
  const ctx = overlay.getContext("2d");
  const pins = markers(viewport, ctx ?? fallbackMarkerContext());
  const life = new AbortController();
  const { signal } = life;
  const search = typeof location !== "undefined" ? location.search : "";
  const forced = new URLSearchParams(search).get("forceFlight") === "1" ||
    (typeof window !== "undefined" && !!(window as Window & { __STINT_FORCE_FLIGHT__?: boolean }).__STINT_FORCE_FLIGHT__);
  let props = initial;
  let light = props.selected ? daylight(props.selected, 0, "raceTime") : 1;
  let current = orbit.frame(viewport.clientWidth, viewport.clientHeight, performance.now());
  let pinSelection: string | undefined;
  let gpu: Earth | undefined;
  let fallback: ReturnType<typeof softwareStage> | undefined;
  let unavailable = false;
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
    app?.style.setProperty("--calendar-opacity", String(calendar));
    app?.style.setProperty("--race-opacity", String(race));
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
    if (!width || !height || signal.aborted || unavailable) return;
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
    const dpr = (typeof window !== "undefined" ? window.devicePixelRatio : globalThis.devicePixelRatio) || 1;
    const display = local ? {
      width, height, view: local.view, satellite: pose?.satellite ?? !!props.satellite,
      daylight: pose?.daylight ?? light, wetness: pose?.wetness ?? 0,
      pixelRatio: Math.min(dpr, 2, Math.sqrt(4_000_000 / (width * height))),
    } : undefined;
    mapControls = !!display && current.distance <= (manual || props.tour ? MAP_LIMIT : 10_000) && !transition;
    overlay.style.pointerEvents = mapControls ? "auto" : "none";
    const { ctx: overlayCtx } = sizeCanvas(overlay, width, height);
    overlayCtx?.clearRect(0, 0, width, height);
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
    if (unavailable) return;
    if (fallback) {
      surface.style.setProperty("--cx", current.cx + "px");
      surface.style.setProperty("--cy", current.cy + "px");
      surface.style.setProperty("--diameter", current.radius * 2 + "px");
      try {
        fallback.draw(current, moving, overlay, routes, props.selected, completed, orbit, display, blend);
      } catch {
        useDomFallback();
        return;
      }
    } else if (!gpu) {
      drawRoutes(overlay, current, routes, props.selected, completed, orbit.trail, orbit.progress);
    }
    if (jet.hidden === !!current.jet) jet.hidden = !current.jet;
    pins.update(current, props.circuits, props.selected, completed, !!props.tour);
    if (running || inertia || orbit.moving) invalidate();
  }

  function select(id: string) {
    if (unavailable || signal.aborted) return;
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
        if (signal.aborted || unavailable || generation !== pendingJet) return;
        orbit.fly(origin, selected, performance.now());
        invalidate();
      });
    } else {
      const distance = !origin || (byJet && props.reducedMotion) ? 4_000_000 : byJet ? 6_000 : 300_000;
      orbit.focus(selected, overview.distance / distance, performance.now(), props.reducedMotion);
    }
  }

  function update(next: GlobeProps) {
    if (unavailable || signal.aborted) return;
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

  function clearFade() {
    clearMapFlight(viewport);
    app?.style.removeProperty("--calendar-opacity");
    app?.style.removeProperty("--race-opacity");
    viewport.style.removeProperty("opacity");
  }

  function teardown() {
    clearFade();
    stopTour?.();
    stopTour = undefined;
    observer?.disconnect();
    controls.dispose();
    gpu?.dispose();
    gpu = undefined;
    fallback?.dispose();
    fallback = undefined;
    life.abort();
    surface.replaceChildren();
  }

  function useDomFallback() {
    if (unavailable || signal.aborted) return;
    unavailable = true;
    teardown();
    surface.dataset.renderer = viewport.dataset.backend = "dom";
    if (props.transitioning) props.onFlightComplete?.();
    onUnavailable();
  }

  function useFallback() {
    if (unavailable || signal.aborted) return;
    gpu?.dispose();
    gpu = undefined;
    fallback?.dispose();
    fallback = undefined;
    if (!canUse2DCanvas()) {
      useDomFallback();
      return;
    }
    fallback = softwareStage(surface, invalidate);
    const stageCanvas = surface.querySelector("canvas");
    if (!stageCanvas || stageCanvas.getContext("2d") === null) {
      fallback.dispose();
      fallback = undefined;
      useDomFallback();
      return;
    }
    fallback.setTrack(props.track);
    surface.dataset.renderer = viewport.dataset.backend = "canvas2d";
    invalidate();
  }
  async function initialize(attempt = 0) {
    gpu?.dispose();
    gpu = undefined;
    surface.replaceChildren();
    const { createEarth } = await import("@stint/scene/globe/earth");
    if (signal.aborted || unavailable) return;
    const next = await createEarth(surface, season, invalidate, signal, () => initialize(1), useFallback, attempt);
    if (signal.aborted || unavailable) return next?.dispose();
    if (!next) return useFallback();
    gpu = next;
    gpu.setTrack(props.track);
    surface.dataset.renderer = gpu.backend;
    invalidate();
  }

  function visibility() {
    if (document.hidden) {
      pendingJet++;
      controls.stop();
      orbit.interrupt();
    }
  }
  document.addEventListener("visibilitychange", visibility, { signal });
  const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
    if (unavailable || signal.aborted || !viewport.clientWidth || !viewport.clientHeight) return;
    drawSky(sky, viewport.clientWidth, viewport.clientHeight);
    invalidate();
  }) : undefined;
  observer?.observe(viewport);
  void document.fonts?.ready.then(() => {
    if (unavailable || signal.aborted) return;
    pins.refresh();
    invalidate();
  });
  previousTrack = props.track;
  ready = initialize().catch(useFallback);
  if (initial.transitioning) fade(0);
  status();

  return {
    get unavailable() { return unavailable; },
    ready,
    update,
    select,
    dispose() {
      if (signal.aborted) return;
      teardown();
    },
  };
}

export default function SeasonGlobe(props: GlobeProps) {
  const wrapper = useRef<HTMLDivElement>(null);
  const session = useRef<ReturnType<typeof mountGlobe> | null>(null);
  const initial = useRef(props);
  const [domFallback, setDomFallback] = useState(false);

  useEffect(() => {
    const node = wrapper.current;
    if (!node) return;
    const globe = mountGlobe(node, initial.current, () => {
      session.current = null;
      setDomFallback(true);
    });
    if (!globe.unavailable) session.current = globe;
    return () => {
      session.current = null;
      globe.dispose();
    };
  }, []);

  useEffect(() => {
    session.current?.update(props);
  }, [props]);

  useEffect(() => {
    if (domFallback && props.transitioning) props.onFlightComplete?.();
  }, [domFallback, props.transitioning, props.onFlightComplete]);

  useEffect(() => {
    if (domFallback && props.tour) props.onEnd();
  }, [domFallback, props.tour, props.onEnd]);

  if (domFallback) {
    return (
      <div
        ref={wrapper}
        className={styles.viewport}
        role="region"
        data-testid="season-globe"
        data-backend="dom"
        aria-label="Season calendar"
        style={{
          cursor: "default",
          touchAction: "auto",
          userSelect: "auto",
          WebkitUserSelect: "auto",
          overflow: "auto",
        }}
      >
        <CalendarFallback
          circuits={props.circuits}
          selected={props.selected}
          statusTime={props.statusTime}
          onSelect={props.onSelect}
        />
      </div>
    );
  }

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
