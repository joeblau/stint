import { ACESFilmicToneMapping, SRGBColorSpace, WebGPURenderer } from 'three/webgpu';
import { capabilitiesOf } from './capabilities';
import { prefersReducedMotion } from './clock';
import { CompilationQueue } from './compile';
import { RenderStats } from './stats';

/** r188 yields between pipeline submissions. Disposal during one of those yields
 * would invalidate the depth and color attachments still referenced by queued draws. */
class ViewportRenderer extends WebGPURenderer {
  private readonly compiling = new CompilationQueue();

  override compileAsync(...args: Parameters<WebGPURenderer['compileAsync']>) {
    return this.compiling.run(() => super.compileAsync(...args));
  }

  afterCompile(callback: () => void) {
    this.compiling.after(callback);
  }

  whenCompiled() {
    return new Promise<void>((resolve) => this.afterCompile(resolve));
  }

  override async dispose() {
    await this.whenCompiled();
    await super.dispose();
  }
}

interface RendererOptions {
  canvas: HTMLCanvasElement;
  antialias?: boolean;
  alpha?: boolean;
  signal?: AbortSignal;
  recovering?: boolean;
  /** Supply a fresh presentation surface if WebGPU claims this canvas but cannot configure it. */
  fallbackCanvas?: () => HTMLCanvasElement;
}

export type StintRenderer = Awaited<ReturnType<typeof createStintRenderer>>;

/** The caller can replace the canvas on a null result if a partial init claimed its context. */
export async function createStintRenderer({
  canvas, antialias = true, alpha = false, signal, recovering = false, fallbackCanvas,
}: RendererOptions) {
  signal?.throwIfAborted();
  const params = new URLSearchParams(location.search);
  const mode = params.get('backend');
  const bench = params.get('bench') === '1' || '__stintBench' in window;
  const create = (target: HTMLCanvasElement, forceWebGL: boolean) =>
    new ViewportRenderer({ canvas: target, antialias, alpha, powerPreference: 'high-performance', forceWebGL });
  let renderer: ViewportRenderer | null = null;
  if (mode !== 'canvas2d') {
    try {
      renderer = create(canvas, recovering || mode === 'webgl2' || !Reflect.get(navigator, 'gpu'));
      await renderer.init();
      // Three negotiates the adapter during init(), then configures the output
      // lazily. Discover presentation failure before mounting a scene or fleet.
      try {
        renderer.getContext();
      } catch (error) {
        if (!fallbackCanvas || !('device' in renderer.backend)) throw error;
        await renderer.dispose().catch(() => {});
        renderer = null;
        signal?.throwIfAborted();
        canvas = fallbackCanvas();
        renderer = create(canvas, true);
        await renderer.init();
      }
      renderer.outputColorSpace = SRGBColorSpace;
      renderer.toneMapping = ACESFilmicToneMapping;
    } catch {
      await renderer?.dispose().catch(() => {});
      renderer = null;
    }
  }
  if (signal?.aborted) {
    await renderer?.dispose();
    signal.throwIfAborted();
  }
  const capabilities = capabilitiesOf(renderer);
  const stats = new RenderStats(canvas, capabilities.backend, renderer);
  function announce(dispose: boolean) {
    if (renderer && bench) window.dispatchEvent(new CustomEvent('stint:renderer', { detail: { renderer, dispose } }));
  }
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener('abort', dispose);
    stats.dispose();
    announce(true);
    void renderer?.dispose().catch((error) => console.warn('Renderer disposal interrupted', error));
  }
  signal?.addEventListener('abort', dispose, { once: true });
  announce(false);
  return {
    renderer,
    capabilities,
    stats,
    dispose,
    get reducedMotion() {
      return prefersReducedMotion();
    },
  };
}
