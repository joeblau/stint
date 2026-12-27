import type { RaceFrame, Replay, Track, Circuit, Lighting } from '@stint/replay-core/types';
import { loadAtlas, type Atlas, type MapCredits } from './atlas';
import { solarAngles } from '@stint/replay-core/sun';
import { cameraChanged, DisplayClock } from '../core/clock';
import { applyMapFlight, clearMapPose, geoCamera, publishMapPose, subscribeMapFlight } from '../camera/flight';
import { RenderStats } from '../core/stats';
import { FollowCamera } from './follow';
import { Transition } from './transition';
import {
  fitTrack,
  flyoverDuration,
  flyoverView,
  followView,
  interpolateView,
  limit,
  type Shape,
  type View,
} from './camera';
import { createCanvasMap, sizeCanvas } from './canvas';
import { preloadPaths } from './preload';
import type { CircuitEdgeDocument } from './document';
import { bindControls } from './controls';
import type { FlyoverClock } from './flight';
import { hitTest, MarkerLayout, paintMarkers, type Marker } from './markers';
import type { DrawFrame } from './renderer';

interface SceneProps {
  track: Track;
  replay: Replay;
  circuit: Circuit;
  lighting: Lighting;
  prefs: {
    quality: string;
    tilt: boolean;
    labels: boolean;
    followsHeading: boolean;
    satellite: boolean;
    carScale: number;
  };
  daylight: number;
  controlsVisible: boolean;
  selectedDriverId: string;
  weather: { rainfall: number | null } | null;
  playing: boolean;
  follow: boolean;
  reducedMotion: boolean;
  overviewReset: number;
  flyoverStart: number | null;
  flight?: FlyoverClock | null;
  getFrame(): RaceFrame;
  onReady(): void;
  onManualMove(): void;
  onFlyoverEnd(): void;
  onSelectDriver(id: string): void;
}

interface Elements {
  host: HTMLDivElement;
  background: HTMLCanvasElement;
  overlay: HTMLCanvasElement;
  compass: SVGSVGElement;
}

/** One owner for the camera, input gestures and presentation clocks. A tile-free
 * circuit remains interactive during GPU startup or after context loss. */
