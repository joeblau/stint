import type { Track } from "@stint/replay-core/types";
import { RenderStats } from "@stint/scene/core/stats";
import { createCanvasMap } from "@stint/scene/map/canvas";
import { loadAtlas, type Atlas, type MapDisplay } from "@stint/scene/map/atlas";
import type { Frame } from "@stint/scene/globe/view";
import { canvasEarth } from "@stint/scene/globe/fallback";
import { drawRoutes, seasonRoutes } from "@stint/scene/globe/routes";
import type { Circuit } from "@stint/replay-core/types";
import type { Orbit } from "@stint/scene/globe/view";

export function softwareStage(host: HTMLElement, invalidate: () => void) {
  const canvas = document.createElement("canvas");
  const surface = document.createElement("canvas");
  host.replaceChildren(canvas, surface);
  surface.hidden = true;
  const earth = canvasEarth(canvas, invalidate);
  const stats = new RenderStats(canvas, "canvas2d");
  let local: ReturnType<typeof createCanvasMap> | undefined;
  let atlas: Atlas | null = null;
  let load: AbortController | undefined;
  function setTrack(track?: Track) {
    load?.abort();
    local?.dispose();
    local = undefined;
    atlas = null;
    if (!track) return;
    local = createCanvasMap(surface, track, invalidate);
    load = new AbortController();
    const { signal } = load;
    void loadAtlas(track, signal).then(data => {
      if (signal.aborted) return;
      atlas = data;
      invalidate();
    }).catch(() => {});
  }
  function draw(frame: Frame, moving: boolean, overlay: HTMLCanvasElement, routes: ReturnType<typeof seasonRoutes>,
                selected: Circuit | null, completed: Set<string>, orbit: Orbit,
                display?: MapDisplay, opacity = 0) {
    stats.frame();
    canvas.hidden = opacity >= 1;
    if (!canvas.hidden) {
      earth.draw(frame, orbit.flying, moving);
      drawRoutes(overlay, frame, routes, selected, completed, orbit.trail, orbit.progress);
    }
    surface.hidden = !local || !display || opacity <= 0;
    if (local && display && !surface.hidden) {
      surface.style.opacity = String(opacity);
      local.draw(display, atlas);
    }
  }
  return { setTrack, draw, dispose() { stats.dispose(); setTrack(); earth.dispose(); } };
}
