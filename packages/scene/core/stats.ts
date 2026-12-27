import type { WebGPURenderer } from 'three/webgpu';
import type { StintCapabilities } from './capabilities';

function enabled() {
  const value = new URLSearchParams(location.search).get('renderStats');
  try {
    if (value !== null) sessionStorage.setItem('stint.renderStats', value);
    return sessionStorage.getItem('stint.renderStats') === '1';
  } catch {
    return value === '1';
  }
}

export class RenderStats {
  scale = 1;
  private badge?: HTMLElement;
  private previous = 0;
  private lastWrite = -Infinity;
  private cursor = 0;
  private total = 0;
  private readonly samples = new Float32Array(60);
  private restore?: () => void;

  constructor(
    private canvas: HTMLCanvasElement,
    private backend: StintCapabilities['backend'],
    private renderer: WebGPURenderer | null = null,
  ) {
    canvas.dataset.backend = backend;
    window.dispatchEvent(new CustomEvent('stint:backend', { detail: backend }));
    if (!enabled()) return;
    const badge = (this.badge = document.createElement('output'));
    badge.dataset.stintRenderStats = '';
    badge.setAttribute('aria-live', 'off');
    badge.style.cssText =
      'position:fixed;z-index:9999;bottom:8px;left:8px;background:#111c;color:#fff;' +
      'padding:4px 8px;border-radius:6px;font:11px/1.5 monospace;pointer-events:none;white-space:pre';
    document.body.appendChild(badge);
    this.frame();
    this.previous = 0;
    if (renderer) {
      const original = renderer.render;
      let queued = false;
      // Map, fleet and post-processing can issue separate render calls in one tick.
      // Sample once when they are complete, before Three resets the frame counters.
      renderer.render = (scene, camera) => {
        original.call(renderer, scene, camera);
        if (!queued) {
          queued = true;
          queueMicrotask(() => {
            queued = false;
            this.frame();
          });
        }
      };
      this.restore = () => {
        renderer.render = original;
      };
    }
  }

  frame(now = performance.now()) {
    if (!this.badge) return;
    const delta = now - this.previous;
    if (this.previous && delta > 0 && delta < 1000) {
      const index = this.cursor++ % this.samples.length;
      this.total -= this.samples[index];
      this.total += this.samples[index] = delta;
    }
    this.previous = now;
    if (now - this.lastWrite < 200 && this.cursor > 1) return;
    this.lastWrite = now;
    const ms = this.total / Math.max(1, Math.min(this.cursor, this.samples.length));
    const fps = ms ? Math.round(1000 / ms) : 0;
    const { width, height } = this.canvas;
    const render = this.renderer?.info.render,
      mem = this.renderer?.info.memory;
    const buffers = mem ? mem.attributes + mem.indexAttributes + mem.uniformBuffers + mem.storageAttributes : 0;
    const textures = mem?.textures ?? 0,
      drawCalls = render?.drawCalls ?? 0,
      triangles = render?.triangles ?? 0;
    const label = { webgpu: 'WebGPU', webgl2: 'WebGL2 fallback', canvas2d: 'Canvas2D' }[this.backend];
    Object.assign(this.badge.dataset, {
      backend: this.backend,
      fps,
      frameMs: ms.toFixed(2),
      width,
      height,
      scale: this.scale,
      drawCalls,
      triangles,
      buffers,
      textures,
      bytes: mem?.total ?? 0,
    });
    this.badge.textContent =
      `${label}  ${fps} fps  ${ms.toFixed(1)} ms  ${Math.round(this.scale * 100)}%  ${width} × ${height}\n` +
      `${drawCalls} draws  ${triangles} triangles  ${buffers} buffers  ${textures} textures`;
  }
  dispose() {
    this.restore?.();
    this.restore = undefined;
    this.badge?.remove();
    this.badge = undefined;
  }
}
