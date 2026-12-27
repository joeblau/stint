"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DisplayClock } from "@stint/scene/core";
import { acquireViewport } from "@stint/scene/race-host";
import { VenueRenderer } from "@stint/scene/venue";
import type { HUDProps } from "@/lib/viewer";

/** The session lends this view its canvas and fleet. Camera cuts only change
 * the frame supplied to the scene, including while the replay is paused. */
export default function VenueView(props: HUDProps) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  const invalidate = useRef<() => void>(() => {});
  const { track, replay, circuit, prefs } = props;
  // Changing the lighting preference applies at venue open. Reallocating the
  // whole scene while Settings is visible can interrupt an active replay.
  const [opened, setOpened] = useState(() => ({ replay, photoreal: prefs.photorealReplay }));
  if (opened.replay !== replay) setOpened({ replay, photoreal: prefs.photorealReplay });

  useLayoutEffect(() => {
    latest.current = props;
    invalidate.current();
  });

  useEffect(() => {
    const element = host.current!;
    let scene: VenueRenderer | undefined;
    let lease: ReturnType<typeof acquireViewport> | undefined;
    let input = new AbortController();
    let lastCount = -1,
      lastFov = -1,
      lastShot: number | null | undefined,
      lastClearance: string | undefined;
    let mounted = true,
      ready = false,
      presented = false,
      complete = false;
    const display = new DisplayClock((_now, delta) => {
      if (!mounted || !ready || !scene || !lease?.current()) {
        display.setActive(false);
        return;
      }
      const current = latest.current;
      try {
        if (scene.needsRestore) resize();
        const coast = current.camera === "orbit" && scene.view.orbit.coast(delta, current.reducedMotion);
        const frame = current.getFrame();
        scene.render(frame, current, delta);
        if (!presented) {
          presented = true;
          element.dataset.sceneReady = "first";
          current.onReady();
        } else if (complete && element.dataset.sceneReady !== "complete") element.dataset.sceneReady = "complete";
        if ("__stintBench" in window) element.dataset.timeUs = String(Math.round(frame.time * 1e6));
        const { camera, clearance, shotCode } = scene.view;
        if (lastCount !== scene.carCount) element.dataset.carCount = String((lastCount = scene.carCount));
        if (lastFov !== camera.fov) element.dataset.fov = (lastFov = camera.fov).toFixed(3);
        if (lastClearance !== clearance) element.dataset.clearance = lastClearance = clearance;
        if (lastShot !== shotCode) {
          lastShot = shotCode;
          element.dataset.shotCode = String(shotCode ?? "");
        }
        display.setContinuous((current.playing && !current.buffering) || coast);
        if (complete && element.dataset.sceneReady === "first") display.invalidate();
      } catch (error) {
        failure(error);
      }
    });

    function clear() {
      display.setActive(false);
      ready = presented = complete = false;
      delete element.dataset.sceneReady;
      input.abort();
      scene?.dispose();
      scene = undefined;
      lease?.release();
      lease = undefined;
    }

    function failure(error: unknown) {
      clear();
      if (!mounted) return;
      console.warn("Stint 3D", error);
      latest.current.onError(
        error instanceof Error && error.message.startsWith("This device")
          ? error.message
          : "The 3D venue couldn’t load. Showing the circuit map.",
      );
    }

    function refresh() {
      if (!mounted) return;
      display.setActive(ready && latest.current.active && !!lease?.current());
      if (ready) display.invalidate();
    }

    function resize() {
      if (lease?.current()) scene?.resize(element.clientWidth, element.clientHeight, window.devicePixelRatio || 1);
      refresh();
    }

    function lost(terminal: boolean) {
      if (terminal) return failure(Error("The graphics device was lost."));
      clear();
      queueMicrotask(open);
    }

    async function open() {
      if (!mounted) return;
      const controller = (input = new AbortController());
      const { signal } = controller;
      try {
        const resources = await (lease = acquireViewport(
          replay,
          "venue",
          element,
          refresh,
          lost,
          latest.current.reducedMotion,
        )).ready;
        if (signal.aborted) return;
        const instance = (scene = new VenueRenderer(resources, {
          circuit,
          track,
          replay,
          quality: resources.low ? "low" : prefs.quality,
          photorealReplay: !resources.low && opened.photoreal,
          invalidate: refresh,
        }));
        instance.view.orbit.bind(
          resources.canvas,
          {
            active: () => ready && latest.current.active && !!lease?.current(),
            mode: () => latest.current.camera,
            select: (id) => {
              if (id !== latest.current.selectedDriverId) latest.current.onSelectDriver(id);
            },
            pick: (x, y) => instance.pick(x, y),
            breakout: () => latest.current.onCamera("orbit"),
            reduced: () => latest.current.reducedMotion,
            invalidate: refresh,
          },
          signal,
        );
        resize();
        await instance.ready;
        if (signal.aborted) return;
        await resources.world.whenActive();
        if (signal.aborted) return;
        if (instance.needsRestore) resize();
        const current = latest.current;
        await instance.prepare(current.getFrame(), current);
        if (signal.aborted) return;
        ready = true;
        refresh();
        await instance.detailsReady;
        if (signal.aborted) return;
        complete = true;
        refresh();
      } catch (error) {
        if (!signal.aborted) {
          if (ready) console.warn("Venue scenery incomplete", error);
          else failure(error);
        }
      }
    }

    invalidate.current = refresh;
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    window.addEventListener("resize", resize);
    queueMicrotask(open);
    return () => {
      mounted = false;
      invalidate.current = () => {};
      window.removeEventListener("resize", resize);
      observer.disconnect();
      clear();
      display.dispose();
    };
  }, [circuit, track, replay, prefs.quality, opened.photoreal]);

  const driver = props.replay.drivers.find((driver) => driver.id === props.selectedDriverId);
  const label = props.camera === "rearQuarter" ? "rear quarter" : props.camera;
  return (
    <>
      <div
        ref={host}
        role="region"
        tabIndex={0}
        aria-label={`${circuit.title}, ${driver?.name ?? "driver"}, ${label} camera`}
        aria-description="Press C to change camera, Escape for the map. Drag in Chase or Rear quarter for Free orbit. Orbit with arrows, pan with WASD, zoom with plus and minus, and press R to recenter."
        data-venue={track.id}
        data-lens={props.camera}
        style={{ position: "absolute", inset: 0 }}
      />
      {props.camera === "orbit" && (
        <button
          type="button"
          onClick={() => props.onCamera("chase")}
          style={{
            position: "absolute",
            top: "calc(76px + env(safe-area-inset-top))",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 4,
            border: "1px solid #ffffff45",
            background: "#111b",
            color: "#fff",
            borderRadius: 24,
            backdropFilter: "blur(16px)",
            minHeight: 44,
            padding: "0 16px",
            whiteSpace: "nowrap",
            cursor: "pointer",
          }}
        >
          Return to Chase
        </button>
      )}
    </>
  );
}