export function attachMap(
  { host, background, overlay, compass }: Elements,
  read: () => SceneProps,
  onMap: (atlas: MapCredits | null) => void,
  availability: (available: boolean) => void,
) {
  const life = new AbortController();
  const { signal } = life;
  const layout = new MarkerLayout();
  let options = read();
  const { track, replay } = options;
  const ctx = overlay.getContext('2d')!;
  let atlas: Atlas | null = null;
  let paths: CircuitEdgeDocument | null = null;
  let gpu: Awaited<ReturnType<typeof import('./webgpu').createWebGPUMap>> | null = null;
  let stats: RenderStats | undefined;
  let generation = 0;
  const region = host.parentElement!;
  const followCamera = new FollowCamera();
  const controlsFade = new Transition(350),
    lightingFade = new Transition(800);
  const clock = new DisplayClock(draw, signal);
  let visible: Marker[] = [];
  let manual = false;
  let released = false;
  let ready = false;

  let size: Shape = { width: Math.max(1, overlay.clientWidth), height: Math.max(1, overlay.clientHeight) };
  let overview = fitTrack(track, size, options.prefs.tilt ? 48 : 0);
  let high = fitTrack(track, size, 45);
  let view = overview;
  let flightOrigin = view;
  let transition: { from: View; start: number; duration: number; to?: View } | null = null;
  const invalidate = clock.invalidate;
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.hidden) {
        gpu?.stop();
        followCamera.reset();
        transition = null;
      }
    },
    { signal },
  );
  window.addEventListener('online', invalidate, { signal });
  window.addEventListener('offline', invalidate, { signal });
  const canvas = createCanvasMap(background, track, invalidate, availability);
  let stopFlight = options.flight?.subscribe(invalidate);
  let lastFlightTime = 0;
  function present(frame: DrawFrame, models: boolean) {
    if (signal.aborted) return;
    sizeCanvas(overlay, frame.display, frame.display.pixelRatio);
    visible = frame.markers;
    region.dataset.backend = gpu?.backend ?? 'canvas2d';
    region.dataset.carCount = String(visible.length);
    if ('__stintBench' in window) region.dataset.timeUs = String(Math.round(frame.time * 1e6));
    region.dataset.sceneReady = gpu?.ready || stats ? 'complete' : 'first';
    // At detail zoom the fleet paints its own camera-facing tags. Keep hit
    // rectangles at their exact projected positions for both pointer and touch.
    const ppm = frame.display.view.ppm;
    const close = models && ppm >= 14;
    if (close)
      for (const marker of visible) {
        const ratio = marker.length / (5.25 * marker.scale * ppm);
        const up = Math.max(29 * marker.scale, ppm * marker.scale * 3.2) * ratio;
        marker.label =
          frame.labels && frame.controls > 0
            ? {
                left: marker.x - 21.5 * ratio,
                right: marker.x + 21.5 * ratio,
                top: marker.y - up - 9 * ratio,
                bottom: marker.y - up + 9 * ratio,
              }
            : undefined;
      }
    paintMarkers(ctx, visible, frame.display, close ? 0 : frame.controls, models);
    compass.style.transform = 'rotate(' + -frame.display.view.bearing + 'deg)';
    if (!ready) {
      ready = true;
      read().onReady();
    }
  }
  function fallback(retry = false) {
    if (signal.aborted) return;
    ++generation;
    gpu?.dispose();
    gpu = null;
    host.replaceChildren();
    host.style.visibility = 'hidden';
    background.style.visibility = 'visible';
    if (retry) {
      queueMicrotask(open);
    } else {
      stats ??= new RenderStats(background, 'canvas2d');
      void preloadPaths(track).then((value) => {
        if (signal.aborted) return;
        paths = value;
        invalidate();
      });
      void loadAtlas(track, signal)
        .catch(() => null)
        .then((value) => {
          if (signal.aborted) return;
          atlas = value;
          onMap(value);
          availability(!!atlas?.ortho);
          invalidate();
        });
    }
    invalidate();
  }
  async function open() {
    if (signal.aborted) return;
    if (new URLSearchParams(location.search).get('backend') === 'canvas2d') return fallback();
    const opening = ++generation;
    try {
      const { createWebGPUMap } = await import('./webgpu');
      const layer = await createWebGPUMap(
        host,
        track,
        replay,
        invalidate,
        (terminal) => fallback(!terminal),
        read().reducedMotion,
        signal,
        onMap,
        availability,
      );
      if (signal.aborted || generation !== opening) {
        layer.dispose();
        return;
      }
      gpu = layer;
      invalidate();
    } catch {
      if (generation === opening) fallback();
    }
  }
  function draw(now: number, deltaMs: number) {
    if (signal.aborted) return;
    const next = read();
    const frame = next.getFrame();
    const elapsed = deltaMs / 1000;
    const satelliteChanged = next.prefs.satellite !== options.prefs.satellite;
    const changedTilt = next.prefs.tilt !== options.prefs.tilt;
    const reset = next.overviewReset !== options.overviewReset;
    const changedDriver = options.selectedDriverId !== next.selectedDriverId;
    const changedFollow = next.follow !== options.follow && (next.follow || !manual);
    const hasFlight = next.flyoverStart !== null;
    const runningFlight = !next.flight || (next.flight.playing && !next.flight.suspended);
    if (next.flight !== options.flight) {
      stopFlight?.();
      stopFlight = next.flight?.subscribe(invalidate);
      lastFlightTime = 0;
    }
    const lastView = view;
    if (!next.follow && !hasFlight) released = false;
    const headingModeChanged = next.follow && next.prefs.followsHeading !== options.prefs.followsHeading;
    if (reset || changedFollow || (next.follow && changedDriver) || headingModeChanged) {
      manual = released = false;
      transition = { from: view, start: now, duration: 1800 };
      followCamera.reset();
    }
    if (changedTilt) {
      overview = fitTrack(track, size, next.prefs.tilt ? 48 : 0);
      transition = {
        from: view,
        start: now,
        duration: 1800,
        to: manual ? { ...view, pitch: next.prefs.tilt ? 48 : 0 } : undefined,
      };
    }
    if (hasFlight && options.flyoverStart !== next.flyoverStart) {
      flightOrigin = view;
      manual = released = false;
      transition = null;
    }
    options = next;
    if (hasFlight && !released) {
      const seconds = next.flight?.time(now) ?? Math.max(0, (now - next.flyoverStart!) / 1000);
      const duration = flyoverDuration(track);
      // Begin subsequent loops at the pullback camera to avoid a cut.
      if (next.flight?.loop && lastFlightTime > duration - 1 && seconds < 1)
        flightOrigin = flyoverView(track, size, flightOrigin, high, duration);
      lastFlightTime = seconds;
      if ((seconds >= duration && runningFlight && !next.flight?.loop) || next.reducedMotion) {
        released = true;
        next.onFlyoverEnd();
      } else view = flyoverView(track, size, flightOrigin, high, seconds);
    } else if (!manual || transition) {
      const car = frame.cars.find((c) => c.driver.id === next.selectedDriverId);
      let target = overview;
      if (next.follow && car?.visible && car.onCircuit !== false && !released) {
        if (!next.prefs.followsHeading) followCamera.reset();
        const bearing = next.prefs.followsHeading
          ? followCamera.track(
              car.driver.id,
              car.mapHeading,
              frame.time,
              elapsed,
              next.playing,
              next.reducedMotion,
            )
          : 0;
        target = followView(car, bearing, next.prefs.tilt, size);
      } else followCamera.reset();
      if (transition) {
        const t = next.reducedMotion ? 1 : (now - transition.start) / transition.duration;
        view = interpolateView(transition.from, transition.to ?? target, t);
        if (t >= 1) transition = null;
      } else view = target;
    }
    const animate = hasFlight ? runningFlight && !released : next.playing || !!transition;

    if (
      animate && !next.reducedMotion && lastView !== view &&
      !cameraChanged(geoCamera(track, size.height, lastView), geoCamera(track, size.height, view))
    ) view = lastView;
    const controls = controlsFade.sample(Number(next.controlsVisible && !hasFlight), now, next.reducedMotion);
    const day =
      next.lighting === 'raceTime'
        ? solarAngles(next.circuit, frame.time, replay.startDate).elevation >= -0.833
        : next.lighting === 'day';
    const daylight = lightingFade.sample(Number(day), now, next.reducedMotion || satelliteChanged);
    clock.setContinuous(animate || controlsFade.running || lightingFade.running);
    const ratio = Math.min(devicePixelRatio || 1, next.prefs.quality === 'low' ? 1 : 2);
    const satellite = next.prefs.satellite;
    const display = {
      ...size,
      view,
      pixelRatio: ratio,
      satellite,
      daylight,
      wetness: next.weather?.rainfall ?? 0,
    };
    publishMapPose(region, track, display);
    if (applyMapFlight(region, track, display, now)) clock.setContinuous(true);
    const markers = hasFlight
      ? []
      : layout.place(frame, display, {
          selected: next.selectedDriverId,
          scale: next.prefs.carScale,
          labels: next.prefs.labels,
          visible: controls > 0,
          trajectoryVersion: replay.manifest?.trajectoryVersion,
        });
    const lastFrame = {
      display,
      markers,
      selected: next.selectedDriverId,
      playing: next.playing,
      controls,
      time: frame.time,
      labels: next.prefs.labels,
      reducedMotion: next.reducedMotion,
    };
    if (gpu) {
      if (!gpu.current()) return;
      try {
        const models = gpu.draw(lastFrame);
        host.style.visibility = 'visible';
        background.style.visibility = 'hidden';
        present(lastFrame, models);
        return;
      } catch (error) {
        console.warn('Stint map switched to 2D', error);
        fallback();
      }
    }
    canvas.draw(display, atlas, paths);
    present(lastFrame, false);
    stats?.frame(now);
  }
  const controls = bindControls(
    overlay,
    {
      getSize: () => size,
      getView: () => view,
      hit: (p) => hitTest(visible, p),
      select: (id) => read().onSelectDriver(id),
      move(changed) {
        transition = null;
        manual = true;
        followCamera.reset();
        if (!released && (read().follow || read().flyoverStart !== null)) {
          released = true;
          read().onManualMove();
        }
        const ppm = limit(changed.ppm, (size.height * 1.5) / 2_000_000, 35);
        const reach = 2_000_000;
        view = { ...changed, ppm, x: limit(changed.x, -reach, reach), z: limit(changed.z, -reach, reach) };
        invalidate();
      },
    },
    signal,
  );
  const observer = new ResizeObserver(() => {
    if (!overlay.clientWidth || !overlay.clientHeight) return;
    if (size.width === overlay.clientWidth && size.height === overlay.clientHeight) return;
    size = { width: overlay.clientWidth, height: overlay.clientHeight };
    overview = fitTrack(track, size, options.prefs.tilt ? 48 : 0);
    high = fitTrack(track, size, 45);
    invalidate();
  });
  observer.observe(overlay);
  draw(performance.now(), 0);
  queueMicrotask(open);
  let active = true;
  let inFlight = false;
  function updateActivity() {
    clock.setActive(active || inFlight);
    if (!active && !inFlight) {
      gpu?.stop();
      transition = null;
      followCamera.reset();
    }
  }
  subscribeMapFlight(region, (value) => {
    inFlight = value;
    updateActivity();
    if (inFlight) invalidate();
  }, signal);
  return {
    ...controls,
    invalidate,
    setActive(value: boolean) {
      active = value;
      updateActivity();
    },
    dispose() {
      clearMapPose(region);
      life.abort();
      stopFlight?.();
      stats?.dispose();
      observer.disconnect();
      gpu?.dispose();
      canvas.dispose();
      host.style.visibility = 'hidden';
      background.style.visibility = 'visible';
    },
  };
}
