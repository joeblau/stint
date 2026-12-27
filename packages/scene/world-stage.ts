import { ACESFilmicToneMapping, NoToneMapping, SRGBColorSpace } from 'three/webgpu';
import { attachDeviceRecovery, createStintRenderer, type StintRenderer } from './core';
import { disposeWorld, getWorld, PresentationQueue } from './world-session';

type Mode = 'globe' | 'race';
interface Participant {
  mode: Mode;
  paused: boolean;
  activate(): void;
  suspend(): void;
  lost(fallback: boolean): void;
}

function snapshot(canvas: HTMLCanvasElement) {
  if (!canvas.parentNode || !canvas.width || !canvas.height) return;
  const still = document.createElement('canvas');
  still.width = canvas.width;
  still.height = canvas.height;
  still.setAttribute('aria-hidden', 'true');
  still.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
  try {
    still.getContext('2d')?.drawImage(canvas, 0, 0);
    canvas.parentNode.insertBefore(still, canvas);
    return still;
  } catch {
    // A lost device may already have released its surface.
    return;
  }
}

/** There is exactly one live rendering context per Stint viewer. Scene leases
 * govern presentation, while camera-specific resources retain shorter lives. */
export class WorldStage {
  private readonly life = new AbortController();
  private readonly queue = new PresentationQueue<Participant>();
  private canvas = document.createElement('canvas');
  private readonly pending: Promise<StintRenderer>;
  private core?: StintRenderer;

  constructor(private root: HTMLElement, readonly low: boolean, create = createStintRenderer) {
    const canvas = this.canvas;
    canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none';
    canvas.tabIndex = -1;
    canvas.dataset.worldStage = '';
    canvas.setAttribute('aria-hidden', 'true');
    const { signal } = this.life;
    // This flag belongs to device recovery. User-selected render quality is
    // applied by the scene after the shared device has been acquired.
    this.pending = create({
      canvas, antialias: !low, alpha: true, signal, recovering: low,
      fallbackCanvas: () => (this.canvas = canvas.cloneNode(false) as HTMLCanvasElement),
    }).then(core => {
      if (signal.aborted) {
        core.dispose();
        signal.throwIfAborted();
      }
      this.core = core;
      if (core.renderer) attachDeviceRecovery(core.renderer, {
        signal, attempt: Number(low), retry: () => this.lost(false), fallback: () => this.lost(true),
      });
      return core;
    });
  }

  async acquire(element: HTMLElement, mode: Mode, signal: AbortSignal, resume: () => void,
                lost: (fallback: boolean) => void) {
    const core = await this.pending;
    const { renderer } = core;
    signal.throwIfAborted();
    this.life.signal.throwIfAborted();
    if (!renderer) {
      // The software view owns its own frame counter.
      core.dispose();
      return null;
    }
    // Changing pixel ratio reallocates the prior view's depth attachment.
    // Wait for in-flight pipeline preparation before transferring ownership.
    await renderer.whenCompiled();
    signal.throwIfAborted();
    this.life.signal.throwIfAborted();
    const queue = this.queue, canvas = this.canvas;
    let still: HTMLCanvasElement | undefined;
    let first = true, released = false, presenting = false;
    const waiters = new Set<() => void>();
    const wake = () => {
      for (const resolve of waiters) resolve();
      waiters.clear();
    };
    function place() {
      still?.remove();
      still = undefined;
      renderer!.setRenderTarget(null);
      renderer!.setPixelRatio(1);
      renderer!.autoClear = true;
      renderer!.shadowMap.enabled = false;
      renderer!.toneMapping = mode === 'globe' ? ACESFilmicToneMapping : NoToneMapping;
      renderer!.toneMappingExposure = 1;
      renderer!.outputColorSpace = SRGBColorSpace;
      core.stats.scale = 1;
      element.appendChild(canvas);
    }
    const client: Participant = {
      mode, paused: false,
      activate() {
        // A suspended client can return during the outgoing view's compile,
        // without going back through acquire(). Keep its depth attachment alive.
        renderer!.afterCompile(() => {
          if (released || presenting || queue.current !== client) return;
          place();
          presenting = true;
          wake();
          if (!first) resume();
          first = false;
        });
      },
      suspend() {
        presenting = false;
        if (canvas.parentNode !== element) return;
        still = snapshot(canvas);
        canvas.remove();
      },
      lost(fallback) {
        release();
        lost(fallback);
      },
    };
    function release() {
      if (released) return;
      released = true;
      signal.removeEventListener('abort', release);
      still?.remove();
      if (queue.current === client) canvas.remove();
      queue.remove(client);
      wake();
    }
    async function whenActive() {
      while (!released && !presenting) await new Promise<void>(resolve => waiters.add(resolve));
      if (released) throw new DOMException('View released', 'AbortError');
    }
    signal.addEventListener('abort', release, { once: true });
    queue.add(client);
    try {
      await whenActive();
      return {
        core: { ...core, renderer }, canvas, release, whenActive, low: this.low,
        get active() { return presenting && queue.current === client; },
        move(target: HTMLElement) {
          element = target;
          if (presenting && queue.current === client) place();
        },
        setPaused(paused: boolean) {
          if (released || client.paused === paused) return;
          client.paused = paused;
          queue.refresh();
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  private lost(fallback: boolean) {
    const participants = this.queue.clear();
    disposeWorld(this.root);
    for (const client of participants) client.lost(fallback);
  }

  dispose() {
    this.life.abort();
    this.queue.clear();
    this.canvas.remove();
    this.core?.dispose();
  }
}

export function acquireWorld(element: HTMLElement, mode: Mode, signal: AbortSignal, low: boolean,
                             resume: () => void, lost: (fallback: boolean) => void) {
  signal.throwIfAborted();
  const root = element.closest<HTMLElement>('[data-stint-world]') ?? element;
  const world = getWorld(root, () => new WorldStage(root, low));
  // Isolated previews and unit harnesses have no application-level owner.
  if (root === element) signal.addEventListener('abort', () => disposeWorld(root), { once: true });
  return world.acquire(element, mode, signal, resume, lost);
}
