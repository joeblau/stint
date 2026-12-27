import type { Replay } from '@stint/replay-core/types';
import { acquireWorld } from './world-stage';
import { CarFleet } from './cars';
import { retainViewport, viewportSession } from './race-session';

type Mode = 'venue' | 'map';
type View = { mode: Mode; invalidate(): void; lost(fallback: boolean): void };
type Resources = Awaited<ReturnType<RaceViewportHost['open']>>;
type StatsWindow = Window & { __stintViewport?: Pick<RaceViewportHost, 'getResourceStats'> };

/** The replay owns its fleet and scene cache. It borrows the viewer's device
 * across map and venue cuts, releasing presentation when returning to orbit. */
export class RaceViewportHost {
  private readonly telemetry = { getResourceStats: () => this.getResourceStats() };
  private active?: View;
  private resources?: Resources;
  private pending?: Promise<Resources>;
  private life = new AbortController();
  private low = false;
  private fallback = false;
  private lastMode?: Mode;
  private snapshot?: HTMLCanvasElement;
  constructor(private readonly replay: Replay) {}

  async open(mode: Mode, element: HTMLElement) {
    const { signal } = this.life;
    // A terminal loss in the venue also applies to the map mounted by onError.
    if (this.fallback) throw Error('This device could not restore 3D graphics. Showing the circuit map.');
    const lose = (fallback: boolean) => {
      if (signal.aborted) return;
      this.low = true;
      this.fallback = fallback;
      try {
        this.active?.lost(fallback);
      } finally {
        this.reset();
      }
    };
    const world = await acquireWorld(element, 'race', signal, this.low, () => this.active?.invalidate(), lose);
    signal.throwIfAborted();
    if (!world) throw Error('This device could not start 3D graphics. Showing the circuit map.');
    this.low = world.low;
    const { canvas, core } = world;
    const { renderer } = core;
    const fleet = new CarFleet({
      replay: this.replay,
      drivers: this.replay.drivers,
      renderer,
      afterCompile: (release) => renderer.afterCompile(release),
      mode,
      signal,
      onChange: () => this.active?.invalidate(),
      onError: () => this.active?.invalidate(),
    });
    const cache = new Map<string, { dispose(): void }>();
    const ready = { canvas, core, world, fleet, low: this.low, cache };
    this.resources = ready;
    return ready;
  }

  getResourceStats() {
    const memory = this.resources?.core.renderer.info.memory;
    return {
      ...memory,
      activeView: this.active?.mode,
      activeListeners: this.resources?.world.active ? 2 : 0,
      fleets: Number(!!this.resources),
      cachedAssets: this.resources?.cache.size ?? 0,
    };
  }

  acquire(view: View, element: HTMLElement, reducedMotion: boolean) {
    const signal = this.life.signal;
    this.active = view;
    if (!this.pending) {
      const opening = this.pending = this.open(view.mode, element);
      // A transfer can be interrupted before this client even joins the stage.
      // A stale rejection must not clear a newer retry.
      void opening.catch(() => {
        if (this.pending === opening) this.pending = undefined;
      });
    }
    const ready = this.pending.then(async (resources) => {
      // Switching map/venue reuses the lease, bypassing WorldStage.acquire.
      await resources.core.renderer.whenCompiled();
      await resources.world.whenActive();
      signal.throwIfAborted();
      if (this.active !== view) throw new DOMException('View released', 'AbortError');
      resources.world.move(element);
      resources.fleet.setMode(view.mode);
      (window as StatsWindow).__stintViewport = this.telemetry;
      if (this.snapshot && this.lastMode !== view.mode && !reducedMotion) {
        const snapshot = this.snapshot;
        element.appendChild(snapshot);
        const fade = snapshot.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 220,
          easing: 'ease-out',
        });
        fade.onfinish = fade.oncancel = () => snapshot.remove();
      }
      this.snapshot = undefined;
      this.lastMode = view.mode;
      return resources;
    });
    const current = () => this.active === view && !!this.resources?.world.active;
    return {
      ready, current,
      release: () => {
        if (this.active !== view) return;
        this.active = undefined;
        const canvas = this.resources?.canvas;
        if (canvas && canvas.parentNode === element) {
          if (!reducedMotion && !signal.aborted && canvas.width && canvas.height) {
            const still = document.createElement('canvas');
            still.width = canvas.width;
            still.height = canvas.height;
            still.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
            still.setAttribute('aria-hidden', 'true');
            try {
              still.getContext('2d')?.drawImage(canvas, 0, 0);
              this.snapshot = still;
            } catch {
              /* Loss during a transition can invalidate the drawable. */
            }
          }
          canvas.remove();
          this.resources?.fleet.group.removeFromParent();
        }
      },
    };
  }

  private reset() {
    this.life.abort();
    this.life = new AbortController();
    const current = this.resources;
    this.resources = this.pending = this.snapshot = undefined;
    if (!current) return;
    current.core.renderer.afterCompile(() => {
      for (const asset of current.cache.values()) asset.dispose();
      current.cache.clear();
    });
    current.world.release();
  }

  dispose() {
    this.active = undefined;
    this.reset();
    const stats = window as StatsWindow;
    if (stats.__stintViewport === this.telemetry) delete stats.__stintViewport;
  }
}

export function acquireViewport(
  replay: Replay,
  mode: Mode,
  element: HTMLElement,
  invalidate: () => void,
  lost: (fallback: boolean) => void,
  reducedMotion: boolean,
) {
  const detach = retainViewport(replay);
  const session = viewportSession(replay);
  const host = (session.host ??= new RaceViewportHost(replay));
  const lease = host.acquire({ mode, invalidate, lost }, element, reducedMotion);
  let released = false;
  return {
    ready: lease.ready,
    current: lease.current,
    release() {
      if (released) return;
      released = true;
      lease.release();
      detach();
    },
  };
}
