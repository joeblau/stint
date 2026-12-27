"use client";

import { useLayoutEffect, useRef } from "react";
import type { ViewProps } from "@/lib/viewer";
import { skyState, weatherDay } from "./weatherMath";
import { paintWeather } from "./weatherPaint";

type CanvasProps = Pick<ViewProps, "active" | "getFrame" | "frame" | "reducedMotion" | "playing">;
type Atmosphere = CanvasProps & Pick<ViewProps, "weather" | "circuit" | "replay" | "lighting">;

function WeatherCanvas({ sky, getFrame, frame, reducedMotion, playing, active }: CanvasProps & {
  sky: ReturnType<typeof skyState>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const input = useRef(sky);
  const refresh = useRef<() => void>(() => {});
  const animate = active && playing && sky.cloudy && !reducedMotion;
  useLayoutEffect(() => { input.current = sky; });

  useLayoutEffect(() => {
    const element = canvas.current!;
    const ctx = element.getContext("2d");
    if (!ctx) return;
    let width = 0, height = 0, request = 0, previous = -Infinity;
    function paint() {
      if (ctx && active && !document.hidden && width && height)
        paintWeather(ctx, width, height, input.current, reducedMotion ? 0 : getFrame().time, reducedMotion);
    }
    function resize() {
      width = element.clientWidth;
      height = element.clientHeight;
      const scale = Math.min(window.devicePixelRatio, 1.5);
      element.width = Math.round(width * scale);
      element.height = Math.round(height * scale);
      ctx?.setTransform(scale, 0, 0, scale, 0, 0);
      paint();
    }
    function tick(now: number) {
      if (now - previous >= 1000 / 30 - .5) {
        previous = now;
        paint();
      }
      request = requestAnimationFrame(tick);
    }
    function visibility() {
      cancelAnimationFrame(request);
      if (document.hidden) return;
      if (animate) request = requestAnimationFrame(tick);
      else paint();
    }
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    refresh.current = paint;
    resize();
    document.addEventListener("visibilitychange", visibility);
    if (animate && !document.hidden) request = requestAnimationFrame(tick);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      cancelAnimationFrame(request);
      refresh.current = () => {};
    };
  }, [animate, active, getFrame, reducedMotion]);

  const frozenTime = !animate && !reducedMotion && sky.cloudy ? frame.time : 0;
  useLayoutEffect(() => {
    if (!animate) refresh.current();
  }, [animate, frozenTime, sky.day, sky.rain, sky.humidity, sky.temperature, sky.wind, sky.x, sky.y]);

  return <canvas ref={canvas} data-testid="weather-overlay" aria-hidden="true"
    style={{ position: "absolute", inset: 0, pointerEvents: "none", width: "100%", height: "100%" }} />;
}

/** Circuit map only. The venue renderer owns depth-aware precipitation. */
export function WeatherLayer(props: Atmosphere) {
  if (!props.weather) return null;
  const sky = skyState(props.weather, weatherDay(props));
  return sky.cloudy || sky.hot ? <WeatherCanvas {...props} sky={sky} /> : null;
}
